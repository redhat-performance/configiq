# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Tests for the deployment endpoints and the artifact render gate.

The Dynamo target renders from the SDK generator alone, so those tests always
run. The llm-d target also builds the pinned Kustomize overlay, so its tests are
skipped when the vendored tree or kustomize is absent from the environment; the
CI job and the image both provide them.
"""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import zipfile
from pathlib import Path
from typing import Any, ClassVar

import pytest
import yaml
from configiq.engine import EngineSection
from fastapi.testclient import TestClient

# The `render` submodule, not a re-export: the tests patch its catalog binding
# and call its entry point directly.
import tools.api_service.deploy.bundle as bundle_module
import tools.api_service.deploy.render as render_module
from tools.api_service.app import State, create_app
from tools.api_service.deploy import DeployRequest, catalog
from tools.api_service.deploy.engine import (
    DeployUnsupportedRequest,
    candidate_config,
)
from tools.api_service.settings import Settings

client = TestClient(create_app(State(settings=Settings()), observe=False))


def _field(value: Any, source: str = "evaluated") -> dict[str, Any]:
    return {"value": value, "source": source}


def _role(**overrides: Any) -> dict[str, Any]:
    role = {
        "replicas": _field(2),
        "tensor_parallel_size": _field(2),
        "pipeline_parallel_size": _field(1),
        "data_parallel_size": _field(1),
        "context_parallel_size": _field(1),
        "decode_context_parallel_size": _field(1),
        "moe_tensor_parallel_size": _field(1),
        "moe_expert_parallel_size": _field(1),
        "max_model_len": _field(5056),
        "max_num_seqs": _field(128),
        "max_num_batched_tokens": _field(8192),
        "block_size": _field(64),
        "gpu_memory_utilization": _field(0.9),
        "enable_prefix_caching": _field(False),
        "enable_chunked_prefill": _field(None, "not-modeled"),
        "kv_cache_dtype": _field("auto", "backend-default"),
        "quantization": _field(None, "backend-default"),
    }
    role.update(overrides)
    return role


def _engine(mode: str, version: str, **overrides: Any) -> dict[str, Any]:
    engine: dict[str, Any] = {
        "model": "Qwen/Qwen3-32B",
        "backend": "vllm",
        "backend_version": version,
        "mode": mode,
    }
    if mode == "agg":
        engine["agg"] = _role()
    else:
        engine["prefill"] = _role(
            replicas=_field(1),
            tensor_parallel_size=_field(1),
            max_num_seqs=_field(32),
            gpu_memory_utilization=_field(0.85),
        )
        engine["decode"] = _role(replicas=_field(3))
    engine.update(overrides)
    return engine


def _body(target: str, engine: dict[str, Any], **overrides: Any) -> dict[str, Any]:
    body = {"target": target, "engine": engine, "system": "h200_sxm", "isl": 4000, "osl": 1000}
    body.update(overrides)
    return body


DGD_AGG = _body("dynamo-dgd", _engine("agg", "0.24.0"))


def _section(engine: dict[str, Any]) -> EngineSection:
    return EngineSection.model_validate(engine)


def _files(payload: dict[str, Any]) -> dict[str, str]:
    return {item["path"]: item["contents"] for item in payload["files"]}


def _only_model_server(text: str) -> dict[str, Any]:
    """The single model-server container in a rendered or patched manifest."""
    containers: list[dict[str, Any]] = []
    for document in yaml.safe_load_all(text):
        if not isinstance(document, dict):
            continue
        spec = document.get("spec") or {}
        template = spec.get("template") or {}
        pod = template.get("spec") or {}
        containers.extend(pod.get("containers") or [])
    assert len(containers) == 1, [container.get("name") for container in containers]
    return containers[0]


def _kustomize_ready() -> bool:
    return catalog.llm_d_vendor_dir().is_dir() and catalog.kustomize_command() is not None


requires_kustomize = pytest.mark.skipif(
    not _kustomize_ready(),
    reason="the pinned llm-d tree or kustomize is not available in this environment",
)


class TestDeployTargets:
    def test_every_target_is_published_with_its_pins(self):
        response = client.get("/deploy/targets")

        assert response.status_code == 200
        targets = {item["id"]: item for item in response.json()["targets"]}
        assert set(targets) == {"dynamo-dgd", "llm-d", "llminferenceservice"}
        assert targets["dynamo-dgd"]["pins"]["dynamo"] == catalog.DYNAMO_VERSION
        assert targets["llm-d"]["pins"]["llm-d"].startswith(catalog.LLM_D_VERSION)
        assert all(item["artifact_schema_version"] == "1" for item in targets.values())
        assert all(item["experimental"] is True for item in targets.values())
        defaults = [item_id for item_id, item in targets.items() if item["is_default"]]
        assert defaults == [catalog.DEFAULT_TARGET_ID]

    def test_the_default_is_the_serving_resource_and_needs_nothing_vendored(self, monkeypatch):
        # A client with no saved choice starts on the platform's own serving
        # resource. It must be usable where the llm-d tree and kustomize are not
        # installed, or a plain deployment would have no default at all.
        monkeypatch.setattr(catalog, "llm_d_vendor_dir", lambda: Path("/nonexistent/llm-d"))
        monkeypatch.setattr(catalog, "kustomize_command", lambda: None)

        targets = {item["id"]: item for item in client.get("/deploy/targets").json()["targets"]}

        assert catalog.DEFAULT_TARGET_ID == "llminferenceservice"
        assert [item_id for item_id, item in targets.items() if item["is_default"]] == ["llminferenceservice"]
        assert targets["llminferenceservice"]["available"] is True
        # The previous default is still offered, and is not default.
        assert targets["llm-d"]["is_default"] is False
        assert targets["llm-d"]["available"] is False

    def test_a_serving_resource_target_publishes_the_apis_and_sources_it_needs(self):
        targets = {item["id"]: item for item in client.get("/deploy/targets").json()["targets"]}
        target = targets["llminferenceservice"]

        assert target["available"] is True
        assert target["requires"] == [{
            "group": "serving.kserve.io",
            "version": "v1alpha2",
            "resource": "llminferenceservices",
            "purpose": "creates the serving resource the platform reconciles",
        }]
        assert {item["id"] for item in target["model_sources"]} == {"pvc", "oci", "s3", "hf"}
        assert target["engine_versions"] == []

    def test_a_target_does_not_name_the_simulator_that_evaluated_it(self):
        targets = client.get("/deploy/targets").json()["targets"]

        # A target renders limits; which simulator evaluated them is a property
        # of the request, not of the target.
        assert all("simulator" not in item for item in targets)

    def test_a_missing_source_tree_reports_the_target_unavailable(self, monkeypatch, tmp_path):
        monkeypatch.setattr(catalog, "llm_d_vendor_dir", lambda: tmp_path / "absent")

        targets = {item["id"]: item for item in client.get("/deploy/targets").json()["targets"]}

        assert targets["llm-d"]["available"] is False
        assert "pinned llm-d source tree" in targets["llm-d"]["unavailable_reason"]
        assert targets["dynamo-dgd"]["available"] is True


class TestServingResourceTarget:
    """The target that renders the platform's own serving resource."""

    @staticmethod
    def _neutral(engine: dict[str, Any]) -> dict[str, Any]:
        # The simulator reports expert tensor parallelism equal to tensor
        # parallelism; this fixture states them separately, so keep them equal.
        for pool in ("agg", "prefill", "decode"):
            role = engine.get(pool)
            if role is not None:
                role["moe_tensor_parallel_size"] = _field(role["tensor_parallel_size"]["value"])
        return engine

    def _body(self, mode: str = "agg", **overrides: Any) -> dict[str, Any]:
        body = _body(
            "llminferenceservice",
            self._neutral(_engine(mode, "0.31.0")),
            model={"uri": "pvc://models/Qwen3-32B", "weight_bytes": 64 * 1024**3},
        )
        body.update(overrides)
        return body

    def test_an_aggregated_request_returns_the_object_it_creates(self):
        response = client.post("/deploy", json=self._body())

        assert response.status_code == 200, response.text
        payload = response.json()
        manifest = payload["manifest"]
        assert manifest["kind"] == "LLMInferenceService"
        assert "prefill" not in manifest["spec"]
        container = manifest["spec"]["template"]["containers"][0]
        assert container["resources"]["limits"] == {"nvidia.com/gpu": "2"}
        assert "image" not in container
        assert yaml.safe_load(_files(payload)["manifest.yaml"]) == manifest

    @pytest.mark.parametrize("version", ["0.24.0", "0.31.0", "9.9.9"])
    def test_the_default_renders_a_run_that_reports_any_engine_release(self, version):
        # The default pins no release, so a reported version is not a mismatch
        # and needs no allowance. Only a pinned image is, which is tested below.
        body = self._body()
        body["engine"] = self._neutral(_engine("agg", version))

        response = client.post("/deploy", json=body)

        assert response.status_code == 200, response.text
        assert response.json()["manifest"]["kind"] == "LLMInferenceService"

    def test_a_disaggregated_request_renders_both_pools(self):
        response = client.post("/deploy", json=self._body("disagg"))

        assert response.status_code == 200, response.text
        manifest = response.json()["manifest"]
        assert manifest["spec"]["prefill"]["template"]["containers"][0]["resources"]["limits"] == {
            "nvidia.com/gpu": "1"
        }
        assert manifest["spec"]["template"]["containers"][0]["resources"]["limits"] == {
            "nvidia.com/gpu": "2"
        }

    def test_the_target_renders_without_the_kustomize_gate(self, monkeypatch, tmp_path):
        monkeypatch.setattr(catalog, "llm_d_vendor_dir", lambda: tmp_path / "absent")

        response = client.post("/deploy", json=self._body())

        assert response.status_code == 200, response.text

    def test_platform_assumptions_are_rendered_on_every_pool(self):
        response = client.post("/deploy", json=self._body(
            "disagg",
            node_selector={"nvidia.com/gpu.product": "NVIDIA-H200"},
            cpu_cores=8,
            memory_gib=32,
        ))

        assert response.status_code == 200, response.text
        manifest = response.json()["manifest"]
        for template in (manifest["spec"]["template"], manifest["spec"]["prefill"]["template"]):
            assert template["nodeSelector"] == {"nvidia.com/gpu.product": "NVIDIA-H200"}
            limits = template["containers"][0]["resources"]["limits"]
            assert limits["cpu"] == "8"
            assert limits["memory"] == "32Gi"
            assert limits["nvidia.com/gpu"] in {"1", "2"}

    def test_platform_assumptions_sent_to_a_target_with_its_own_template_are_refused(self):
        response = client.post(
            "/deploy",
            json=_body("dynamo-dgd", _engine("agg", "0.24.0"), cpu_cores=8),
        )

        assert response.status_code == 422
        assert "cpu_cores" in response.json()["detail"]

    def test_an_empty_node_selector_is_accepted_and_carries_nothing(self):
        response = client.post("/deploy", json=self._body(node_selector={}))

        assert response.status_code == 200, response.text
        assert "nodeSelector" not in response.json()["manifest"]["spec"]["template"]

    def test_a_model_location_sent_to_a_target_that_resolves_the_model_itself_is_refused(self):
        response = client.post(
            "/deploy",
            json=_body(
                "dynamo-dgd",
                _engine("agg", "0.24.0"),
                model={"uri": "pvc://models/Qwen3-32B"},
            ),
        )

        assert response.status_code == 422
        assert "model" in response.json()["detail"]

    def test_an_unadvertised_model_source_is_a_schema_error(self):
        response = client.post("/deploy", json=self._body(model={"uri": "ftp://models/thing"}))

        assert response.status_code == 422

    def test_an_image_override_without_the_explicit_opt_in_is_refused(self):
        response = client.post("/deploy", json=self._body(image="registry.example/vllm:custom"))

        assert response.status_code == 422
        assert "pins no engine release" in response.json()["detail"]


