# SPDX-FileCopyrightText: Copyright (c) 2026 Red Hat, Inc.
# SPDX-License-Identifier: Apache-2.0
"""Tests for the serving-resource deployment target.

These tests import the deployment package only, never the API app, so they run
on any architecture. The target renders no kustomize overlay and calls no
simulator, which is what makes that possible: the whole renderer is the contract
under test.
"""

from __future__ import annotations

import json
import re
from typing import Any

import pytest
import yaml
from pydantic import ValidationError

from tools.api_service.deploy.catalog import TARGETS
from tools.api_service.deploy.engine import DeployUnsupportedRequest
from tools.api_service.deploy.llmisvc import (
    PROBE_PERIOD_SECONDS,
    render_llmisvc,
    resource_name,
    startup_budget,
)
from tools.api_service.deploy.models import DeployRequest

TARGET = TARGETS["llminferenceservice"]
DNS_LABEL = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


def field(value: Any, source: str = "evaluated") -> dict[str, Any]:
    return {"value": value, "source": source}


def role(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "replicas": field(1),
        "tensor_parallel_size": field(1),
        "pipeline_parallel_size": field(1),
        "data_parallel_size": field(1),
        "context_parallel_size": field(None, "not-modeled"),
        "decode_context_parallel_size": field(None, "not-modeled"),
        "moe_tensor_parallel_size": field(1),
        "moe_expert_parallel_size": field(1),
        "max_model_len": field(40960),
        "max_num_seqs": field(256),
        "max_num_batched_tokens": field(8192),
        "block_size": field(16),
        "gpu_memory_utilization": field(0.9),
        "enable_prefix_caching": field(True),
        "enable_chunked_prefill": field(False),
        "kv_cache_dtype": field("auto"),
        "quantization": field(None, "not-modeled"),
        "extra_args": [],
        "env": {},
    }
    base.update(overrides)
    # Evaluated limits state the expert widths the topology invariant admits for
    # a run without expert parallelism: moe_tp * moe_ep == tp * attention_dp * cp,
    # with moe_ep 1, so Expert TP mirrors TP. Mirror that here unless a test
    # deliberately states another shape; the renderer refuses the shapes this one
    # cannot express, so a fixture that drifted would stop testing anything.
    if "moe_tensor_parallel_size" not in overrides:
        base["moe_tensor_parallel_size"] = field(base["tensor_parallel_size"]["value"])
    return base


def engine(mode: str = "agg", **overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "model": "Qwen/Qwen3-0.6B",
        "backend": "vllm",
        "backend_version": "0.31.0",
        "mode": mode,
        "agg": role() if mode == "agg" else None,
        "prefill": role() if mode == "disagg" else None,
        "decode": role() if mode == "disagg" else None,
    }
    base.update(overrides)
    return base


def request(**overrides: Any) -> DeployRequest:
    payload: dict[str, Any] = {
        "target": TARGET.id,
        "engine": engine(),
        "system": "h200_sxm",
        "isl": 1024,
        "osl": 128,
        "namespace": "demo",
        "model": {"uri": "pvc://models/Qwen3-0.6B", "weight_bytes": 1_610_612_736},
    }
    payload.update(overrides)
    return DeployRequest(**payload)


def render(**overrides: Any):
    return render_llmisvc(request(**overrides), TARGET)


def container(manifest: dict[str, Any], pool: str = "template") -> dict[str, Any]:
    """The model-server container of the decode/agg pool or the prefill pool."""
    template = manifest["spec"]["template"] if pool == "template" else manifest["spec"]["prefill"]["template"]
    return template["containers"][0]


def args_of(manifest: dict[str, Any], pool: str = "template") -> str:
    env = container(manifest, pool).get("env", [])
    return next((item["value"] for item in env if item["name"] == "VLLM_ADDITIONAL_ARGS"), "")


# ─── Catalog contract ────────────────────────────────────────────────────────

def test_target_is_available_without_the_kustomize_gate():
    """The target needs nothing local: the platform reconciles the resource."""
    assert TARGET.unavailable_reason() is None
    assert TARGET.as_dict()["available"] is True


def test_target_advertises_the_api_it_needs():
    entry = TARGET.as_dict()
    assert entry["requires"] == [
        {
            "group": "serving.kserve.io",
            "version": "v1alpha2",
            "resource": "llminferenceservices",
            "purpose": "creates the serving resource the platform reconciles",
        }
    ]


def test_target_advertises_every_model_source_with_its_acquisition_class():
    sources = {item["id"]: item for item in TARGET.as_dict()["model_sources"]}
    assert set(sources) == {"pvc", "oci", "s3", "hf"}
    assert sources["pvc"]["acquisition"] == "mount"
    assert sources["pvc"]["verifiable"] is True
    assert sources["oci"]["acquisition"] == "mount"
    assert sources["oci"]["verifiable"] is False
    assert sources["s3"]["acquisition"] == "copy"
    assert sources["hf"]["acquisition"] == "copy"


def test_target_pins_no_engine_release():
    """Nothing here may claim the platform's image version."""
    entry = TARGET.as_dict()
    assert entry["engine_versions"] == []
    assert "platform default" in entry["pins"]["engine"]


# ─── Aggregated shape ────────────────────────────────────────────────────────

def test_aggregated_limits_render_one_container_without_a_prefill_pool():
    manifest, _checks, _warnings = _build(render())
    assert manifest["apiVersion"] == "serving.kserve.io/v1alpha2"
    assert manifest["kind"] == "LLMInferenceService"
    assert "prefill" not in manifest["spec"]
    assert manifest["spec"]["model"] == {
        "name": "Qwen/Qwen3-0.6B",
        "uri": "pvc://models/Qwen3-0.6B",
    }
    assert manifest["spec"]["parallelism"] == {"tensor": 1}
    assert manifest["spec"]["replicas"] == 1
    assert manifest["spec"]["router"] == {"gateway": {}, "route": {}}
    assert manifest["spec"]["storageInitializer"] == {"enabled": True}
    assert [item["name"] for item in manifest["spec"]["template"]["containers"]] == ["main"]


def _build(result):
    _files, checks, warnings, manifest = result
    return manifest, checks, warnings


def test_the_rendered_image_is_left_unset_for_the_platform_to_apply():
    manifest = _build(render())[0]
    assert "image" not in container(manifest)
    assert any("platform default" in warning for warning in _build(render())[2])


def test_gpu_resources_are_rendered_per_tensor_parallel_rank():
    """The platform does not derive GPU requests from parallelism."""
    manifest = _build(render(engine=engine(agg=role(tensor_parallel_size=field(8)))))
    resources = container(manifest[0])["resources"]
    assert resources["limits"] == {"nvidia.com/gpu": "8"}
    assert resources["requests"] == {"nvidia.com/gpu": "8"}


def test_every_stated_serving_limit_is_rendered_as_a_flag():
    manifest = _build(render())[0]
    assert args_of(manifest) == (
        "--max-model-len 40960 --max-num-seqs 256 --max-num-batched-tokens 8192 "
        "--block-size 16 --gpu-memory-utilization 0.9 --enable-prefix-caching "
        "--no-enable-chunked-prefill --kv-cache-dtype auto"
    )


def test_a_limit_the_engine_keeps_default_is_not_rendered():
    """`backend-default` with no value means the engine decides, not this service."""
    agg = role(block_size=field(None, "backend-default"), max_model_len=field(None, "backend-default"))
    manifest = _build(render(engine=engine(agg=agg)))[0]
    args = args_of(manifest)
    assert "--block-size" not in args
    assert "--max-model-len" not in args


def test_served_model_name_overrides_the_served_identity_only():
    manifest = _build(render(served_model_name="qwen-local"))[0]
    assert manifest["spec"]["model"]["name"] == "qwen-local"
    assert manifest["spec"]["model"]["uri"] == "pvc://models/Qwen3-0.6B"


# ─── Disaggregated shape ─────────────────────────────────────────────────────