class TestDeployValidation:
    def test_an_unknown_target_is_a_404_naming_the_choices(self):
        response = client.post("/deploy", json=_body("nope", _engine("agg", "0.31.0")))

        assert response.status_code == 404
        assert "dynamo-dgd" in response.json()["detail"]

    def test_an_unavailable_target_is_a_503_not_a_broken_bundle(self, monkeypatch, tmp_path):
        monkeypatch.setattr(catalog, "llm_d_vendor_dir", lambda: tmp_path / "absent")
        monkeypatch.setattr(render_module, "llm_d_vendor_dir", lambda: tmp_path / "absent")

        response = client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0")))

        assert response.status_code == 503
        assert "unavailable" in response.json()["detail"]

    def test_an_unstated_limit_is_refused_rather_than_defaulted(self):
        engine = _engine("agg", "0.24.0")
        engine["agg"]["max_num_seqs"] = _field(None, "not-modeled")

        response = client.post("/deploy", json=_body("dynamo-dgd", engine))

        assert response.status_code == 422
        detail = response.json()["detail"]
        assert "agg.max_num_seqs" in detail
        assert "Re-run the prediction" in detail

    @pytest.mark.parametrize(
        ("field_name", "value"),
        [
            ("enable_chunked_prefill", True),
            ("kv_cache_dtype", "fp8"),
            ("quantization", "fp8"),
        ],
    )
    def test_a_limit_the_generator_cannot_render_is_refused(self, field_name, value):
        engine = _engine("agg", "0.24.0")
        engine["agg"][field_name] = _field(value, "evaluated")

        response = client.post("/deploy", json=_body("dynamo-dgd", engine))

        assert response.status_code == 422
        detail = response.json()["detail"]
        assert field_name in detail
        assert "cannot render" in detail

    def test_backend_defaults_and_not_modeled_limits_still_render(self):
        response = client.post("/deploy", json=DGD_AGG)

        assert response.status_code == 200, response.text
        assert DGD_AGG["engine"]["agg"]["kv_cache_dtype"]["source"] == "backend-default"

    def test_a_backend_default_with_no_value_is_left_to_the_pinned_engine(self):
        engine = _engine("agg", "0.24.0")
        engine["agg"]["gpu_memory_utilization"] = _field(None, "backend-default")
        engine["agg"]["enable_prefix_caching"] = _field(None, "backend-default")

        lowered = candidate_config(_section(engine), system="h200_sxm", concurrency=None)
        # No value was evaluated, so the candidate states none: the pinned
        # engine applies its documented default.
        assert "agg_gpu_memory_utilization" not in lowered
        # The generator renders prefix caching only as a negation, so omitting
        # it would disable it instead of preserving the default.
        assert lowered["agg_enable_prefix_caching"] is True

        response = client.post("/deploy", json=_body("dynamo-dgd", engine))

        assert response.status_code == 200, response.text
        payload = response.json()
        documents = [doc for doc in yaml.safe_load_all(_files(payload)["k8s_deploy.yaml"]) if doc]
        args = documents[0]["spec"]["services"]["VllmWorker"]["extraPodSpec"]["mainContainer"]["args"]
        assert "--no-enable-prefix-caching" not in args
        assert any("pinned engine's default" in item for item in payload["warnings"])

    def test_a_backend_default_without_a_backend_default_is_still_refused(self):
        engine = _engine("agg", "0.24.0")
        engine["agg"]["max_num_seqs"] = _field(None, "backend-default")

        response = client.post("/deploy", json=_body("dynamo-dgd", engine))

        # Admission is a limit the deployment must state, so a null default is
        # an unstated limit, not something to leave out.
        assert response.status_code == 422
        assert "agg.max_num_seqs" in response.json()["detail"]

    @pytest.mark.parametrize(
        "field",
        [
            {"namespace": "a$(id)"},
            {"name_prefix": 'x";reboot'},
            {"image": "img;rm -rf /"},
        ],
    )
    def test_a_script_unsafe_input_is_rejected(self, field):
        response = client.post("/deploy", json=_body("dynamo-dgd", _engine("agg", "0.24.0"), **field))

        assert response.status_code == 422

    def test_dns_and_image_shaped_inputs_still_render(self):
        response = client.post(
            "/deploy",
            json=_body(
                "dynamo-dgd",
                _engine("agg", "0.24.0"),
                namespace="team-a",
                name_prefix="abc",
                image="nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.3.0",
            ),
        )

        assert response.status_code == 200, response.text

    def test_a_different_engine_release_is_refused_with_the_way_out(self, monkeypatch, tmp_path):
        # This test only exercises validation, so make the target available even
        # where the vendored tree or kustomize is absent.
        monkeypatch.setattr(catalog, "llm_d_vendor_dir", lambda: tmp_path)
        monkeypatch.setattr(catalog, "kustomize_command", lambda: ["kustomize", "build"])

        response = client.post("/deploy", json=_body("llm-d", _engine("agg", "0.24.0")))

        # Refused before the render gate, so it does not depend on the vendor tree.
        assert response.status_code == 422
        detail = response.json()["detail"]
        assert "pins vllm 0.31.0" in detail
        assert "when the simulator offers one" in detail
        assert "allow_engine_version_mismatch=true" in detail

    def test_a_mismatched_image_is_a_warning_when_the_caller_accepts_it(self):
        response = client.post(
            "/deploy",
            json=_body(
                "dynamo-dgd",
                _engine("agg", "0.31.0"),
                image="nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.3.0",
                allow_engine_version_mismatch=True,
            ),
        )

        assert response.status_code == 200
        payload = response.json()
        assert any("replaces the target's pinned" in item for item in payload["warnings"])
        assert "0.31.0" in _files(payload)["PROVENANCE.md"]

    def test_an_accepted_mismatch_without_an_image_is_still_a_warning(self):
        response = client.post(
            "/deploy",
            json=_body(
                "dynamo-dgd",
                _engine("agg", "0.31.0"),
                allow_engine_version_mismatch=True,
            ),
        )

        assert response.status_code == 200
        payload = response.json()
        assert any("target's pinned image runs 0.24.0" in item for item in payload["warnings"])
        assert "0.31.0" in _files(payload)["PROVENANCE.md"]


class TestDynamoDgdArtifact:
    def test_an_aggregated_artifact_renders_and_passes_every_check(self):
        response = client.post("/deploy", json=DGD_AGG)

        assert response.status_code == 200, response.text
        payload = response.json()
        assert [check["id"] for check in payload["checks"]] == [
            "kustomize-build",
            "resources",
            "engine-limits",
            "images",
            "placeholders",
            "router-config",
        ]
        assert all(check["status"] != "failed" for check in payload["checks"])
        # This section names no router and the target installs none of its own,
        # so the check reports that nothing can be compared rather than passing.
        assert payload["checks"][-1]["status"] == "skipped"

        files = _files(payload)
        assert set(files) >= {
            "README.md",
            "PROVENANCE.md",
            "install.sh",
            "preflight.sh",
            "verify.sh",
            "k8s_deploy.yaml",
        }

        documents = [doc for doc in yaml.safe_load_all(files["k8s_deploy.yaml"]) if doc]
        assert [doc["kind"] for doc in documents] == ["DynamoGraphDeployment"]
        worker = documents[0]["spec"]["services"]["VllmWorker"]
        assert worker["replicas"] == 2
        args = worker["extraPodSpec"]["mainContainer"]["args"]
        assert args[args.index("--max-model-len") + 1] == "5056"
        assert args[args.index("--max-num-seqs") + 1] == "128"
        assert args[args.index("--tensor-parallel-size") + 1] == "2"

    def test_the_bundle_records_the_image_and_the_pins_it_used(self):
        files = _files(client.post("/deploy", json=DGD_AGG).json())

        provenance = files["PROVENANCE.md"]
        assert "nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.3.0" in provenance
        assert catalog.DYNAMO_VERSION in provenance
        assert "kustomize-build | skipped" in provenance

    def test_a_disaggregated_artifact_renders_both_pools(self):
        response = client.post("/deploy", json=_body("dynamo-dgd", _engine("disagg", "0.24.0")))

        assert response.status_code == 200, response.text
        documents = [
            doc for doc in yaml.safe_load_all(_files(response.json())["k8s_deploy.yaml"]) if doc
        ]
        services = documents[0]["spec"]["services"]
        prefill = services["VllmPrefillWorker"]["extraPodSpec"]["mainContainer"]["args"]
        decode = services["VllmDecodeWorker"]["extraPodSpec"]["mainContainer"]["args"]
        assert prefill[prefill.index("--tensor-parallel-size") + 1] == "1"
        assert prefill[prefill.index("--max-num-seqs") + 1] == "32"
        assert decode[decode.index("--tensor-parallel-size") + 1] == "2"
        assert decode[decode.index("--max-num-seqs") + 1] == "128"
        assert services["VllmPrefillWorker"]["replicas"] == 1
        assert services["VllmDecodeWorker"]["replicas"] == 3

    def test_provenance_records_passthrough_names_and_not_their_values(self):
        engine = _engine("agg", "0.24.0")
        engine["agg"]["extra_args"] = [
            "--attention-config",
            '{"token":"sk-artifact-should-not-record-this"}',
        ]
        engine["agg"]["env"] = {"HF_TOKEN": "hf-artifact-should-not-record-this"}

        payload = client.post("/deploy", json=_body("dynamo-dgd", engine)).json()

        provenance = _files(payload)["PROVENANCE.md"]
        assert "sk-artifact-should-not-record-this" not in provenance
        assert "hf-artifact-should-not-record-this" not in provenance
        assert "## Not evaluated" in provenance
        assert "`--attention-config`" in provenance
        assert "`HF_TOKEN`" in provenance
        # The evaluated block is the one the prediction depended on, so the
        # passthrough keys must not be presented as part of it.
        assert '"extra_args"' not in provenance
        assert '"env"' not in provenance

    def test_passthrough_reaches_only_its_own_pool_and_is_gated(self):
        engine = _engine("disagg", "0.24.0")
        engine["decode"]["kv_cache_dtype"] = _field(None, "not-modeled")
        engine["decode"]["extra_args"] = ["--kv-cache-dtype", "fp8", "--attention-config", '{"backend":"X"}']
        engine["decode"]["env"] = {"VLLM_ENGINE_READY_TIMEOUT_S": "3600"}

        response = client.post("/deploy", json=_body("dynamo-dgd", engine))

        assert response.status_code == 200, response.text
        payload = response.json()
        checks = {check["id"]: check for check in payload["checks"]}
        assert checks["passthrough"]["status"] == "passed"
        assert any("did not evaluate" in warning for warning in payload["warnings"])
        documents = [doc for doc in yaml.safe_load_all(_files(payload)["k8s_deploy.yaml"]) if doc]
        services = documents[0]["spec"]["services"]
        decode = services["VllmDecodeWorker"]["extraPodSpec"]["mainContainer"]
        prefill = services["VllmPrefillWorker"]["extraPodSpec"]["mainContainer"]
        assert decode["args"][-4:] == engine["decode"]["extra_args"]
        assert {"name": "VLLM_ENGINE_READY_TIMEOUT_S", "value": "3600"} in decode["env"]
        assert "--attention-config" not in prefill["args"]

    @pytest.mark.parametrize(
        "token",
        ["--max-num-seqs=64", "--no-enable-prefix-caching", "--model", "--served-model-name", "-tp"],
    )
    def test_passthrough_is_refused_on_every_target(self, token):
        # Model identity belongs to the section, and a stated limit belongs to
        # its field: a target that writes the model positionally cannot make a
        # second spelling of it acceptable, so the refusal cannot depend on the
        # target's argv.
        for target, version in (("dynamo-dgd", "0.24.0"), ("llm-d", "0.31.0")):
            engine = _engine("agg", version)
            engine["agg"]["extra_args"] = [token]

            response = client.post("/deploy", json=_body(target, engine))

            assert response.status_code == 422, (target, response.text)
            assert token.split("=", 1)[0] in response.json()["detail"]

    def test_the_zip_carries_the_same_files_with_runnable_scripts(self):
        response = client.post("/deploy?format=zip", json=DGD_AGG)

        assert response.status_code == 200
        assert response.headers["content-type"] == "application/zip"
        assert "attachment" in response.headers["content-disposition"]
        archive = zipfile.ZipFile(io.BytesIO(response.content))
        assert set(archive.namelist()) >= {"k8s_deploy.yaml", "install.sh", "PROVENANCE.md"}
        modes = {info.filename: (info.external_attr >> 16) & 0o777 for info in archive.infolist()}
        assert modes["install.sh"] == 0o755
        assert modes["k8s_deploy.yaml"] == 0o644
        manifest = archive.read("k8s_deploy.yaml").decode()
        assert "kind: DynamoGraphDeployment" in manifest

    def test_the_readme_states_the_layout_and_the_gpu_request(self):
        files = _files(client.post("/deploy", json=DGD_AGG).json())

        readme = files["README.md"]
        assert "k8s_deploy.yaml" in readme
        assert "accelerator(s)" in readme
        assert "DynamoGraphDeployment" in readme

    def test_install_creates_the_namespace_before_preflight(self):
        install = _files(client.post("/deploy", json=DGD_AGG).json())["install.sh"]

        assert install.index("create namespace") < install.index("./preflight.sh")

    def test_the_uninstall_command_matches_the_single_manifest(self):
        readme = _files(client.post("/deploy", json=DGD_AGG).json())["README.md"]

        assert "kubectl delete -n configiq -f k8s_deploy.yaml" in readme
        assert "-k ." not in readme