def test_disaggregated_limits_render_decode_and_prefill_pools():
    disagg = engine(
        mode="disagg",
        prefill=role(tensor_parallel_size=field(2)),
        decode=role(tensor_parallel_size=field(4)),
    )
    manifest = _build(render(engine=disagg))[0]
    assert manifest["spec"]["parallelism"] == {"tensor": 4}
    assert manifest["spec"]["prefill"]["parallelism"] == {"tensor": 2}
    assert container(manifest, "prefill")["resources"]["limits"] == {"nvidia.com/gpu": "2"}
    assert container(manifest)["resources"]["limits"] == {"nvidia.com/gpu": "4"}


def test_the_prefill_pool_carries_its_own_limits_not_the_decode_ones():
    disagg = engine(
        mode="disagg",
        prefill=role(max_num_seqs=field(32)),
        decode=role(max_num_seqs=field(256)),
    )
    manifest = _build(render(engine=disagg))[0]
    assert "--max-num-seqs 32" in args_of(manifest, "prefill")
    assert "--max-num-seqs 256" in args_of(manifest)


def test_disaggregated_replicas_are_rendered_per_pool():
    disagg = engine(
        mode="disagg",
        prefill=role(replicas=field(2)),
        decode=role(replicas=field(3)),
    )
    manifest = _build(render(engine=disagg))[0]
    assert manifest["spec"]["replicas"] == 3
    assert manifest["spec"]["prefill"]["replicas"] == 2


# ─── Refusals ────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("backend", ["sglang", "trtllm"])
def test_an_engine_this_target_does_not_render_is_refused(backend: str):
    # The rendered arguments are one engine's vocabulary, so another backend
    # would receive flags it ignores or rejects.
    with pytest.raises(DeployUnsupportedRequest, match="renders vllm"):
        render(engine=engine(backend=backend))


def test_an_evaluated_router_policy_is_refused_rather_than_dropped():
    policy = {
        "policy": "prefix-cache-aware",
        "path": "configs/prefix-cache-aware.yaml",
        "sha256": "0" * 64,
    }
    with pytest.raises(DeployUnsupportedRequest, match="router policy"):
        render(engine=engine(router=policy))


def test_an_image_override_needs_an_explicit_unverified_runtime():
    with pytest.raises(DeployUnsupportedRequest, match="pins no engine release"):
        render(image="registry.example/vllm:custom")


def test_an_accepted_image_override_is_not_described_as_the_platform_default():
    _files, _checks, warnings, _manifest = render(
        image="registry.example/vllm:custom", allow_engine_version_mismatch=True
    )

    assert not any("platform default" in warning for warning in warnings)
    assert any("registry.example/vllm:custom" in warning for warning in warnings)


def test_an_accepted_image_override_is_rendered_on_every_pool():
    disagg = engine(mode="disagg")
    manifest = _build(render(engine=disagg, image="registry.example/vllm:custom",
                             allow_engine_version_mismatch=True))[0]
    assert container(manifest)["image"] == "registry.example/vllm:custom"
    assert container(manifest, "prefill")["image"] == "registry.example/vllm:custom"


def test_a_model_uri_is_required():
    with pytest.raises(DeployUnsupportedRequest, match="model.uri"):
        render(model=None)


@pytest.mark.parametrize("uri", ["ftp://models/thing", "models/thing", "file:///models"])
def test_an_unadvertised_model_source_is_refused(uri: str):
    with pytest.raises(ValidationError):
        request(model={"uri": uri})


def test_a_pipeline_width_beyond_one_is_refused():
    agg = role(pipeline_parallel_size=field(2))
    with pytest.raises(DeployUnsupportedRequest, match="pipeline_parallel_size"):
        render(engine=engine(agg=agg))


def test_a_data_parallel_width_beyond_one_is_refused():
    agg = role(data_parallel_size=field(4))
    with pytest.raises(DeployUnsupportedRequest, match="data_parallel_size"):
        render(engine=engine(agg=agg))


def test_expert_parallelism_beyond_one_is_refused():
    agg = role(moe_expert_parallel_size=field(2))
    with pytest.raises(DeployUnsupportedRequest, match="expert parallelism"):
        render(engine=engine(agg=agg))