class TestDeployableSubset:
    """The deployable subset is derived from the overlay the generator rendered.

    These run without the vendored llm-d tree or kustomize, so they are the
    guard that still fires where the render gate is skipped.
    """

    OVERLAY: ClassVar[dict[str, Any]] = {
        "apiVersion": "kustomize.config.k8s.io/v1beta1",
        "kind": "Kustomization",
        "resources": ["llm-d/guides/pd-disaggregation/modelserver/gpu/vllm/base"],
        "configurations": ["name-reference.yaml"],
        "patches": [{"path": "patch-decode.yaml"}, {"path": "patch-prefill.yaml"}],
    }

    def _rendered(self, **overrides: str) -> dict[str, str]:
        rendered = {
            "kustomization.yaml": yaml.safe_dump(self.OVERLAY),
            "name-reference.yaml": "nameReference:\n",
            "patch-decode.yaml": "patch: decode\n",
            "patch-prefill.yaml": "patch: prefill\n",
            "cli_args_decode": "--max-num-seqs 8\n",
            "run_0.sh": "#!/bin/sh\n",
            "sflow.yaml": "scenario: true\n",
        }
        rendered.update(overrides)
        return rendered

    def test_every_file_the_overlay_references_is_kept(self):
        kept = render_module._deployable_subset(self._rendered(), catalog.TARGETS["llm-d"])

        assert set(kept) == {
            "kustomization.yaml",
            "name-reference.yaml",
            "patch-decode.yaml",
            "patch-prefill.yaml",
        }

    def test_the_measurement_files_are_not_part_of_the_bundle(self):
        rendered = self._rendered()

        kept = render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

        assert set(rendered) - set(kept) == {"cli_args_decode", "run_0.sh", "sflow.yaml"}

    def test_a_resource_is_kept_only_when_the_render_produced_it(self):
        overlay = {**self.OVERLAY, "resources": ["llm-d/base", "extra.yaml"]}
        rendered = self._rendered(
            **{"kustomization.yaml": yaml.safe_dump(overlay), "extra.yaml": "kind: ConfigMap\n"}
        )

        kept = render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

        assert "extra.yaml" in kept
        assert "llm-d/base" not in kept

    def test_a_reference_the_generator_did_not_produce_is_an_error(self):
        rendered = self._rendered()
        del rendered["name-reference.yaml"]

        with pytest.raises(render_module.DeployRenderError, match="name-reference.yaml"):
            render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

    def test_a_kustomization_that_is_not_a_mapping_is_an_error(self):
        rendered = self._rendered(**{"kustomization.yaml": "- not a mapping\n"})

        with pytest.raises(render_module.DeployRenderError, match="not a Kustomization"):
            render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

    def test_a_missing_kustomization_is_an_error(self):
        rendered = self._rendered()
        del rendered["kustomization.yaml"]

        with pytest.raises(render_module.DeployRenderError, match="no deployable overlay"):
            render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

    def test_an_unparsable_kustomization_is_an_error(self):
        rendered = self._rendered(**{"kustomization.yaml": "resources: [\n"})

        with pytest.raises(render_module.DeployRenderError, match="unparsable"):
            render_module._deployable_subset(rendered, catalog.TARGETS["llm-d"])

    def test_a_single_manifest_target_keeps_only_its_manifest(self):
        rendered = {"k8s_deploy.yaml": "kind: DynamoGraphDeployment\n", "sflow.yaml": "x\n"}

        kept = render_module._deployable_subset(rendered, catalog.TARGETS["dynamo-dgd"])

        assert set(kept) == {"k8s_deploy.yaml"}

    def test_the_layout_lists_the_name_reference_a_disaggregatedset_needs(self):
        layout = bundle_module._layout(
            _section(_engine("disagg", "0.31.0")), catalog.TARGETS["llm-d"]
        )

        assert "`name-reference.yaml`" in layout

    def test_the_layout_has_no_name_reference_for_a_deployment(self):
        layout = bundle_module._layout(_section(_engine("agg", "0.31.0")), catalog.TARGETS["llm-d"])

        assert "`name-reference.yaml`" not in layout


@requires_kustomize
class TestLlmdArtifact:
    def test_an_aggregated_overlay_renders_a_deployment(self):
        response = client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0")))

        assert response.status_code == 200, response.text
        payload = response.json()
        assert all(check["status"] != "failed" for check in payload["checks"])

        files = _files(payload)
        assert "llm-d/guides/optimized-baseline/modelserver/gpu/vllm/base/kustomization.yaml" in files
        assert "llm-d/guides/pd-disaggregation/modelserver/gpu/vllm/base/kustomization.yaml" not in files
        assert "name-reference.yaml" not in files
        overlay = yaml.safe_load(files["kustomization.yaml"])
        assert overlay["resources"] == ["llm-d/guides/optimized-baseline/modelserver/gpu/vllm/base"]
        assert overlay["namespace"] == "configiq"
        assert "images" not in overlay

    def test_an_aggregated_overlay_carries_passthrough_without_replacing_the_argv(self):
        baseline = _files(
            client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0"))).json()
        )
        engine = _engine("agg", "0.31.0")
        engine["agg"]["extra_args"] = ["--attention-config", '{"backend":"X"}']
        engine["agg"]["env"] = {"VLLM_ENGINE_READY_TIMEOUT_S": "3600"}

        payload = client.post("/deploy", json=_body("llm-d", engine)).json()

        checks = {check["id"]: check for check in payload["checks"]}
        assert checks["passthrough"]["status"] == "passed", checks["passthrough"]
        assert checks["resources"]["status"] == "passed", checks["resources"]

        files = _files(payload)
        touched = [
            name
            for name, text in files.items()
            if name.endswith((".yaml", ".yml")) and "--attention-config" in text
        ]
        assert len(touched) == 1, touched
        server = _only_model_server(files[touched[0]])
        before = _only_model_server(baseline[touched[0]])

        assert server["args"][-2:] == ["--attention-config", '{"backend":"X"}']
        assert {"name": "VLLM_ENGINE_READY_TIMEOUT_S", "value": "3600"} in server["env"]
        # An aggregated patch writes the whole argv, so appending must not drop
        # what the target already renders there.
        assert server["args"][: len(before["args"])] == before["args"]
        existing_env = {item["name"] for item in before.get("env") or []}
        assert existing_env <= {item["name"] for item in server["env"]}

    def test_a_disaggregated_overlay_pins_the_sidecar_and_renders_a_disaggregatedset(self):
        response = client.post("/deploy", json=_body("llm-d", _engine("disagg", "0.31.0")))

        assert response.status_code == 200, response.text
        payload = response.json()
        assert all(check["status"] != "failed" for check in payload["checks"])

        files = _files(payload)
        assert "name-reference.yaml" in files
        overlay = yaml.safe_load(files["kustomization.yaml"])
        # Every bundle-root file the overlay names has to ship with it: the
        # gate builds this same tree, and kustomize fails on a missing one.
        for reference in overlay.get("configurations") or []:
            assert reference in files
        for patch in overlay.get("patches") or []:
            if isinstance(patch, dict) and patch.get("path"):
                assert patch["path"] in files
        assert overlay["images"] == [
            {
                "name": "ghcr.io/llm-d/llm-d-router-disagg-sidecar",
                "newName": "ghcr.io/llm-d/llm-d-router-disagg-sidecar",
                "newTag": "v1.0.0",
            }
        ]
        # The gate that produced these files rendered a DisaggregatedSet.
        kinds = {check["id"]: check for check in payload["checks"]}
        assert kinds["resources"]["status"] == "passed"
        assert "DisaggregatedSet" in kinds["resources"]["detail"]

    def test_a_disaggregated_overlay_carries_each_pool_passthrough(self):
        engine = _engine("disagg", "0.31.0")
        engine["prefill"]["extra_args"] = ["--enforce-eager"]
        engine["decode"]["env"] = {"VLLM_USE_RUST_FRONTEND": "1"}

        response = client.post("/deploy", json=_body("llm-d", engine))

        assert response.status_code == 200, response.text
        checks = {check["id"]: check for check in response.json()["checks"]}
        assert checks["passthrough"]["status"] == "passed"

    def test_the_bundle_carries_the_router_values_it_installs(self):
        payload = client.post("/deploy", json=_body("llm-d", _engine("disagg", "0.31.0"))).json()
        files = _files(payload)

        install = files["install.sh"]
        assert catalog.LLM_D_ROUTER_VALUES_BY_MODE["disagg"] in install
        assert catalog.LLM_D_ROUTER_BASE_VALUES in install
        assert catalog.ROUTER_CHART_VERSION in install
        assert "llm-d-hf-token" in files["preflight.sh"]
        for reference in (
            f"llm-d/{catalog.LLM_D_ROUTER_BASE_VALUES}",
            f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['disagg']}",
        ):
            assert reference in files
        checks = {check["id"]: check for check in payload["checks"]}
        assert checks["install-references"]["status"] == "passed"

    def test_an_aggregated_bundle_carries_its_router_values(self):
        payload = client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0"))).json()
        files = _files(payload)

        assert f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['agg']}" in files
        assert f"llm-d/{catalog.LLM_D_ROUTER_BASE_VALUES}" in files

    def _installed_router_digest(self, mode: str) -> str:
        """The digest of the configuration text the bundle's router values embed."""
        reference = catalog.llm_d_vendor_dir() / catalog.LLM_D_ROUTER_VALUES_BY_MODE[mode]
        values = yaml.safe_load(reference.read_text())
        (text,) = values["router"]["epp"]["pluginsCustomConfig"].values()
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    @pytest.mark.parametrize(
        ("mode", "policy", "path"),
        [
            ("agg", "llm-d-optimized-baseline", "guides/optimized-baseline.yaml"),
            ("disagg", "llm-d-pd-disaggregation", "guides/pd-disaggregation.yaml"),
        ],
    )
    def test_the_artifact_installs_the_router_configuration_the_run_evaluated(
        self, mode, policy, path
    ):
        router = _router(policy=policy, path=path, sha256=self._installed_router_digest(mode))

        payload = client.post(
            "/deploy", json=_body("llm-d", _engine(mode, "0.31.0", router=router))
        ).json()

        checks = {check["id"]: check for check in payload["checks"]}
        assert checks["router-config"]["status"] == "passed", checks["router-config"]
        assert policy in checks["router-config"]["detail"]

    def test_a_router_configuration_the_target_does_not_install_is_refused(self):
        router = _router(sha256="0" * 64)

        response = client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0", router=router)))

        assert response.status_code == 500
        assert "router-config" in response.json()["detail"]

    def test_install_runs_preflight_after_prerequisites(self):
        install = _files(client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0"))).json())[
            "install.sh"
        ]

        assert install.index("Applying Inference Extension") < install.index("./preflight.sh")

    def test_preflight_requires_only_the_crds_the_release_ships(self):
        preflight = _files(client.post("/deploy", json=_body("llm-d", _engine("agg", "0.31.0"))).json())[
            "preflight.sh"
        ]
        required = {
            line.split("require_crd ", 1)[1].strip().strip("'\"")
            for line in preflight.splitlines()
            if line.startswith("require_crd ")
        }

        assert required == {"inferencepools.inference.networking.k8s.io"}