def test_expert_parallelism_is_refused_in_each_pool_of_a_disaggregated_engine():
    """A disaggregated run can turn expert parallelism on in one pool only.

    Turning it on reports expert tensor parallelism equal to tensor parallelism
    and expert parallelism equal to TP x DP, which passes the expert-TP check and
    then has to be refused on its own terms. Checking only the decode pool would
    let a prefill pool through with a topology this target cannot place.
    """
    expert_pool = role(
        tensor_parallel_size=field(2),
        moe_tensor_parallel_size=field(2),
        moe_expert_parallel_size=field(2),
    )
    for pool in ("prefill", "decode"):
        disagg = engine(mode="disagg", **{pool: expert_pool})
        with pytest.raises(DeployUnsupportedRequest, match=f"{pool} sets expert parallelism 2"):
            render(engine=disagg)


def test_expert_tensor_parallelism_must_match_tensor_parallelism():
    agg = role(tensor_parallel_size=field(8), moe_tensor_parallel_size=field(4))
    with pytest.raises(DeployUnsupportedRequest, match="expert tensor parallelism"):
        render(engine=engine(agg=agg))


def test_a_passthrough_flag_that_restates_a_limit_is_refused():
    agg = role(extra_args=["--max-model-len", "40960"])
    with pytest.raises(DeployUnsupportedRequest, match="restates"):
        render(engine=engine(agg=agg))


def test_an_environment_override_of_the_rendered_args_is_refused():
    agg = role(env={"VLLM_ADDITIONAL_ARGS": "--trust-remote-code"})
    with pytest.raises(DeployUnsupportedRequest, match="extra_args"):
        render(engine=engine(agg=agg))


def test_a_limit_with_no_value_is_left_to_the_engine():
    """`not-modeled` means the evaluation used the engine default, so omit it."""
    agg = role(max_num_seqs=field(None, "not-modeled"))
    manifest = _build(render(engine=engine(agg=agg)))[0]
    assert "--max-num-seqs" not in args_of(manifest)


# ─── Passthrough ─────────────────────────────────────────────────────────────

def test_extra_arguments_are_appended_after_the_rendered_limits():
    agg = role(extra_args=["--trust-remote-code"])
    manifest = _build(render(engine=engine(agg=agg)))[0]
    assert args_of(manifest).endswith("--trust-remote-code")


def test_environment_variables_are_rendered_after_the_argument_list():
    agg = role(env={"HF_HUB_OFFLINE": "1"})
    manifest = _build(render(engine=engine(agg=agg)))[0]
    env = container(manifest)["env"]
    assert env[0]["name"] == "VLLM_ADDITIONAL_ARGS"
    assert env[-1] == {"name": "HF_HUB_OFFLINE", "value": "1"}


# ─── Platform assumptions ────────────────────────────────────────────────────

def test_stated_placement_and_resources_are_rendered_verbatim():
    manifest = _build(render(
        node_selector={"nvidia.com/gpu.product": "NVIDIA-H200"},
        cpu_cores=8,
        memory_gib=32,
    ))[0]

    assert manifest["spec"]["template"]["nodeSelector"] == {
        "nvidia.com/gpu.product": "NVIDIA-H200"
    }
    assert container(manifest)["resources"]["limits"] == {
        "nvidia.com/gpu": "1", "cpu": "8", "memory": "32Gi",
    }
    assert container(manifest)["resources"]["requests"] == {
        "nvidia.com/gpu": "1", "cpu": "8", "memory": "32Gi",
    }


def test_nothing_stated_leaves_placement_and_resources_to_the_platform():
    manifest, checks, _warnings = _build(render())

    assert "nodeSelector" not in manifest["spec"]["template"]
    assert container(manifest)["resources"]["limits"] == {"nvidia.com/gpu": "1"}
    check = next(item for item in checks if item["id"] == "platform-assumptions")
    assert check["status"] == "skipped"
    assert "platform decides" in check["detail"]


def test_an_empty_selector_is_omitted_rather_than_rendered_empty():
    """An empty selector permits any node, which is the same as stating none."""
    manifest = _build(render(node_selector={}))[0]

    assert "nodeSelector" not in manifest["spec"]["template"]


def test_a_label_with_an_empty_value_is_rendered_not_dropped():
    # Kubernetes permits an empty label value, and a selector entry naming one
    # is a real constraint: it matches nodes carrying the label with no value.
    manifest = _build(render(node_selector={"workload.example.com/llm": ""}))[0]

    assert manifest["spec"]["template"]["nodeSelector"] == {"workload.example.com/llm": ""}


def test_an_unnamed_label_is_rejected_rather_than_rendered():
    with pytest.raises(ValidationError, match="labels must be non-empty"):
        request(node_selector={" ": "value"})


def test_a_fractional_cpu_request_keeps_its_fraction():
    manifest = _build(render(cpu_cores=0.5))[0]

    assert container(manifest)["resources"]["limits"]["cpu"] == "0.5"


def test_disaggregated_pools_share_the_stated_assumptions():
    manifest = _build(render(
        engine=engine(mode="disagg"),
        node_selector={"nvidia.com/gpu.product": "NVIDIA-H200"},
        cpu_cores=4,
        memory_gib=16,
    ))[0]

    for pool in ("template", "prefill"):
        template = manifest["spec"]["template"] if pool == "template" else manifest["spec"]["prefill"]["template"]
        assert template["nodeSelector"] == {"nvidia.com/gpu.product": "NVIDIA-H200"}
        assert container(manifest, pool)["resources"]["limits"]["cpu"] == "4"
        assert container(manifest, pool)["resources"]["limits"]["memory"] == "16Gi"


def test_stated_assumptions_are_reported_as_assumptions_not_estimates():
    files, _checks, warnings, _manifest = render(
        node_selector={"a": "b"}, cpu_cores=2, memory_gib=8
    )

    assert any("deployment assumptions" in warning for warning in warnings)
    text = next(item["contents"] for item in files if item["path"] == "PROVENANCE.md")
    assert "Platform assumptions:" in text
    assert "a=b" in text
    assert "2 CPU cores per replica" in text
    assert "8 GiB host memory per replica" in text


def test_unstated_platform_assumptions_are_reported_instead_of_implied():
    _files, checks, warnings, manifest = render()

    assert "nodeSelector" not in manifest["spec"]["template"]
    assert "cpu" not in container(manifest)["resources"]["limits"]
    check = next(item for item in checks if item["id"] == "platform-assumptions")
    assert check["status"] == "skipped"
    assert any("platform's serving template decides" in warning for warning in warnings)


# ─── Startup budget ──────────────────────────────────────────────────────────

def test_the_startup_budget_is_derived_from_the_weight_size():
    seconds, basis = startup_budget(request())
    assert seconds == 60  # 2 × 1.5 GiB at 100 MiB/s is ~31 s, floored at 60
    assert "1610612736 bytes" in basis
    manifest = _build(render())[0]
    probe = container(manifest)["startupProbe"]
    assert probe == {
        "httpGet": {"path": "/health", "port": 8000, "scheme": "HTTPS"},
        "periodSeconds": PROBE_PERIOD_SECONDS,
        "timeoutSeconds": 1,
        "failureThreshold": 7,
    }


def test_a_large_model_gets_a_longer_budget():
    seconds, _ = startup_budget(request(model={"uri": "pvc://models/big", "weight_bytes": 100 * 1024**3}))
    assert seconds == 2048  # 2 × 100 GiB at 100 MiB/s


def test_a_budget_beyond_the_cap_is_clamped_and_says_so():
    seconds, basis = startup_budget(request(model={"uri": "pvc://models/big", "weight_bytes": 400 * 1024**3}))
    assert seconds == 3600
    assert "capped at 3600" in basis


def test_a_caller_supplied_budget_wins_and_is_recorded():
    seconds, basis = startup_budget(request(startup_probe_seconds=300))
    assert seconds == 300
    assert "caller" in basis
    manifest = _build(render(startup_probe_seconds=300))[0]
    assert container(manifest)["startupProbe"]["failureThreshold"] == 31