class TestSuppliedModelConfig:
    def test_a_supplied_config_avoids_resolving_the_model_id(self):
        config = {
            "architectures": ["Qwen3ForCausalLM"],
            "model_type": "qwen3",
            "hidden_size": 5120,
            "num_hidden_layers": 64,
            "num_attention_heads": 40,
            "num_key_value_heads": 8,
            "intermediate_size": 25600,
            "vocab_size": 151936,
            "max_position_embeddings": 40960,
        }
        engine = _engine("agg", "0.24.0", model="configiq/not-resolvable-model")

        response = client.post(
            "/deploy",
            json=_body("dynamo-dgd", engine, model_config_data=config),
        )

        assert response.status_code == 200, response.text
        documents = [
            doc for doc in yaml.safe_load_all(_files(response.json())["k8s_deploy.yaml"]) if doc
        ]
        args = documents[0]["spec"]["services"]["VllmWorker"]["extraPodSpec"]["mainContainer"]["args"]
        assert args[args.index("--model") + 1] == "configiq/not-resolvable-model"


class TestEngineLowering:
    def test_the_candidate_config_copies_every_evaluated_limit(self):
        engine = _section(_engine("disagg", "0.31.0"))

        config = candidate_config(engine, system="h200_sxm", concurrency=96)

        assert config["deployment_mode"] == "disagg"
        assert config["model_name"] == "Qwen/Qwen3-32B"
        assert config["backend_version"] == "0.31.0"
        assert config["hardware_sku"] == "h200_sxm"
        assert config["prefill_tp"] == 1
        assert config["decode_tp"] == 2
        assert config["prefill_replicas"] == 1
        assert config["decode_replicas"] == 3
        assert config["prefill_max_num_seqs"] == 32
        assert config["decode_max_num_batched_tokens"] == 8192
        assert config["decode_gpu_memory_utilization"] == 0.9
        assert config["decode_context_length"] == 5056
        assert config["concurrency"] == 96

    def test_an_omitted_concurrency_uses_the_run_own_batch_ceiling(self):
        engine = _section(_engine("agg", "0.24.0"))

        config = candidate_config(engine, system="h200_sxm", concurrency=None)

        assert config["concurrency"] == 128 * 2

    def test_a_missing_backend_version_stops_the_lowering(self):
        engine = _section(_engine("agg", "0.31.0", backend_version=None))

        with pytest.raises(DeployUnsupportedRequest, match="backend version"):
            candidate_config(engine, system="h200_sxm", concurrency=1)

    def test_a_mode_the_target_does_not_render_is_refused(self):
        target = dataclasses.replace(catalog.TARGETS["dynamo-dgd"], modes=("agg",))

        with pytest.raises(DeployUnsupportedRequest, match="does not render 'disagg'"):
            render_module.render(
                DeployRequest.model_validate(
                    _body("dynamo-dgd", _engine("disagg", "0.24.0"))
                ),
                target,
            )


class TestEngineLimitGate:
    def _role_and_args(self):
        role = _section(_engine("agg", "0.24.0")).agg
        args = ["--model", "Qwen/Qwen3-32B"]
        for flag, field_name in render_module._LIMIT_FLAGS:
            args.extend([flag, str(getattr(role, field_name).value)])
        if role.enable_prefix_caching.value is False:
            args.append("--no-enable-prefix-caching")
        return role, args

    def _failures(self, role, args):
        failures, _ = render_module._assert_engine_limits(
            [("agg", role.replicas.value, [{"name": "modelserver", "args": args}])],
            _section(_engine("agg", "0.24.0")),
        )
        return failures

    def test_every_rendered_limit_is_asserted(self):
        role, args = self._role_and_args()

        failures, assertions = render_module._assert_engine_limits(
            [("agg", role.replicas.value, [{"name": "modelserver", "args": args}])],
            _section(_engine("agg", "0.24.0")),
        )

        assert failures == []
        assert assertions == len(render_module._LIMIT_FLAGS) + len(
            render_module._NEGATED_FLAGS
        ) + 1

    @pytest.mark.parametrize("flag", ["--block-size", "--gpu-memory-utilization"])
    def test_a_tampered_value_fails(self, flag):
        role, args = self._role_and_args()
        args[args.index(flag) + 1] = "999"

        assert any(flag in failure for failure in self._failures(role, args))

    def test_prefix_caching_presence_is_asserted(self):
        role, args = self._role_and_args()
        args.remove("--no-enable-prefix-caching")

        assert any(
            "--no-enable-prefix-caching" in failure for failure in self._failures(role, args)
        )


ROUTER_CONFIG_TEXT = (
    "apiVersion: llm-d.ai/v1\n"
    "kind: EndpointPickerConfig\n"
    "plugins:\n"
    "  - type: prefix-cache-scorer\n"
)


def _router_values(text: str = ROUTER_CONFIG_TEXT) -> str:
    """A Helm values document shaped like the llm-d router's, one config embedded."""
    return yaml.safe_dump({"router": {"epp": {"pluginsCustomConfig": {"config.yaml": text}}}})