def test_the_startup_probe_does_not_restart_before_the_budget_ends():
    # The kubelet's first probe is at t=0, so a threshold of n restarts the
    # container at (n - 1) periods. That point must not precede the budget, or
    # a server that becomes ready at the end of its budget is killed first.
    for seconds in (10, 11, 60, 300, 2048):
        manifest = _build(render(startup_probe_seconds=seconds))[0]
        threshold = container(manifest)["startupProbe"]["failureThreshold"]
        assert (threshold - 1) * PROBE_PERIOD_SECONDS >= seconds


def test_the_startup_probe_states_the_endpoint_it_checks():
    # A budget without a handler is not a probe a container can run, so a
    # rendered probe names the model server's own health endpoint.
    probe = container(_build(render(startup_probe_seconds=120))[0])["startupProbe"]
    assert probe["httpGet"] == {"path": "/health", "port": 8000, "scheme": "HTTPS"}
    assert probe["failureThreshold"] == 13


def test_no_weight_size_renders_no_probe_and_says_so():
    payload = request(model={"uri": "pvc://models/Qwen3-0.6B"})
    seconds, basis = startup_budget(payload)
    assert seconds is None
    assert "no model weight size" in basis
    _files, checks, warnings, manifest = render_llmisvc(payload, TARGET)
    assert "startupProbe" not in container(manifest)
    probe_check = next(item for item in checks if item["id"] == "startup-probe")
    assert probe_check["status"] == "skipped"
    assert any("No startup probe is rendered" in warning for warning in warnings)


# ─── Sources and provenance ──────────────────────────────────────────────────

def test_a_copied_source_is_reported_as_unverifiable_and_warned_about():
    _files, checks, warnings, _ = render_llmisvc(
        request(model={"uri": "hf://Qwen/Qwen3-0.6B", "weight_bytes": 1}), TARGET
    )
    source_check = next(item for item in checks if item["id"] == "model-source")
    assert "copy" in source_check["detail"]
    assert "cannot confirm" in source_check["detail"]
    assert any("copied into the pod" in warning for warning in warnings)


def test_a_claim_source_is_reported_as_checkable_without_overclaiming():
    _, checks, _, _ = render_llmisvc(request(), TARGET)
    source_check = next(item for item in checks if item["id"] == "model-source")
    assert "confirm the claim exists" in source_check["detail"]
    assert "contents" not in source_check["detail"]


def test_the_manifest_file_is_the_manifest_object():
    files, _, _, manifest = render_llmisvc(request(), TARGET)
    by_path = {item["path"]: item["contents"] for item in files}
    assert set(by_path) == {"manifest.yaml", "PROVENANCE.md"}
    assert yaml.safe_load(by_path["manifest.yaml"]) == json.loads(json.dumps(manifest))
    assert "platform default" in by_path["PROVENANCE.md"]


def test_provenance_states_the_startup_basis_and_the_checks():
    files, _, _, _ = render_llmisvc(request(), TARGET)
    provenance = next(item["contents"] for item in files if item["path"] == "PROVENANCE.md")
    assert "1610612736 bytes" in provenance
    assert "`engine-limits`: passed" in provenance
    assert "platform default; version unknown at render time" in provenance


# ─── Naming ──────────────────────────────────────────────────────────────────

def test_the_resource_name_is_derived_and_valid():
    manifest = _build(render())[0]
    name = manifest["metadata"]["name"]
    assert DNS_LABEL.match(name)
    assert name.endswith("-agg")


def test_a_long_model_name_is_truncated_to_a_valid_length():
    long_model = "org/" + "a" * 80
    name = resource_name(
        # resource_name only reads model and mode
        type("E", (), {"model": long_model, "mode": "disagg"})(),
        None,
    )
    assert len(name) <= 63
    assert DNS_LABEL.match(name)
    assert name.endswith("-disagg")


def test_the_namespace_is_the_requested_one():
    manifest = _build(render(namespace="team-a"))[0]
    assert manifest["metadata"]["namespace"] == "team-a"