def _router(**overrides: Any) -> dict[str, Any]:
    router = {
        "policy": "llm-d-optimized-baseline",
        "path": "guides/optimized-baseline.yaml",
        "sha256": hashlib.sha256(ROUTER_CONFIG_TEXT.encode()).hexdigest(),
        "version": "v1.0.0-blis.6",
    }
    router.update(overrides)
    return router


def _target(kind: str = "llm-d") -> catalog.DeployTarget:
    return catalog.DeployTarget(
        id=kind,
        name=kind,
        description="",
        kind=kind,
        modes=("agg", "disagg"),
        backends=("vllm",),
        engine_versions=("0.31.0",),
    )


class TestRouterConfigGate:
    """The artifact has to install the router configuration the run evaluated."""

    def _check(self, engine: dict[str, Any], files: dict[str, str], kind: str = "llm-d"):
        return render_module._assert_router_config(_section(engine), files, _target(kind))

    def test_the_digest_the_run_reported_must_be_the_one_the_values_carry(self):
        engine = _engine("agg", "0.31.0", router=_router())
        reference = f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['agg']}"

        check = self._check(engine, {reference: _router_values()})

        assert check.status == "passed"
        assert "llm-d-optimized-baseline" in check.detail

    def test_a_different_configuration_fails_instead_of_deploying_it(self):
        engine = _engine("agg", "0.31.0", router=_router(sha256="0" * 64))
        reference = f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['agg']}"

        check = self._check(engine, {reference: _router_values()})

        assert check.status == "failed"
        assert "llm-d-optimized-baseline" in check.detail

    def test_values_with_no_configuration_text_cannot_be_compared(self):
        engine = _engine("agg", "0.31.0", router=_router())
        reference = f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['agg']}"

        assert self._check(engine, {reference: "router: {}"}).status == "failed"
        assert self._check(engine, {}).status == "failed"

    def test_the_disaggregated_layout_compares_the_pd_values(self):
        engine = _engine("disagg", "0.31.0", router=_router())

        check = self._check(
            engine, {f"llm-d/{catalog.LLM_D_ROUTER_VALUES_BY_MODE['disagg']}": _router_values()}
        )

        assert check.status == "passed"

    def test_a_section_with_no_router_is_reported_as_unavailable(self):
        check = self._check(_engine("agg", "0.31.0"), {})

        assert check.status == "skipped"
        assert "no router configuration" in check.detail

    def test_a_target_with_no_router_values_is_reported_as_unavailable(self):
        # The artifact cannot carry the router, so it is not a fidelity failure:
        # it says what it cannot do and the rest of the bundle still renders.
        check = self._check(_engine("agg", "0.24.0", router=_router()), {}, kind="dynamo-dgd")

        assert check.status == "skipped"
        assert "cannot carry" in check.detail


class TestPassthroughGate:
    def _failures(self, args, env):
        engine = _engine("agg", "0.24.0")
        engine["agg"]["extra_args"] = ["--a", "1", "--b"]
        engine["agg"]["env"] = {"X": "1"}
        failures, _ = render_module._assert_passthrough(
            [("agg", 2, [{"name": "modelserver", "args": args, "env": env}])], _section(engine)
        )
        return failures

    def test_the_arguments_must_appear_in_order_with_the_env(self):
        assert self._failures(["--model", "m", "--a", "1", "--b"], [{"name": "X", "value": "1"}]) == []
        assert self._failures(["--model", "m", "--b", "--a", "1"], [{"name": "X", "value": "1"}])
        assert self._failures(["--model", "m", "--a", "1", "--b"], [{"name": "X", "value": "2"}])

    def test_a_variable_filled_from_a_secret_is_neither_replaced_nor_passed(self):
        secret = {"name": "X", "valueFrom": {"secretKeyRef": {"name": "s", "key": "k"}}}
        engine = _engine("agg", "0.24.0")
        engine["agg"]["env"] = {"X": "1"}
        roles = [("agg", 2, [{"name": "modelserver", "args": [], "env": [secret, {"name": "X", "value": "1"}]}])]

        with pytest.raises(DeployUnsupportedRequest, match="agg: X"):
            render_module._refuse_secret_overrides(roles, _section(engine))
        assert self._failures(["--a", "1", "--b"], [secret, {"name": "X", "value": "1"}])


class TestKustomizeCommand:
    def test_an_override_binary_gets_the_build_subcommand(self, monkeypatch):
        monkeypatch.setenv("KUSTOMIZE_BIN", "/opt/kustomize")
        monkeypatch.setattr(
            catalog.shutil,
            "which",
            lambda name: "/opt/kustomize" if name == "/opt/kustomize" else None,
        )

        assert catalog.kustomize_command() == ["/opt/kustomize", "build"]

    def test_a_missing_override_binary_is_unavailable(self, monkeypatch):
        monkeypatch.setenv("KUSTOMIZE_BIN", "/opt/absent")
        monkeypatch.setattr(catalog.shutil, "which", lambda name: None)

        assert catalog.kustomize_command() is None


class TestVendorPins:
    def test_the_fetch_script_matches_the_catalog_pins(self):
        service_root = Path(__file__).resolve().parents[2]
        text = (service_root / "scripts" / "fetch-llm-d-vendor.sh").read_text()

        assert catalog.LLM_D_REVISION in text
        for path in catalog.LLM_D_VENDOR_PATHS:
            assert path in text

    def test_every_pinned_subtree_exists_in_a_vendored_tree(self):
        if not catalog.llm_d_vendor_dir().is_dir():
            pytest.skip("the pinned llm-d tree is not vendored in this environment")
        for path in catalog.LLM_D_VENDOR_PATHS:
            assert (catalog.llm_d_vendor_dir() / path).is_dir()

    def test_the_engine_fields_serialize_with_their_source(self):
        engine = _section(_engine("agg", "0.31.0"))

        payload = json.loads(engine.model_dump_json())

        assert payload["agg"]["max_num_seqs"] == {"value": 128, "source": "evaluated"}
        assert payload["agg"]["enable_chunked_prefill"] == {"value": None, "source": "not-modeled"}
