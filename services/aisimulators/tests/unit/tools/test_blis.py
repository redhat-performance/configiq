from __future__ import annotations

import hashlib
import json
import math
from dataclasses import replace
from pathlib import Path

import pytest
import yaml

from tests.unit.tools.blis_router_fixtures import (
    ROUTER_FILES,
    ROUTER_POLICIES,
    router_report,
    router_runtime,
)
from tools.api_service.blis import engines as blis_engines
from tools.api_service.blis import router as blis_router
from tools.api_service.blis import service as blis_service
from tools.api_service.blis.catalog import (
    BlisCatalog,
    CatalogChip,
    CatalogModel,
    ModelResolution,
    parse_catalog,
    parse_model,
    read_catalog,
)
from tools.api_service.blis.engines import BlisEngine
from tools.api_service.blis.errors import BlisCatalogError, BlisUnsupportedRequest
from tools.api_service.blis.memory import pool_memory_from_result
from tools.api_service.blis.runner import (
    BlisExecutionError,
    RunRequest,
    build_run_command,
    normalize_result,
    parse_result,
)
from tools.api_service.blis.runtime import BlisRuntime
from tools.api_service.blis.scenario import (
    ScenarioPoolRequest,
    ScenarioRequest,
    build_documents,
    write_scenario,
)
from tools.api_service.engine_models import EngineSection
from tools.api_service.replay.capture import ReplayRecorder, capture_into


def _catalog_model(
    name: str,
    repo: str | None,
    *,
    architecture: str = "Qwen3ForCausalLM",
    context_window: int | None = 40960,
    experts: int | None = None,
    experts_top_k: int | None = None,
    attention_heads: int = 40,
    attention_kv_heads: int = 8,
) -> CatalogModel:
    return CatalogModel(
        name=name,
        hf_repo=repo,
        architecture=architecture,
        context_window=context_window,
        experts=experts,
        experts_top_k=experts_top_k,
        attention_kind="gqa",
        attention_heads=attention_heads,
        attention_kv_heads=attention_kv_heads,
    )


@pytest.fixture
def catalog() -> BlisCatalog:
    return BlisCatalog(
        models={
            "qwen3-32b": _catalog_model("qwen3-32b", "Qwen/Qwen3-32B"),
            "glm-5": _catalog_model("glm-5", "zai-org/GLM-5"),
        },
        chips={
            "h100": CatalogChip(name="h100", memory_gib=80),
            "h200": CatalogChip(name="h200", memory_gib=141),
            "a100-sxm": CatalogChip(name="a100-sxm", memory_gib=80),
            "gb200-nvl72": CatalogChip(name="gb200-nvl72", memory_gib=192, gpus_per_node=4),
        },
        fabrics=("ib-400g", "roce-200g"),
    )


def _catalog_document() -> dict:
    """A report shaped exactly like `blis catalog list --json`."""
    return {
        "models": [
            {
                "name": "qwen3-32b",
                "source": {
                    "provider": "huggingface",
                    "repo": "Qwen/Qwen3-32B",
                    "revision": "abc123",
                },
                "architecture": "Qwen3ForCausalLM",
                "context_window": 40960,
                "layers": 64,
                "hidden_size": 5120,
                "vocab_size": 151936,
                "weight_dtype": "bf16",
                "attention": {"kind": "gqa", "heads": 40, "kv_heads": 8, "head_dim": 128},
            },
            {
                "name": "qwen3-30b-a3b",
                "source": {"provider": "huggingface", "repo": "Qwen/Qwen3-30B-A3B"},
                "architecture": "Qwen3MoeForCausalLM",
                "layers": 48,
                "hidden_size": 2048,
                "vocab_size": 151936,
                "weight_dtype": "bf16",
                "attention": {"kind": "gqa", "heads": 32, "kv_heads": 4, "head_dim": 128},
                "experts": {"count": 128, "top_k": 8},
                "drafters": [{"name": "speculator", "method": "mtp", "num_spec_tokens": 1}],
            },
            {
                # A draft graph can be published under the served model's repo.
                "name": "speculator",
                "source": {"provider": "huggingface", "repo": "Qwen/Qwen3-30B-A3B"},
                "architecture": "Qwen3MoeForCausalLM",
                "layers": 1,
                "hidden_size": 2048,
                "vocab_size": 151936,
                "weight_dtype": "bf16",
                "attention": {"kind": "gqa", "heads": 32, "kv_heads": 4, "head_dim": 128},
            },
            {
                # A graph that states no window: the report must carry that gap
                # rather than a value derived from a file the build never read.
                "name": "no-window",
                "source": {"provider": "huggingface", "repo": "org/NoWindow"},
                "architecture": "Qwen3ForCausalLM",
                "attention": {"kind": "gqa", "heads": 32, "kv_heads": 8, "head_dim": 128},
            },
            {
                "name": "mla-model",
                "source": {"provider": "huggingface", "repo": "org/Mla"},
                "architecture": "DeepseekV3ForCausalLM",
                "context_window": 1048576,
                "attention": {"kind": "mla", "heads": 128, "kv_heads": 1, "head_dim": 576},
                "experts": {"count": 256, "top_k": 8},
            },
            {
                "name": "deepseek-v4-pro",
                "source": {"provider": "huggingface", "repo": "deepseek-ai/DeepSeek-V4-Pro"},
                "architecture": "DeepseekV4ForCausalLM",
                "context_window": 163840,
                "attention": {"kind": "sparse_mla", "heads": 128, "kv_heads": 1, "head_dim": 512},
            },
            {
                "name": "deepseek-v4.1-flash",
                "source": {"provider": "huggingface", "repo": "deepseek-ai/DeepSeek-V4.1-Flash"},
                "architecture": "DeepseekV41ForCausalLM",
                "context_window": 163840,
                "attention": {"kind": "sparse_mla", "heads": 64, "kv_heads": 1, "head_dim": 512},
            },
            {
                # A DSA sparse-MLA indexer: a 576-wide sparse head. The rule is
                # the family's, not the graph's: the report states no cache block.
                "name": "glm-5.2",
                "source": {"provider": "huggingface", "repo": "zai-org/GLM-5.2"},
                "architecture": "GlmMoeDsaForCausalLM",
                "context_window": 131072,
                "attention": {"kind": "sparse_mla", "heads": 64, "kv_heads": 1, "head_dim": 576},
            },
            {
                # A 512-wide sparse head is not the DSA mark: BLIS runs it on the
                # model's own backend and states no block size for it.
                "name": "glm-5.3-flash",
                "source": {"provider": "huggingface", "repo": "zai-org/GLM-5.3-Flash"},
                "architecture": "GlmMoeDsaForCausalLM",
                "attention": {"kind": "sparse_mla", "heads": 64, "kv_heads": 1, "head_dim": 512},
            },
        ],
        "chips": [
            {
                "name": "h100",
                "provenance": "vendor_spec",
                "field_provenance": {"memory_gib": "vendor_spec"},
                "bf16_tflops": 989,
                "fp8_tflops": 1979,
                "nvfp4_tflops": 3958,
                "memory_gib": 80,
                "memory_bandwidth_tbs": 3.35,
                "intra_node_bw_gbps": 900,
                "sm_count": 132,
                "compute_capability": "9.0",
                "host_cpu": "x86_64",
                "tdp_watts": 700,
            },
            {
                "name": "gb200-nvl72",
                "memory_gib": 192,
                "memory_bandwidth_tbs": 8,
                "compute_capability": "10.0",
                "gpus_per_node": 4,
                "gpus_per_rack": 72,
            },
            {
                "name": "rtx6000pro-server",
                "memory_gib": 96,
                "compute_capability": "12.0",
            },
            {
                # A chip whose entry states neither capability nor packaging.
                "name": "mystery",
                "memory_gib": 48,
            },
        ],
        "fabrics": [
            {"name": "roce-200g", "provenance": "vendor_spec", "inter_node_bw_gbps": 25, "rdma": True},
            {"name": "ib-400g", "provenance": "vendor_spec", "inter_node_bw_gbps": 50, "rdma": True},
        ],
    }


def _stub_blis(
    tmp_path: Path,
    *,
    stdout: str = "",
    stderr: str = "",
    exit_code: int = 0,
) -> Path:
    """A stand-in `blis` that prints the given report and exits."""
    script = "#!/bin/sh\n"
    if stdout:
        (tmp_path / "stdout.json").write_text(stdout)
        script += f'cat "{tmp_path / "stdout.json"}"\n'
    if stderr:
        (tmp_path / "stderr.txt").write_text(stderr)
        script += f'cat "{tmp_path / "stderr.txt"}" >&2\n'
    script += f"exit {exit_code}\n"
    binary = tmp_path / "blis"
    binary.write_text(script)
    binary.chmod(0o755)
    return binary


def test_catalog_reports_the_hugging_face_ids_the_build_can_price():
    catalog = parse_catalog(_catalog_document())

    assert catalog.model_ids() == [
        "Qwen/Qwen3-30B-A3B",
        "Qwen/Qwen3-32B",
        "deepseek-ai/DeepSeek-V4-Pro",
        "deepseek-ai/DeepSeek-V4.1-Flash",
        "org/Mla",
        "org/NoWindow",
        "zai-org/GLM-5.2",
        "zai-org/GLM-5.3-Flash",
    ]


def test_catalog_resolves_slug_and_hugging_face_id_to_one_entry():
    catalog = parse_catalog(_catalog_document())

    by_slug = catalog.resolve_model("qwen3-32b")
    by_hf_id = catalog.resolve_model("Qwen/Qwen3-32B")

    assert by_slug.catalog_name == "qwen3-32b"
    assert by_hf_id.catalog_name == "qwen3-32b"
    assert by_slug.hf_repo == "Qwen/Qwen3-32B"
    assert by_slug.context_length == 40960
    assert by_slug.origin == "blis-catalog"


def test_catalog_resolves_a_repo_shared_with_a_draft_graph_to_the_served_model():
    catalog = parse_catalog(_catalog_document())

    # A draft graph may be published under the served model's repo. An ID that
    # names both has to resolve to the entry a request can serve, or a model
    # picker would offer a graph that cannot answer a request.
    resolved = catalog.resolve_model("Qwen/Qwen3-30B-A3B")

    assert resolved.catalog_name == "qwen3-30b-a3b"
    # The draft graph is still addressable by its own catalog name.
    assert catalog.resolve_model("speculator").catalog_name == "speculator"
    # A shared repo is one public identifier, not two.
    assert catalog.model_ids().count("Qwen/Qwen3-30B-A3B") == 1


def test_catalog_reports_the_window_the_graph_states_and_null_when_it_states_none():
    catalog = parse_catalog(_catalog_document())

    assert catalog.resolve_model("org/Mla").context_length == 1048576
    # No window in the graph means no window in the report: the build reads no
    # model config file, so there is nothing to derive one from.
    assert catalog.resolve_model("org/NoWindow").context_length is None


def test_catalog_refuses_models_it_cannot_price():
    catalog = parse_catalog(_catalog_document())

    with pytest.raises(BlisUnsupportedRequest, match="does not support model.*org/NoWindow"):
        catalog.resolve_model("Unknown/Model")


def test_catalog_translates_system_aliases_but_not_pcie_parts():
    catalog = parse_catalog(_catalog_document())

    assert catalog.resolve_hardware("h100_sxm") == "h100"
    assert catalog.resolve_hardware("gb200") == "gb200-nvl72"
    assert catalog.resolve_hardware("rtx_pro_6000_server") == "rtx6000pro-server"
    assert catalog.supports_hardware("h100_sxm") is True
    with pytest.raises(BlisUnsupportedRequest, match="available BLIS hardware keys"):
        catalog.resolve_hardware("h100_pcie")


def test_catalog_returns_the_chip_facts_the_build_states():
    catalog = parse_catalog(_catalog_document())

    h100 = catalog.chip("h100_sxm")
    assert h100 is not None
    assert h100.memory_gib == 80
    assert h100.memory_bandwidth_tbs == 3.35
    assert h100.bf16_tflops == 989
    assert h100.compute_capability == "9.0"
    assert h100.gpus_per_node is None
    assert h100.tdp_watts == 700
    # A chip whose entry states no board power reports none, rather than a
    # zero-watt part or a sibling configuration's figure.
    assert catalog.chips["mystery"].tdp_watts is None
    assert catalog.chip("gb200").gpus_per_node == 4
    assert catalog.chip("h100_pcie") is None


def test_catalog_reports_only_fabrics_it_declares():
    catalog = parse_catalog(_catalog_document())

    assert catalog.fabrics == ("ib-400g", "roce-200g")
    assert catalog.resolve_network("roce-200g") == "roce-200g"
    with pytest.raises(BlisUnsupportedRequest, match="available fabric keys: ib-400g, roce-200g"):
        catalog.resolve_network("unknown-fabric")


def test_catalog_specs_read_experts_and_attention_fields():
    catalog = parse_catalog(_catalog_document())

    dense = catalog.specs_for("Qwen/Qwen3-32B")
    moe = catalog.specs_for("qwen3-30b-a3b")
    mla = catalog.specs_for("org/Mla")

    assert dense["num_experts"] is None
    assert dense["num_experts_per_tok"] is None
    assert dense["context_length"] == 40960
    assert dense["num_attn_heads"] == 40
    assert dense["num_kv_heads"] == 8
    assert dense["architecture"] == "Qwen3ForCausalLM"
    assert moe["num_experts"] == 128
    assert moe["num_experts_per_tok"] == 8
    assert mla["num_kv_heads"] == 1
    assert catalog.specs_for("org/NoWindow")["context_length"] is None


def test_catalog_reports_the_attention_head_width():
    catalog = parse_catalog(_catalog_document())

    assert catalog.models["glm-5.2"].attention_head_dim == 576
    assert catalog.models["glm-5.2"].dsa is True
    # A 576-wide MLA head is not a DSA sparse head.
    assert catalog.models["mla-model"].attention_head_dim == 576
    assert catalog.models["mla-model"].dsa is False
    # Nor is a sparse head that is only 512 wide.
    assert catalog.models["glm-5.3-flash"].dsa is False


def test_catalog_applies_the_sparse_kernel_block_for_the_hardware():
    """The kernel rule decides the block, from architecture and capability."""
    catalog = parse_catalog(_catalog_document())
    pro = catalog.resolve_model("deepseek-ai/DeepSeek-V4-Pro")
    v41 = catalog.resolve_model("deepseek-ai/DeepSeek-V4.1-Flash")
    dsa = catalog.resolve_model("zai-org/GLM-5.2")
    dense = catalog.resolve_model("Qwen/Qwen3-32B")
    sparse_without_rule = catalog.resolve_model("zai-org/GLM-5.3-Flash")

    assert catalog.block_size_for(pro, "h100") == 256
    assert catalog.block_size_for(pro, "gb200-nvl72") == 256
    assert catalog.block_size_for(v41, "h100") == 64
    assert catalog.block_size_for(v41, "gb200-nvl72") == 128
    assert catalog.block_size_for(dsa, "h100") == 64
    assert catalog.block_size_for(dense, "h100") is None
    assert catalog.block_size_for(sparse_without_rule, "h100") is None


def test_catalog_uses_the_safe_v41_multiple_when_a_part_states_no_capability():
    catalog = parse_catalog(_catalog_document())
    v41 = catalog.resolve_model("deepseek-ai/DeepSeek-V4.1-Flash")

    # 128 is a multiple of both the SM90 (64) and SM100 (128) kernel blocks, so
    # an unstated or unparsable capability cannot produce a refused size.
    assert catalog.block_size_for(v41, "mystery") == 128


def test_read_catalog_asks_the_build_for_the_catalog_it_embeds(tmp_path: Path):
    binary = _stub_blis(tmp_path, stdout=json.dumps(_catalog_document()))

    catalog = read_catalog(str(binary))

    assert "Qwen/Qwen3-32B" in catalog.model_ids()
    assert catalog.resolve_hardware("h100_sxm") == "h100"


def test_read_catalog_reports_a_binary_that_cannot_answer(tmp_path: Path):
    binary = _stub_blis(tmp_path, stderr="catalog: not embedded", exit_code=2)

    with pytest.raises(BlisCatalogError, match="did not report its catalog.*not embedded"):
        read_catalog(str(binary))


def test_read_catalog_rejects_output_that_is_not_json(tmp_path: Path):
    binary = _stub_blis(tmp_path, stdout="not json")

    with pytest.raises(BlisCatalogError, match="was not JSON"):
        read_catalog(str(binary))


def test_read_catalog_reports_an_unrunnable_binary(tmp_path: Path):
    with pytest.raises(BlisCatalogError, match="could not ask BLIS for its catalog"):
        read_catalog(str(tmp_path / "missing"))


def test_catalog_report_without_models_is_an_explicit_error():
    with pytest.raises(BlisCatalogError, match="no models"):
        parse_catalog({"models": [], "chips": [{"name": "h100"}], "fabrics": []})
    with pytest.raises(BlisCatalogError, match="must be a JSON object"):
        parse_catalog([])


def _scenario_request(**overrides) -> ScenarioRequest:
    values = {
        "engine_kind": "vllm",
        "model": ModelResolution(
            catalog_name="qwen3-32b",
            hf_repo="Qwen/Qwen3-32B",
            origin="blis-catalog",
        ),
        "hardware": "h100",
        "system": "h100_sxm",
        "gpus_per_node": 8,
        "tp": 2,
        "pp": 1,
        "dp": 1,
        "moe_tp_size": None,
        "moe_ep_size": None,
        "enable_expert_parallel": False,
        "isl": 2048,
        "osl": 128,
        "concurrency": 8,
        "max_num_seqs": 8,
        "max_model_len": None,
        "max_num_batched_tokens": None,
        "gpu_memory_utilization": 0.9,
        "weight_quantization": "NVFP4",
        "cache_dtype": "FP8",
        "prefix_caching": True,
    }
    values.update(overrides)
    return ScenarioRequest(**values)


def test_generated_documents_use_catalog_id_and_requested_deployment():
    scenario, deployment = build_documents(_scenario_request())
    pool = deployment["pools"][0]

    assert scenario["kind"] == "Scenario"
    assert scenario["model"] == "qwen3-32b"
    assert scenario["engine"] == {"kind": "vllm"}
    assert "engine_version" not in scenario
    assert scenario["coefficients"] == [
        "cost-model-primitives",
        "cost-model-collectives",
        "cost-model-host-overheads",
        "cost-model-attention",
        "cost-model-recurrent",
        "cost-model-memory",
        "cost-model-fabric",
        "cost-model-offload-tiers",
    ]
    assert scenario["cluster"] == {"hardware": "h100", "nodes": 1, "gpus_per_node": 8}
    assert pool["parallel"] == {
        "tp": 2, "pp": 1, "dp": 1, "enable_expert_parallel": False,
    }
    assert pool["engine"]["quantization"] == "nvfp4"
    assert pool["engine"]["kv_cache_dtype"] == "fp8"
    assert pool["engine"]["compilation_config"] == {"cudagraph_mode": "PIECEWISE"}
    assert "cudagraph_mode" not in pool["engine"]
    assert pool["engine"]["enable_prefix_caching"] is True
    assert pool["engine"]["max_model_len"] == 2176


def test_generated_documents_omit_settings_the_request_did_not_state():
    _scenario, deployment = build_documents(_scenario_request(
        gpu_memory_utilization=None,
        prefix_caching=None,
    ))
    engine = deployment["pools"][0]["engine"]

    # The engine's own defaults apply; the document must not pin a fraction or a
    # caching policy the caller never chose.
    assert "gpu_memory_utilization" not in engine
    assert "enable_prefix_caching" not in engine


def test_generated_documents_state_the_catalog_context_window():
    _scenario, deployment = build_documents(_scenario_request(
        model=ModelResolution(
            catalog_name="gpt-oss-120b",
            hf_repo="openai/gpt-oss-120b",
            context_length=131072,
            origin="blis-catalog",
        ),
    ))

    assert deployment["pools"][0]["engine"]["max_model_len"] == 131072


def test_colocated_scenario_uses_the_model_kernel_block_multiple():
    _scenario, deployment = build_documents(_scenario_request(
        model=ModelResolution(
            catalog_name="deepseek-v4-pro",
            hf_repo="deepseek-ai/DeepSeek-V4-Pro",
            block_size=256,
            origin="blis-catalog",
        ),
    ))

    assert deployment["pools"][0]["engine"]["block_size"] == 256


def test_colocated_scenario_keeps_the_default_block_without_a_kernel_rule():
    _scenario, deployment = build_documents(_scenario_request())

    assert deployment["pools"][0]["engine"]["block_size"] == 16


def test_generated_scenario_is_two_yaml_documents(tmp_path: Path):
    filename = write_scenario(tmp_path, _scenario_request(), router_runtime(tmp_path))
    docs = list(yaml.safe_load_all((tmp_path / filename).read_text()))

    assert filename.endswith(".yaml")
    assert [doc["kind"] for doc in docs] == ["Scenario", "Deployment"]


def test_different_engine_settings_get_distinct_scenario_files(tmp_path: Path):
    runtime = router_runtime(tmp_path)
    first = write_scenario(
        tmp_path, _scenario_request(cache_dtype="FP8", gpu_memory_utilization=0.9), runtime
    )
    second = write_scenario(
        tmp_path, _scenario_request(cache_dtype="FP16", gpu_memory_utilization=0.92), runtime
    )

    assert first != second
    assert len(list(tmp_path.glob("*.yaml"))) == 2


def test_sglang_documents_use_that_engines_own_setting_names():
    _scenario, deployment = build_documents(_scenario_request(
        engine_kind="sglang",
        weight_quantization="NVFP4",
        cache_dtype="FP8",
        prefix_caching=True,
    ))
    engine = deployment["pools"][0]["engine"]

    assert engine["max_running_requests"] == 8
    assert engine["context_length"] == 2176
    assert engine["mem_fraction_static"] == 0.9
    assert engine["quantization"] == "modelopt_fp4"
    assert engine["kv_cache_dtype"] == "fp8_e4m3"
    # This engine states the opposite setting: whether the radix cache is off.
    assert engine["disable_radix_cache"] is False
    # A colocated pool transfers nothing, so it names no transfer backend.
    assert "disaggregation_transfer_backend" not in engine
    # Nothing from the other engine's vocabulary leaks into the block.
    for name in (
        "block_size",
        "max_num_seqs",
        "max_model_len",
        "gpu_memory_utilization",
        "enable_prefix_caching",
        "compilation_config",
    ):
        assert name not in engine


def test_sglang_refuses_a_quantization_it_cannot_name():
    with pytest.raises(BlisUnsupportedRequest, match="cannot represent weight quantization"):
        build_documents(_scenario_request(engine_kind="sglang", weight_quantization="int4"))
    with pytest.raises(BlisUnsupportedRequest, match="cannot represent KV-cache dtype"):
        build_documents(_scenario_request(engine_kind="sglang", cache_dtype="nvfp4"))
    # A value this engine does name is passed through unchanged.
    _scenario, deployment = build_documents(_scenario_request(
        engine_kind="sglang", cache_dtype="fp8_e5m2",
    ))
    assert deployment["pools"][0]["engine"]["kv_cache_dtype"] == "fp8_e5m2"


def test_sglang_disagg_pools_use_that_engines_own_setting_names():
    _scenario, deployment = build_documents(_scenario_request(
        engine_kind="sglang",
        fabric="ib-400g",
        prefill_pool=_pool_request("prefill", nodes=1),
        decode_pool=_pool_request("decode", nodes=1),
    ))

    for pool in deployment["pools"]:
        engine = pool["engine"]
        assert "max_running_requests" in engine
        assert "context_length" in engine
        # The engine defaults to a transfer backend the build does not model,
        # so a disaggregated pool states the one it does.
        assert engine["disaggregation_transfer_backend"] == "nixl"
        assert "max_num_seqs" not in engine
        assert "max_model_len" not in engine


def test_scenario_refuses_an_engine_kind_it_does_not_generate():
    with pytest.raises(BlisUnsupportedRequest, match="does not model engine kind"):
        build_documents(_scenario_request(engine_kind="trtllm"))


def _resolved_for(engine: BlisEngine | None):
    return blis_service._ResolvedRequest(
        catalog=BlisCatalog(models={}, chips={}, fabrics=()),
        runtime=BlisRuntime("/opt/blis"),
        model=ModelResolution(catalog_name="qwen3-32b", hf_repo="Qwen/Qwen3-32B"),
        hardware="h100",
        gpus_per_node=8,
        engine_kind=engine.kind if engine is not None else "vllm",
        engine=engine,
    )


def _kernel_result(engine_version: str) -> dict:
    return {
        "reports": {
            "kernel": {
                "colocated": {
                    "assumptions": [{
                        "Name": "engine_version",
                        "Scope": f"{engine_version}: the kernel prices its own tuning",
                    }],
                },
            },
        },
    }


def test_reported_engine_version_is_the_selected_kinds_own_release():
    # The run's kernel assumptions name the latency kernel's shared behaviour,
    # which is not this kind's release; the build's per-kind report is.
    resolved = _resolved_for(BlisEngine(
        kind="sglang",
        modeled_version="1.0.0+c4af57ff93f3",
        modeled_commit=None,
        build_version="1.0.0+c4af57ff93f3",
        roles=("colocated",),
    ))

    version = blis_service._reported_engine_version(_kernel_result("0.31.0"), resolved)

    assert version == "1.0.0+c4af57ff93f3"


def test_reported_engine_version_falls_back_to_the_runs_disclosure():
    # A build that cannot report its engines leaves the run's disclosure as the
    # only statement of the release it priced.
    version = blis_service._reported_engine_version(_kernel_result("0.31.0"), _resolved_for(None))

    assert version == "0.31.0"


def test_reported_engine_version_is_null_when_nothing_reports_one():
    assert blis_service._reported_engine_version({}, _resolved_for(None)) is None


def test_serving_config_reports_the_settings_blis_resolved():
    result = {
        "input": {
            "deployment": {
                "pools": [{
                    "parallel": {"tp": 4},
                    "engine": {
                        "max_model_len": "auto",
                        "max_num_seqs": 8,
                        "max_num_batched_tokens": 8192,
                        "gpu_memory_utilization": 0.92,
                        "enable_prefix_caching": True,
                        "quantization": "nvfp4",
                    },
                }],
            },
        },
    }

    config = blis_service._serving_config(result, "0.31.0", "vllm")

    assert config["tensor_parallel_size"] == 4
    assert config["max_model_len"] is None
    assert config["max_model_len_policy"] == "auto"
    assert config["enable_prefix_caching"] is True
    assert config["enable_chunked_prefill"] is None
    assert config["backend_version"] == "0.31.0"


def test_serving_config_reports_an_explicit_context_window():
    result = {
        "input": {"deployment": {"pools": [{
            "parallel": {"tp": 2},
            "engine": {"max_model_len": 2176},
        }]}},
    }

    config = blis_service._serving_config(result, None, "vllm")

    assert config["max_model_len"] == 2176
    assert config["max_model_len_policy"] is None
    assert config["backend_version"] is None


def test_serving_config_leaves_settings_the_run_did_not_state_null():
    result = {
        "input": {"deployment": {"pools": [{
            "parallel": {"tp": 2},
            "engine": {"max_model_len": 2176, "max_num_seqs": 8},
        }]}},
    }

    config = blis_service._serving_config(result, "0.31.0", "vllm")

    # The build applied its own defaults, but it did not report them, so a
    # client must show the setting as unstated rather than invent a number.
    assert config["gpu_memory_utilization"] is None
    assert config["enable_prefix_caching"] is None


def test_serving_config_is_absent_when_the_result_has_no_deployment():
    assert blis_service._serving_config({"metrics": {}}, None, "vllm") is None


def test_half_cache_dtype_leaves_the_blis_model_default_unmodified():
    _scenario, deployment = build_documents(_scenario_request(cache_dtype="half"))

    assert "kv_cache_dtype" not in deployment["pools"][0]["engine"]


@pytest.mark.parametrize(
    ("requested", "emitted"),
    [
        ("bf16", "bfloat16"),
        ("fp16", "float16"),
        ("BF16", "bfloat16"),
        ("fp8", "fp8"),
        ("fp8_e4m3", "fp8_e4m3"),
        ("nvfp4", "nvfp4"),
    ],
)
def test_cache_dtype_is_emitted_under_the_name_the_engine_accepts(requested, emitted):
    """The API's aliases are resolved here; the engine names the format its own way.

    `bfloat16`/`float16` are the values the rules pack accepts for
    `engine.kv_cache_dtype`, so `bf16`/`fp16` must not reach the deployment document.
    `nvfp4` is a cache format the pack accepts, so the adapter forwards it instead
    of refusing a value the engine supports.
    """
    _scenario, deployment = build_documents(_scenario_request(cache_dtype=requested))

    assert deployment["pools"][0]["engine"]["kv_cache_dtype"] == emitted


def test_vllm_cache_dtype_is_emitted_as_kv_cache_dtype():
    """The vLLM engine block takes `kv_cache_dtype`; `cache_dtype` is refused.

    A document that wrote the older name failed at run start-up, so a KV
    precision the caller stated cost the whole prediction.
    """
    _scenario, deployment = build_documents(_scenario_request(cache_dtype="FP8"))

    engine = deployment["pools"][0]["engine"]
    assert engine["kv_cache_dtype"] == "fp8"
    assert "cache_dtype" not in engine


def test_engine_payload_reads_a_stated_kv_dtype_from_the_vllm_pool():
    _scenario, deployment = build_documents(_scenario_request(cache_dtype="FP8"))
    pool = deployment["pools"][0]

    engine = blis_service._engine_role_payload(pool, engine_kind="vllm", replicas=1)

    assert engine["kv_cache_dtype"] == {"value": "fp8", "source": "evaluated"}


def test_scenario_rejects_cross_node_and_unrepresentable_parallelism():
    with pytest.raises(BlisUnsupportedRequest, match="single-node"):
        build_documents(_scenario_request(tp=16))
    with pytest.raises(BlisUnsupportedRequest, match="derives expert parallel width"):
        build_documents(_scenario_request(enable_expert_parallel=True, moe_ep_size=4))
    with pytest.raises(BlisUnsupportedRequest, match="derives expert tensor parallelism"):
        build_documents(_scenario_request(tp=2, moe_tp_size=1))
    with pytest.raises(BlisUnsupportedRequest, match="derives expert parallel width"):
        build_documents(_scenario_request(
            tp=2,
            enable_expert_parallel=True,
            moe_ep_size=1,
        ))
    with pytest.raises(BlisUnsupportedRequest, match="cannot represent weight quantization"):
        build_documents(_scenario_request(weight_quantization="unsupported"))
    with pytest.raises(BlisUnsupportedRequest, match="cannot separate MoE and dense"):
        build_documents(_scenario_request(weight_quantization="bf16", moe_quantization="fp8"))
    with pytest.raises(BlisUnsupportedRequest, match="cannot separate MoE and dense"):
        build_documents(_scenario_request(weight_quantization=None, moe_quantization="fp8"))
    with pytest.raises(BlisUnsupportedRequest, match="cannot separate MoE and dense"):
        build_documents(_scenario_request(weight_quantization="half", moe_quantization="fp8"))


def _pool_request(role: str, *, nodes: int, tp: int = 4) -> ScenarioPoolRequest:
    return ScenarioPoolRequest(
        role=role,
        nodes=nodes,
        tp=tp,
        pp=1,
        dp=1,
        moe_tp_size=None,
        moe_ep_size=None,
        enable_expert_parallel=False,
        max_model_len=2176,
        max_num_seqs=8,
        max_num_batched_tokens=8192,
        gpu_memory_utilization=0.9,
        weight_quantization=None,
        moe_quantization=None,
        cache_dtype="FP8",
        prefix_caching=True,
    )


def test_unservable_guidance_names_the_pool_limits_for_a_disaggregated_scenario():
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=replace(_pool_request("prefill", nodes=1), max_model_len=2048),
        decode_pool=replace(_pool_request("decode", nodes=1), max_model_len=2048),
    )

    _scenario, deployment = build_documents(request)
    detail = blis_service._unservable_detail(request, prefix=0)

    assert [pool["engine"]["max_model_len"] for pool in deployment["pools"]] == [2048, 2048]
    # Raising max_seq_len would leave both pool overrides at their shortfall.
    assert "Raise prefill_max_seq_len and decode_max_seq_len to at least 2176" in detail


def test_unservable_guidance_names_every_short_pool_limit():
    # Both pools are short of the 2176 tokens the workload needs, even though
    # only prefill is the smallest. Raising it alone would still fail on decode.
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=replace(_pool_request("prefill", nodes=1), max_model_len=2048),
        decode_pool=replace(_pool_request("decode", nodes=1), max_model_len=2100),
    )

    _scenario, deployment = build_documents(request)
    detail = blis_service._unservable_detail(request, prefix=0)

    assert [pool["engine"]["max_model_len"] for pool in deployment["pools"]] == [2048, 2100]
    assert "Raise prefill_max_seq_len and decode_max_seq_len to at least 2176" in detail


def test_unservable_guidance_names_only_the_limiting_pool():
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=replace(_pool_request("prefill", nodes=1), max_model_len=2048),
        decode_pool=replace(_pool_request("decode", nodes=1), max_model_len=4096),
    )

    _scenario, deployment = build_documents(request)
    detail = blis_service._unservable_detail(request, prefix=0)

    assert [pool["engine"]["max_model_len"] for pool in deployment["pools"]] == [2048, 4096]
    assert "Raise prefill_max_seq_len to at least 2176" in detail
    assert "decode_max_seq_len" not in detail


def test_disagg_documents_define_two_pools_and_name_the_pd_router_config(tmp_path: Path):
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=_pool_request("prefill", nodes=2),
        decode_pool=_pool_request("decode", nodes=1),
    )

    filename = write_scenario(tmp_path, request, router_runtime(tmp_path))
    docs = list(yaml.safe_load_all((tmp_path / filename).read_text()))
    scenario, deployment = docs

    assert scenario["cluster"] == {
        "hardware": "h100",
        "fabric": "ib-400g",
        "nodes": 3,
        "gpus_per_node": 8,
    }
    assert [pool["role"] for pool in deployment["pools"]] == ["prefill", "decode"]
    assert [pool["engine"]["block_size"] for pool in deployment["pools"]] == [64, 64]
    assert [pool["engine"]["kv_cache_dtype"] for pool in deployment["pools"]] == ["fp8", "fp8"]
    assert deployment["pd_transfer"] == {"connector": "NixlConnector"}
    assert deployment["router"]["endpoint_picker_config"] == (
        "router/guides/pd-disaggregation.yaml"
    )
    # The build's bytes, not a document this service authored or re-serialized.
    assert (tmp_path / "router/guides/pd-disaggregation.yaml").read_text() == (
        ROUTER_FILES["guides/pd-disaggregation.yaml"]
    )


def test_aggregated_documents_name_the_colocated_router_config(tmp_path: Path):
    filename = write_scenario(tmp_path, _scenario_request(), router_runtime(tmp_path))
    _scenario, deployment = yaml.safe_load_all((tmp_path / filename).read_text())

    assert deployment["router"]["endpoint_picker_config"] == (
        "router/guides/optimized-baseline.yaml"
    )
    assert (tmp_path / "router/guides/optimized-baseline.yaml").read_text() == (
        ROUTER_FILES["guides/optimized-baseline.yaml"]
    )


def _resolved_engine(tmp_path: Path, catalog: BlisCatalog, request: ScenarioRequest):
    return blis_service._ResolvedRequest(
        catalog=catalog,
        runtime=router_runtime(tmp_path),
        model=request.model,
        hardware=request.hardware,
        gpus_per_node=request.gpus_per_node,
        engine_kind=request.engine_kind,
        engine=None,
    )


def test_engine_section_reports_the_router_the_run_evaluated(tmp_path: Path, catalog):
    request = _scenario_request()

    engine = blis_service._engine_section_payload(
        replace(_demand_recommend_input(), include_engine=True),
        _resolved_engine(tmp_path, catalog, request),
        request,
        "0.31.0",
    )

    assert engine["router"] == {
        "policy": "llm-d-optimized-baseline",
        "path": "guides/optimized-baseline.yaml",
        "sha256": hashlib.sha256(
            ROUTER_FILES["guides/optimized-baseline.yaml"].encode("utf-8")
        ).hexdigest(),
        "version": "v1.0.0-blis.6",
    }


def test_engine_section_reports_the_pd_router_for_a_disaggregated_run(tmp_path: Path, catalog):
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=_pool_request("prefill", nodes=2),
        decode_pool=_pool_request("decode", nodes=1),
    )

    engine = blis_service._engine_section_payload(
        replace(_demand_recommend_input(), include_engine=True),
        _resolved_engine(tmp_path, catalog, request),
        request,
        "0.31.0",
    )

    assert engine["router"]["policy"] == "llm-d-pd-disaggregation"
    assert engine["router"]["path"] == "guides/pd-disaggregation.yaml"
    assert engine["router"]["sha256"] == hashlib.sha256(
        ROUTER_FILES["guides/pd-disaggregation.yaml"].encode("utf-8")
    ).hexdigest()
    # The payload is what `/recommend` serializes, so it has to validate as the
    # contract the deployment renderer reads.
    assert EngineSection.model_validate(engine).router is not None


def test_router_config_refuses_a_policy_the_build_does_not_ship(tmp_path: Path):
    runtime = router_runtime(tmp_path, router_report(policies=ROUTER_POLICIES[:1]))

    with pytest.raises(BlisUnsupportedRequest, match="no 'llm-d-pd-disaggregation' policy"):
        blis_router.router_config(runtime, "disagg")


def test_router_config_refuses_a_policy_that_does_not_name_the_layout(tmp_path: Path):
    # The selected policy exists but applies to the other layout only.
    policies = [
        {
            "name": "llm-d-pd-disaggregation",
            "files": {"colocated": "guides/pd-disaggregation.yaml", "pd": None},
        }
    ]
    runtime = router_runtime(tmp_path, router_report(policies=policies))

    with pytest.raises(BlisUnsupportedRequest, match="does not apply to 'pd'"):
        blis_router.router_config(runtime, "disagg")


def test_router_config_refuses_a_file_the_index_names_but_the_build_lacks(tmp_path: Path):
    runtime = router_runtime(
        tmp_path, router_report(files={"guides/optimized-baseline.yaml": "plugins: []\n"})
    )

    with pytest.raises(BlisExecutionError, match="names 'guides/pd-disaggregation.yaml'"):
        blis_router.router_config(runtime, "disagg")


def test_router_config_refuses_content_that_does_not_match_its_digest(tmp_path: Path):
    runtime = router_runtime(
        tmp_path,
        router_report(digests={"guides/pd-disaggregation.yaml": "0" * 64}),
    )

    with pytest.raises(BlisExecutionError, match="does not match the digest"):
        blis_router.router_config(runtime, "disagg")


def test_router_config_refuses_a_layout_it_has_no_policy_for(tmp_path: Path):
    runtime = router_runtime(tmp_path)

    with pytest.raises(BlisUnsupportedRequest, match="no reference router configuration"):
        blis_router.router_config(runtime, "serving")


def test_disagg_pools_use_the_model_kernel_block_multiple():
    request = _scenario_request(
        fabric="ib-400g",
        model=ModelResolution(
            catalog_name="deepseek-v4-pro",
            hf_repo="deepseek-ai/DeepSeek-V4-Pro",
            block_size=256,
            origin="blis-catalog",
        ),
        prefill_pool=_pool_request("prefill", nodes=2),
        decode_pool=_pool_request("decode", nodes=1),
    )

    _scenario, deployment = build_documents(request)

    assert [pool["engine"]["block_size"] for pool in deployment["pools"]] == [256, 256]


def test_disagg_pools_share_one_block_size_across_roles():
    request = _scenario_request(
        fabric="ib-400g",
        model=ModelResolution(
            catalog_name="deepseek-v4-pro",
            hf_repo="deepseek-ai/DeepSeek-V4-Pro",
            block_size=256,
            origin="blis-catalog",
        ),
        prefill_pool=replace(_pool_request("prefill", nodes=2), block_size=512),
        decode_pool=_pool_request("decode", nodes=1),
    )

    _scenario, deployment = build_documents(request)

    assert [pool["engine"]["block_size"] for pool in deployment["pools"]] == [512, 512]


def test_disagg_pools_reconcile_configured_block_sizes_without_a_model_constraint():
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=replace(_pool_request("prefill", nodes=2), block_size=512),
        decode_pool=replace(_pool_request("decode", nodes=1), block_size=256),
    )

    _scenario, deployment = build_documents(request)

    assert [pool["engine"]["block_size"] for pool in deployment["pools"]] == [512, 512]


def test_disagg_documents_reject_missing_fabric():
    request = _scenario_request(
        prefill_pool=_pool_request("prefill", nodes=1),
        decode_pool=_pool_request("decode", nodes=1),
    )
    with pytest.raises(BlisUnsupportedRequest, match="require an explicit inter-node fabric"):
        build_documents(request)


#: The document `blis version --json` prints for the pinned release image: the
#: release image is built without VCS stamping, so the build identity is
#: `unknown`, and there is one record per engine kind it runs.
VERSION_DOCUMENT = {
    "inference_sim": "unknown",
    "substrate": "unknown",
    "engines": [
        {
            "kind": "sglang",
            "version": "1.0.0+c4af57ff93f3",
            "commit": "c4af57ff93f301846fa1da4c31f8523c08c7510d",
            "kernel_behaviour_version": "1.0.0+c4af57ff93f3",
            "kernel_behaviour_commit": "c4af57ff93f301846fa1da4c31f8523c08c7510d",
            "roles": ["colocated", "prefill", "decode"],
        },
        {
            "kind": "vllm",
            "version": "0.35.0+3b3ffc977c2a",
            "commit": "3b3ffc977c2acdaebfd3b02ac61ad88584266408",
            "kernel_behaviour_version": "0.35.0+3b3ffc977c2a",
            "kernel_behaviour_commit": "3b3ffc977c2acdaebfd3b02ac61ad88584266408",
            "roles": ["colocated", "prefill", "decode"],
        },
    ],
    "llm_d": {"version": "1.0.0", "commit": "b9393d1a9f1d5a72ecd86f8d2b643ab54c2a9b92", "router_fork": "v1.0.0-blis.6"},
}


def test_read_engines_asks_version_for_its_json_document(monkeypatch):
    captured: dict = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        captured["kwargs"] = kwargs
        return _completed(stdout=json.dumps(VERSION_DOCUMENT))

    monkeypatch.setattr(blis_engines.subprocess, "run", fake_run)

    engines = blis_engines.read_engines("/opt/blis")

    # `version` owns the build's identity and the engines it models, so an
    # adapter reads them from that one document instead of a second command.
    assert captured["command"] == ["/opt/blis", "version", "--json"]
    assert [engine.kind for engine in engines] == ["sglang", "vllm"]
    # The release models SGLang prefill and decode pools beside its colocated
    # one, so the service can offer a disaggregated topology for it.
    assert engines[0].roles == ("colocated", "prefill", "decode")
    vllm = engines[1]
    # The kernel-behaviour release is what a benchmark is comparable with; the
    # engine's own version is provenance beside it, not a substitute for it.
    assert (vllm.modeled_version, vllm.modeled_commit) == (
        "0.35.0+3b3ffc977c2a",
        "3b3ffc977c2acdaebfd3b02ac61ad88584266408",
    )
    assert vllm.build_version == "0.35.0+3b3ffc977c2a"
    assert vllm.roles == ("colocated", "prefill", "decode")


def test_read_engines_reports_nothing_for_a_build_without_the_json_flag(monkeypatch):
    # A build that predates `--json` refuses the flag and prints the text form,
    # which is not a document: report no engines rather than parse prose.
    monkeypatch.setattr(
        blis_engines.subprocess,
        "run",
        lambda *_args, **_kwargs: _completed(
            stdout="inference-sim 0.19.0\nsubstrate abc\n",
            returncode=1,
            stderr="unknown flag: --json",
        ),
    )

    assert blis_engines.read_engines("/opt/blis") == ()


def test_a_failed_probe_is_not_remembered_as_no_engines(monkeypatch):
    """One failed probe must not claim, for the process lifetime, that the build models nothing."""
    blis_engines.clear_engine_cache()
    probes: list[str] = []

    def probe(binary, **_kwargs):
        probes.append(binary)
        if len(probes) == 1:
            return ()
        return (BlisEngine("vllm", "0.31.0", None, None, ()),)

    monkeypatch.setattr(blis_engines, "read_engines", probe)
    monkeypatch.setattr(blis_engines, "PROBE_RETRY_SECONDS", 0.0)

    assert blis_engines.cached_engines("/opt/blis-retry") == ()
    assert [engine.modeled_version for engine in blis_engines.cached_engines("/opt/blis-retry")] == ["0.31.0"]
    assert probes == ["/opt/blis-retry", "/opt/blis-retry"]
    blis_engines.clear_engine_cache()


def test_a_successful_probe_is_read_once(monkeypatch):
    blis_engines.clear_engine_cache()
    probes: list[str] = []

    def probe(binary, **_kwargs):
        probes.append(binary)
        return (BlisEngine("vllm", "0.31.0", None, None, ()),)

    monkeypatch.setattr(blis_engines, "read_engines", probe)

    blis_engines.cached_engines("/opt/blis-once")
    blis_engines.cached_engines("/opt/blis-once")

    assert probes == ["/opt/blis-once"]
    blis_engines.clear_engine_cache()


def test_a_failed_probe_is_not_repeated_inside_the_retry_window(monkeypatch):
    """The retry window also bounds how often an unreadable build is spawned."""
    blis_engines.clear_engine_cache()
    probes: list[str] = []
    monkeypatch.setattr(blis_engines, "read_engines", lambda binary, **_k: probes.append(binary) or ())

    blis_engines.cached_engines("/opt/blis-window")
    blis_engines.cached_engines("/opt/blis-window")

    assert probes == ["/opt/blis-window"]
    blis_engines.clear_engine_cache()


def _completed(*, stdout: str, returncode: int = 0, stderr: str = ""):
    return blis_engines.subprocess.CompletedProcess(
        args=(), returncode=returncode, stdout=stdout, stderr=stderr
    )


def _resolving(monkeypatch, catalog, binary: str, engines: tuple[BlisEngine, ...]) -> None:
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: BlisRuntime(binary))
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(blis_service, "cached_engines", lambda _binary: engines)


def test_request_for_an_engine_kind_the_build_does_not_report_is_refused(monkeypatch, catalog):
    _resolving(
        monkeypatch,
        catalog,
        "/opt/blis-only-vllm",
        (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version="0.34.0+0fda86a35419",
                roles=("colocated", "prefill", "decode"),
            ),
        ),
    )

    with pytest.raises(BlisUnsupportedRequest, match="no engine kind 'sglang'"):
        blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "sglang", None)


def test_aggregated_request_is_refused_for_an_engine_without_that_role(monkeypatch, catalog):
    _resolving(
        monkeypatch,
        catalog,
        "/opt/blis-prefill-only",
        (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version=None,
                roles=("prefill", "decode"),
            ),
        ),
    )
    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", None)

    assert resolved.supports_roles(("prefill", "decode")) is True
    assert resolved.supports_roles(("colocated",)) is False
    with pytest.raises(BlisUnsupportedRequest, match="models vllm for prefill, decode serving"):
        blis_service._require_roles(resolved, ("colocated",), topology="aggregated")


def test_disaggregated_request_is_refused_for_an_engine_without_pd_roles(monkeypatch, catalog):
    _resolving(
        monkeypatch,
        catalog,
        "/opt/blis-colocated-only",
        (
            BlisEngine(
                kind="sglang",
                modeled_version="1.0.0+c4af57ff93f3",
                modeled_commit=None,
                build_version=None,
                roles=("colocated",),
            ),
        ),
    )
    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "sglang", None)

    assert resolved.supports_roles(("colocated",)) is True
    with pytest.raises(BlisUnsupportedRequest, match="a disaggregated request needs prefill, decode"):
        blis_service._require_roles(resolved, ("prefill", "decode"), topology="disaggregated")


def test_a_build_that_reports_no_roles_is_not_refused(monkeypatch, catalog):
    _resolving(
        monkeypatch,
        catalog,
        "/opt/blis-no-roles",
        (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version=None,
                roles=(),
            ),
        ),
    )
    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", None)

    assert resolved.supports_roles(("colocated",)) is True
    assert resolved.supports_roles(("prefill", "decode")) is True


def test_resolved_request_stamps_the_hardware_aware_block_size(monkeypatch):
    catalog = parse_catalog(_catalog_document())
    _resolving(monkeypatch, catalog, "/opt/blis-block", ())

    hopper = blis_service._resolve_request(
        "deepseek-ai/DeepSeek-V4.1-Flash", "h100_sxm", "vllm", None
    )
    blackwell = blis_service._resolve_request(
        "deepseek-ai/DeepSeek-V4.1-Flash", "gb200", "vllm", None
    )

    assert (hopper.hardware, hopper.model.block_size) == ("h100", 64)
    assert (blackwell.hardware, blackwell.model.block_size) == ("gb200-nvl72", 128)


def test_request_for_an_unmodeled_release_is_refused_with_the_modeled_one(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis-unmodeled")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(
        blis_service,
        "cached_engines",
        lambda _binary: (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version="0.34.0+0fda86a35419",
                roles=("colocated", "prefill", "decode"),
            ),
        ),
    )

    with pytest.raises(BlisUnsupportedRequest, match="models vllm 0.31.0"):
        blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", "0.30.0")


def test_request_naming_the_modeled_release_resolves(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis-modeled")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(
        blis_service,
        "cached_engines",
        lambda _binary: (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version=None,
                roles=(),
            ),
        ),
    )

    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", "0.31.0")

    assert resolved.hardware == "h100"


def test_request_for_a_release_is_refused_when_the_build_cannot_report_it(monkeypatch, catalog):
    """An unreadable build must not answer a pinned release with a different one.

    The probe cannot tell a failed read from a build that never reported, so an
    empty report means "unknown", not "models nothing": answering would
    substitute whatever release the build pins for the one the caller asked for.
    """
    runtime = BlisRuntime("/opt/blis-silent")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(blis_service, "cached_engines", lambda _binary: ())

    with pytest.raises(BlisUnsupportedRequest, match="did not report which vllm release"):
        blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", "0.30.0")


def test_request_without_a_version_runs_on_a_build_that_cannot_report_it(monkeypatch, catalog):
    """Leaving the version blank asks for no release, so nothing is substituted."""
    runtime = BlisRuntime("/opt/blis-silent-blank")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(blis_service, "cached_engines", lambda _binary: ())

    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", None)

    assert resolved.model.catalog_name == "qwen3-32b"


def test_current_alias_means_the_release_the_build_models(monkeypatch, catalog):
    """`current` is the documented spelling of "the default", not a pin."""
    runtime = BlisRuntime("/opt/blis-current")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(
        blis_service,
        "cached_engines",
        lambda _binary: (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version=None,
                roles=(),
            ),
        ),
    )

    resolved = blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", "current")

    assert resolved.hardware == "h100"


@pytest.mark.parametrize("alias", ["previous", "next"])
def test_aisim_slot_aliases_are_refused_by_name(monkeypatch, catalog, alias):
    """`previous`/`next` name SDK data slots a BLIS build has no equivalent for.

    The refusal does not depend on the probe: the value is meaningless whether or
    not the build can report its release.
    """
    runtime = BlisRuntime("/opt/blis-aliases")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    monkeypatch.setattr(blis_service, "cached_engines", lambda _binary: ())

    with pytest.raises(BlisUnsupportedRequest, match="name AISim data slots"):
        blis_service._resolve_request("Qwen/Qwen3-32B", "h100_sxm", "vllm", alias)


def test_scenario_states_an_explicit_context_window():
    _scenario, deployment = build_documents(_scenario_request())

    assert deployment["pools"][0]["engine"]["max_model_len"] == 2048 + 128


def test_scenario_can_model_a_disaggregated_topology():
    request = _scenario_request(
        fabric="ib-400g",
        prefill_pool=_pool_request("prefill", nodes=1),
        decode_pool=_pool_request("decode", nodes=1),
    )

    _scenario, deployment = build_documents(request)

    assert [pool["role"] for pool in deployment["pools"]] == ["prefill", "decode"]


def test_run_command_passes_the_scenario_directory_without_external_data_paths():
    runtime = BlisRuntime(binary="/opt/venv/bin/blis")

    command = build_run_command(runtime, RunRequest(
        scenario="generated.yaml",
        scenario_directory="/tmp/scenarios",
        isl=2048,
        osl=128,
        concurrency=8,
        num_requests=8,
        prefix_tokens=16,
    ))

    assert command == [
        "/opt/venv/bin/blis", "run",
        "--scenarios", "/tmp/scenarios",
        "--scenario", "generated.yaml",
        "--prompt-tokens", "2032",
        "--prompt-tokens-min", "2032",
        "--prompt-tokens-max", "2032",
        "--prompt-tokens-stdev", "0",
        "--output-tokens", "128",
        "--output-tokens-min", "128",
        "--output-tokens-max", "128",
        "--output-tokens-stdev", "0",
        "--num-requests", "8",
        "--concurrency", "8",
        "--prefix-tokens", "16",
    ]
    assert "--catalog" not in command
    assert "--registry" not in command


def test_run_command_generates_only_the_uncached_suffix_of_a_shared_prefix():
    runtime = BlisRuntime("/opt/blis")
    # isl=2048 with a 200-token shared prefix is a 2048-token prompt, not a
    # 2248-token one. BLIS prepends --prefix-tokens to --prompt-tokens, so the
    # generator must be asked for the 1848 fresh tokens only.
    command = build_run_command(runtime, RunRequest(
        scenario="generated.yaml",
        scenario_directory="/tmp/scenarios",
        isl=2048,
        osl=128,
        concurrency=1,
        num_requests=1,
        prefix_tokens=200,
    ))

    assert command[command.index("--prompt-tokens") + 1] == "1848"
    assert command[command.index("--prompt-tokens-min") + 1] == "1848"
    assert command[command.index("--prompt-tokens-max") + 1] == "1848"
    assert command[command.index("--prefix-tokens") + 1] == "200"


def test_run_command_refuses_a_fully_cached_prompt():
    runtime = BlisRuntime("/opt/blis")
    with pytest.raises(BlisUnsupportedRequest, match="fully cached prompt"):
        build_run_command(runtime, RunRequest(
            scenario="generated.yaml",
            scenario_directory="/tmp/scenarios",
            isl=2048,
            osl=128,
            concurrency=1,
            num_requests=1,
            prefix_tokens=2048,
        ))


def test_run_command_refuses_a_prefix_longer_than_the_prompt():
    runtime = BlisRuntime("/opt/blis")
    with pytest.raises(BlisUnsupportedRequest, match="more prefix tokens than"):
        build_run_command(runtime, RunRequest(
            scenario="generated.yaml",
            scenario_directory="/tmp/scenarios",
            isl=2048,
            osl=128,
            concurrency=1,
            num_requests=1,
            prefix_tokens=2049,
        ))


def test_estimate_translates_a_shared_prefix_into_the_runs_fresh_prompt(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        return _result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    recorder = ReplayRecorder(
        endpoint="/predict",
        simulator="blis",
        execution="subprocess",
        versions={},
        model_path="Qwen/Qwen3-32B",
    )

    with capture_into(recorder):
        prediction = blis_service.estimate(blis_service.EstimateInput(
            model_path="Qwen/Qwen3-32B",
            system="h100_sxm",
            backend="vllm",
            backend_version=None,
            isl=2048,
            osl=128,
            concurrency=1,
            tp=1,
            pp=1,
            dp=1,
            max_seq_len=2176,
            prefix=200,
        ))

    assert prediction.summary["ttft_ms"] == 80.0
    # The request still states the full prompt; the adapter translates it into
    # the uncached suffix BLIS generates beside the shared prefix.
    run_request = calls[0]
    assert run_request.isl == 2048
    assert run_request.prefix_tokens == 200
    record = recorder.build()
    assert record is not None
    command = record.invocations[0].command
    assert "--prompt-tokens 1848" in command
    assert "--prompt-tokens-min 1848" in command
    assert "--prompt-tokens-max 1848" in command
    assert "--prefix-tokens 200" in command


def test_estimate_names_the_context_shortfall_when_blis_drops_the_request(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(
        blis_service, "run_blis", lambda *_args, **_kwargs: _result(completed=0, dropped=1)
    )

    with pytest.raises(BlisUnsupportedRequest, match=r"need 2176 tokens of context.*served context window is 2048"):
        blis_service.estimate(blis_service.EstimateInput(
            model_path="Qwen/Qwen3-32B",
            system="h100_sxm",
            backend="vllm",
            backend_version=None,
            isl=2048,
            osl=128,
            concurrency=1,
            tp=1,
            pp=1,
            dp=1,
            max_seq_len=2048,
            prefix=200,
        ))


def test_estimate_treats_a_completed_run_without_latency_metrics_as_unsupported(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(
        blis_service, "run_blis", lambda *_args, **_kwargs: _result(ttft=None, itl=None)
    )

    with pytest.raises(BlisUnsupportedRequest, match="reported no TTFT or ITL metric"):
        blis_service.estimate(blis_service.EstimateInput(
            model_path="Qwen/Qwen3-32B",
            system="h100_sxm",
            backend="vllm",
            backend_version=None,
            isl=2048,
            osl=128,
            concurrency=1,
            tp=1,
            pp=1,
            dp=1,
        ))


def test_recommend_names_the_context_shortfall_when_every_candidate_drops(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(
        blis_service, "run_blis", lambda *_args, **_kwargs: _result(completed=0, dropped=1)
    )

    with pytest.raises(
        BlisUnsupportedRequest,
        match=r"2048 prompt tokens \(200 shared prefix \+ 1848 fresh\).*need 2176 tokens of context.*window is 2048",
    ):
        blis_service.recommend(blis_service.RecommendInput(
            model_path="Qwen/Qwen3-32B",
            system="h100_sxm",
            backend="vllm",
            backend_version=None,
            isl=2048,
            osl=128,
            concurrency=1,
            request_rate=None,
            ttft=1000,
            tpot=30,
            request_latency=None,
            prefix=200,
            min_candidate_gpus=1,
            max_candidate_gpus=8,
            top_n=5,
            search_budget_seconds=60,
            max_seq_len=2048,
        ))


def test_run_command_passes_p_and_d_instance_counts():
    runtime = BlisRuntime("/opt/venv/bin/blis")
    command = build_run_command(runtime, RunRequest(
        scenario="generated.yaml",
        scenario_directory="/tmp/scenarios",
        isl=2048,
        osl=128,
        concurrency=8,
        num_requests=8,
        prefill_instances=2,
        decode_instances=1,
    ))

    assert command[-6:] == [
        "--num-instances", "3",
        "--prefill-instances", "2",
        "--decode-instances", "1",
    ]


def test_parse_result_returns_the_last_result_document():
    output = (
        'banner\n{"kind":"Progress","step":1}\n'
        '{"kind":"Result","metrics":{"ttft_mean_ms":100}}\n'
        '{"kind":"Result","metrics":{"ttft_mean_ms":110}}\n'
    )

    result = parse_result(output)

    assert result["metrics"]["ttft_mean_ms"] == 110


def test_parse_result_requires_a_result_document():
    with pytest.raises(BlisExecutionError, match="did not contain a Result"):
        parse_result("no json here")
    with pytest.raises(BlisExecutionError, match="did not contain a Result"):
        parse_result('{"kind":"Progress","step":1}')


def _metric(value: float) -> dict:
    """One Result v4 aggregate: the value BLIS measured, its sample count, scope."""
    return {"value": value, "samples": 1, "scope": "cluster"}


def test_normalize_result_maps_metrics_requests_and_window():
    result = {
        "schema_version": 4,
        "metrics": {
            "ttft_mean_ms": _metric(80.0),
            "itl_mean_ms": _metric(20.0),
            "e2e_mean_ms": _metric(2640.0),
            "output_tok_s": _metric(500.0),
            "request_throughput": _metric(2.5),
        },
        "requests": {"completed": 8, "dropped": {"unservable": 1}},
        "window": {"duration_s": 3.2},
    }

    metrics = normalize_result(result)

    assert metrics["ttft_mean_ms"] == 80.0
    assert metrics["tokens_per_sec"] == 500.0
    assert metrics["responses_per_sec"] == 2.5
    assert metrics["completed_requests"] == 8
    assert metrics["dropped_unservable"] == 1
    assert metrics["vllm_estimated_duration_s"] == 3.2


def test_weight_quantization_reads_aisim_spellings_as_blis_names():
    assert blis_service._weight_quantization("int4_wo", None) == ("int4", None)
    assert blis_service._weight_quantization("int8_wo", None) == ("int8", None)
    assert blis_service._weight_quantization("nvfp4", None) == ("nvfp4", None)


def test_weight_quantization_omits_the_checkpoints_own_format():
    # A checkpoint stored in INT4 is priced in INT4 when nothing is stated, so a
    # request for INT4 asks for nothing different and must not be refused or applied twice.
    assert blis_service._weight_quantization("int4_wo", None, "int4") == (None, None)
    assert blis_service._weight_quantization("fp8", None, "fp8") == (None, None)
    assert blis_service._weight_quantization("fp8", "fp8", "fp8") == (None, None)


def test_weight_quantization_omits_a_native_format_stated_for_the_moe_too():
    # INT4 and INT8 are not formats a MoE kernel quantization is accepted in, but a checkpoint
    # that is already INT4 or INT8 needs no kernel to run it: both statements are left out.
    assert blis_service._weight_quantization("int4_wo", "int4_wo", "int4") == (None, None)
    assert blis_service._weight_quantization("int8_wo", "int8_wo", "int8") == (None, None)


def test_weight_quantization_still_refuses_a_moe_format_that_is_not_native():
    with pytest.raises(BlisUnsupportedRequest, match="MoE kernel quantization"):
        blis_service._weight_quantization("int4_wo", "int4_wo", "fp8")
    with pytest.raises(BlisUnsupportedRequest, match="MoE kernel quantization"):
        blis_service._weight_quantization("int4_wo", "int4_wo", None)


def test_weight_quantization_still_refuses_separate_gemm_and_moe_formats_when_one_is_native():
    with pytest.raises(BlisUnsupportedRequest, match="separate GEMM and MoE"):
        blis_service._weight_quantization("fp8", "int4_wo", "int4")


def test_weight_quantization_keeps_a_format_that_differs_from_the_checkpoints():
    assert blis_service._weight_quantization("nvfp4", None, "int4") == ("nvfp4", None)
    assert blis_service._weight_quantization("fp8", None, "bf16") == ("fp8", None)
    assert blis_service._weight_quantization("nvfp4", None, None) == ("nvfp4", None)


def test_weight_quantization_still_refuses_what_blis_has_no_name_for():
    with pytest.raises(BlisUnsupportedRequest):
        blis_service._weight_quantization("int4_wo", "mxfp4", "int4")


def test_a_resolved_model_carries_its_checkpoints_weight_format():
    kimi = replace(_catalog_model("kimi-k2.5", "moonshotai/Kimi-K2.5"), weight_dtype="int4")
    catalog = BlisCatalog(models={"kimi-k2.5": kimi}, chips={}, fabrics=())

    resolved = catalog.resolve_model("moonshotai/Kimi-K2.5")

    assert resolved.weight_dtype == "int4"
    # What a request for INT4 then states: nothing, because the checkpoint is INT4.
    assert blis_service._weight_quantization("int4_wo", None, resolved.weight_dtype) == (None, None)


def test_parse_model_reads_the_checkpoints_weight_format():
    model = parse_model({"name": "kimi-k2.5", "weight_dtype": "int4"})

    assert model is not None and model.weight_dtype == "int4"
    assert parse_model({"name": "m"}).weight_dtype is None


def test_normalize_result_exposes_the_medians_beside_the_means():
    result = {
        "schema_version": 4,
        "metrics": {
            "ttft_mean_ms": _metric(90.0),
            "ttft_p50_ms": _metric(70.0),
            "itl_mean_ms": _metric(21.0),
            "tpot_p50_ms": _metric(19.0),
            "e2e_p50_ms": _metric(2600.0),
        },
    }

    metrics = normalize_result(result)

    # The means keep their keys and values; the medians are added, not swapped in.
    assert metrics["ttft_mean_ms"] == 90.0
    assert metrics["itl_mean_ms"] == 21.0
    assert metrics["ttft_p50_ms"] == 70.0
    assert metrics["tpot_p50_ms"] == 19.0
    assert metrics["e2e_p50_ms"] == 2600.0


def test_normalize_result_reports_no_median_the_run_did_not_state():
    metrics = normalize_result({"schema_version": 4, "metrics": {"ttft_mean_ms": _metric(80.0)}})

    assert metrics["ttft_p50_ms"] is None
    assert metrics["tpot_p50_ms"] is None
    assert metrics["e2e_p50_ms"] is None


def test_normalize_result_reads_whole_run_rates_when_a_metric_is_absent():
    result = {
        "schema_version": 4,
        "metrics": {"ttft_mean_ms": _metric(80.0), "itl_mean_ms": _metric(20.0)},
        "reports": {
            "engine": {
                "cluster": {
                    "whole_run": {"tokens_per_sec": 480.0, "responses_per_sec": 2.4},
                    "kv_capacity_tokens_per_replica": 99_999,
                },
            },
        },
    }

    metrics = normalize_result(result)

    assert metrics["tokens_per_sec"] == 480.0
    assert metrics["responses_per_sec"] == 2.4
    assert metrics["kv_capacity_tokens_per_replica"] == 99_999
    assert metrics["completed_requests"] is None
    assert metrics["dropped_unservable"] == 0


def test_normalize_result_falls_back_to_the_simulated_duration():
    result = {
        "schema_version": 4,
        "metrics": {"ttft_mean_ms": _metric(80.0), "itl_mean_ms": _metric(20.0)},
        "reports": {"engine": {"cluster": {"simulated_duration_s": 9.5}}},
    }

    metrics = normalize_result(result)

    assert metrics["vllm_estimated_duration_s"] == 9.5
    assert metrics["completed_requests"] is None
    assert metrics["dropped_unservable"] == 0


def _result(
    *,
    completed: int = 8,
    dropped: int = 0,
    ttft: float = 80.0,
    itl: float = 20.0,
    e2e: float = 2640.0,
    tok_s: float = 500.0,
    duration: float = 3.2,
    throughput: float | None = None,
    kv_capacity: float | None = None,
    modeled_engine_version: str | None = "0.31.0",
) -> dict:
    """A minimal BLIS Result v4 document for service-level tests."""
    cluster: dict = {
        "whole_run": {
            "tokens_per_sec": tok_s,
            "responses_per_sec": throughput if throughput is not None else completed / duration,
        },
    }
    if kv_capacity is not None:
        cluster["kv_capacity_tokens_per_replica"] = kv_capacity
    kernel: dict = {}
    if modeled_engine_version is not None:
        kernel["colocated"] = {
            "assumptions": [{
                "Name": "engine_version",
                "Scope": f"{modeled_engine_version}: the scenario declares the release the kernel prices",
            }],
        }
    return {
        "kind": "Result",
        "schema_version": 4,
        # The build's own engine snapshot. It is provenance, never the release
        # the service reports as modelled.
        "engine": {
            "kind": "vllm",
            "version": "0.34.0+0fda86a35419",
            "commit": "0fda86a35419c9c70dbfada224c838c10fbb62ad",
        },
        "metrics": {
            "ttft_mean_ms": _metric(ttft),
            "itl_mean_ms": _metric(itl),
            "e2e_mean_ms": _metric(e2e),
            "output_tok_s": _metric(tok_s),
            "request_throughput": _metric(
                throughput if throughput is not None else completed / duration
            ),
        },
        "requests": {
            "generated": completed + dropped,
            "completed": completed,
            "dropped": {"unservable": dropped},
        },
        "window": {"duration_s": duration},
        "input": {"deployment": {"pools": [{
            "parallel": {"tp": 1},
            "engine": {"max_model_len": 2176},
        }]}},
        "reports": {"engine": {"cluster": cluster}, "kernel": kernel},
    }


def test_recommend_candidate_ceiling_uses_configured_limit_and_hardware(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 128}},
    )
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        return _result(completed=4)

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=1,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=128,
        top_n=20,
        search_budget_seconds=60,
    ))

    assert result.search_summary["candidate_gpus"] == [1, 2, 4, 8, 16, 32, 64, 128]
    assert result.search_summary["effective_max_gpus"] == 128
    assert result.search_summary["hardware_max_gpus"] == 128
    assert len(calls) == 8


def test_recommend_includes_bounded_pd_topologies_when_fabric_is_selected(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        documents = list((Path(run_request.scenario_directory) / run_request.scenario).read_text().split("---"))
        calls.append((run_request, documents))
        return _result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=8,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=8,
        top_n=20,
        search_budget_seconds=60,
        fabric="ib-400g",
    ))

    disagg_configs = [config for config in result.configs if config["mode"] == "disagg"]
    assert result.search_summary["modes_searched"] == ["agg", "disagg"]
    assert result.search_summary["hardware_max_gpus"] == 8
    assert result.search_summary["evaluated_configurations"] == len(calls)
    assert disagg_configs
    first_pd = disagg_configs[0]
    assert first_pd["total_gpus_needed"] == (
        first_pd["prefill_config"]["tp"] * first_pd["prefill_config"]["num_workers"]
        + first_pd["decode_config"]["tp"] * first_pd["decode_config"]["num_workers"]
    )
    assert any(call.prefill_instances == 1 and call.decode_instances == 1 for call, _docs in calls)


def test_recommend_warns_when_a_named_fabric_reached_no_pd_candidate(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(blis_service, "run_blis", lambda *_args, **_kwargs: _result())

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=8,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=8,
        # One aggregate shape fills the requested top-N, so the grid stops at
        # the end of its group before the P/D half runs.
        top_n=1,
        search_budget_seconds=60,
        fabric="ib-400g",
    ))

    assert result.search_summary["modes_searched"] == ["agg"]
    assert all(config["mode"] == "agg" for config in result.configs)
    assert all(
        any(
            "stopped before evaluating a P/D candidate" in warning
            for warning in config["warnings"]
        )
        for config in result.configs
    )


def test_recommend_aggregated_mode_skips_pd_even_when_a_fabric_is_selected(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )

    def mock_run(_runtime, run_request, *, timeout_seconds):
        return _result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=8,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=8,
        top_n=20,
        search_budget_seconds=60,
        fabric="ib-400g",
        mode="agg",
    ))

    assert result.search_summary["modes_searched"] == ["agg"]
    assert all(config["mode"] == "agg" for config in result.configs)
    assert any(
        "Aggregated serving was requested" in warning
        for warning in result.configs[0]["warnings"]
    )


def test_recommend_validates_a_named_fabric_even_when_serving_is_aggregated(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )

    # An aggregated search does not use the fabric, but the caller still named a
    # topology assumption, so an unknown one fails instead of being ignored.
    with pytest.raises(BlisUnsupportedRequest, match="cannot price network fabric"):
        blis_service.recommend(blis_service.RecommendInput(
            model_path="Qwen/Qwen3-32B", system="h100_sxm", backend="vllm", backend_version=None,
            isl=2048, osl=128, concurrency=8, request_rate=None, ttft=1000, tpot=30,
            request_latency=None, prefix=0, min_candidate_gpus=1, max_candidate_gpus=8,
            top_n=20, search_budget_seconds=60, fabric="bogus-fabric", mode="agg",
        ))


def test_recommend_searches_pd_when_disaggregated_is_named(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(blis_service, "run_blis", lambda *_args, **_kwargs: _result())

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B", system="h100_sxm", backend="vllm", backend_version=None,
        isl=2048, osl=128, concurrency=8, request_rate=None, ttft=1000, tpot=30,
        request_latency=None, prefix=0, min_candidate_gpus=1, max_candidate_gpus=8,
        top_n=20, search_budget_seconds=60, fabric="ib-400g", mode="disagg",
    ))

    # An explicit P/D choice must match the search an omitted mode gets.
    assert result.search_summary["modes_searched"] == ["agg", "disagg"]
    assert any(config["mode"] == "disagg" for config in result.configs)


def _patch_demand_runtime(monkeypatch, catalog, *, gpus_per_node: int = 4) -> list:
    """Install the runtime/catalog and return the list of executed run requests."""
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": gpus_per_node}},
    )
    calls: list = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        # A disaggregated candidate is the only one with role instances.
        achieved = 12.0 if run_request.prefill_instances else 4.0
        return _demand_replay(run_request.num_requests, achieved)

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    return calls


def test_recommend_demand_searches_pd_and_reports_the_resolved_fabric(monkeypatch, catalog):
    calls = _patch_demand_runtime(monkeypatch, catalog)
    request = _demand_recommend_input()
    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g", "mode": "disagg"}
    ))

    assert result.demand is not None
    assert result.demand.met is True
    assert result.search_summary["modes_searched"] == ["agg", "disagg"]
    winner = result.configs[0]
    assert winner["mode"] == "disagg"
    # The resolved topology is a reported assumption, not inferred by a client.
    assert winner["fabric"] == "ib-400g"
    # The pool's scheduler limit is the admission cap the run evaluated, not
    # the concurrency the replay happened to observe. Measured concurrency is
    # reported in the demand outcome instead.
    assert winner["prefill_config"]["batch_size"] == 50
    assert winner["decode_config"]["batch_size"] == 50
    # The early stop leaves the group that met the rate; it never reaches the
    # larger 4-GPU candidates.
    assert max(run.num_requests for run in calls) == 50


def test_recommend_demand_stops_at_the_first_group_that_sustains_the_rate(monkeypatch, catalog):
    calls = _patch_demand_runtime(monkeypatch, catalog)
    request = _demand_recommend_input()
    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g", "mode": "disagg"}
    ))

    # 1 GPU cannot sustain the rate; the 2-GPU group can, so the 4-GPU group is
    # never run.
    assert result.search_summary["evaluated_gpus"] == [1, 2]
    assert len(calls) == 3


def test_recommend_demand_stops_after_a_failed_group_ending_candidate(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        position = len(calls)
        # 1 GPU misses, the 2-GPU aggregate meets, and the 2-GPU P/D candidate
        # that ends the group fails. The larger group must still not run.
        if position == 1:
            return _demand_replay(run_request.num_requests, 4.0)
        if position == 2:
            return _demand_replay(run_request.num_requests, 12.0)
        if position == 3:
            raise BlisExecutionError("scenario failed")
        return _demand_replay(run_request.num_requests, 12.0)

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    request = _demand_recommend_input()

    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g", "mode": "disagg"}
    ))

    assert result.demand is not None
    assert result.demand.met is True
    assert result.search_summary["evaluated_gpus"] == [1, 2]
    # The failing P/D candidate is measured as an evaluation, not skipped, but
    # the 4-GPU group never starts.
    assert len(calls) == 3


def test_recommend_demand_stays_aggregated_when_the_mode_is_aggregated(monkeypatch, catalog):
    _patch_demand_runtime(monkeypatch, catalog)
    request = _demand_recommend_input()
    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g", "mode": "agg"}
    ))

    assert result.search_summary["modes_searched"] == ["agg"]
    assert all(config["mode"] == "agg" for config in result.configs)
    assert all(
        any("Aggregated serving was requested" in warning for warning in config["warnings"])
        for config in result.configs
    )


def test_recommend_demand_stays_aggregated_without_a_fabric(monkeypatch, catalog):
    _patch_demand_runtime(monkeypatch, catalog)

    result = blis_service.recommend(_demand_recommend_input())

    assert result.search_summary["modes_searched"] == ["agg"]
    assert all(
        any("No network fabric was selected" in warning for warning in config["warnings"])
        for config in result.configs
    )


def test_recommend_demand_warning_names_an_engine_without_pd_roles(monkeypatch, catalog):
    _patch_demand_runtime(monkeypatch, catalog)
    monkeypatch.setattr(
        blis_service,
        "cached_engines",
        lambda _binary: (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version=None,
                roles=("colocated",),
            ),
        ),
    )
    request = _demand_recommend_input()

    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g"}
    ))

    assert result.search_summary["modes_searched"] == ["agg"]
    assert all(
        any(
            "models vllm for colocated serving only" in warning
            for warning in config["warnings"]
        )
        for config in result.configs
    )


def test_run_command_uses_rate_and_omits_concurrency():
    runtime = BlisRuntime("/opt/venv/bin/blis")
    command = build_run_command(runtime, RunRequest(
        scenario="generated.yaml",
        scenario_directory="/tmp/scenarios",
        isl=2048,
        osl=128,
        concurrency=None,
        num_requests=50,
        rate=10.0,
    ))

    assert "--rate" in command
    assert command[command.index("--rate") + 1] == "10"
    assert "--concurrency" not in command
    assert command[command.index("--num-requests") + 1] == "50"


def test_run_command_requires_exactly_one_load_control():
    runtime = BlisRuntime("/opt/venv/bin/blis")
    with pytest.raises(ValueError, match="exactly one"):
        build_run_command(runtime, RunRequest(
            scenario="generated.yaml",
            scenario_directory="/tmp/scenarios",
            isl=2048,
            osl=128,
            concurrency=8,
            num_requests=8,
            rate=10.0,
        ))
    with pytest.raises(ValueError, match="exactly one"):
        build_run_command(runtime, RunRequest(
            scenario="generated.yaml",
            scenario_directory="/tmp/scenarios",
            isl=2048,
            osl=128,
            concurrency=None,
            num_requests=8,
        ))


def _demand_replay(completed: int, arrival_rps: float, *, e2e_ms: float = 2640.0) -> dict:
    """A Result for a run that offered `arrival_rps` over its arrivals.

    BLIS times a run to its last completion, so the window is the arrival
    window plus one mean latency. Request throughput is measured over that
    longer window, which is exactly what the drain-aware compliance check
    corrects for.
    """
    arrival_s = completed / arrival_rps
    duration_s = arrival_s + e2e_ms / 1000.0
    return _result(
        completed=completed,
        e2e=e2e_ms,
        duration=duration_s,
        tok_s=completed * 128 / duration_s,
        throughput=completed / duration_s,
    )


def _demand_recommend_input() -> blis_service.RecommendInput:
    return blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=None,
        request_rate=10.0,
        ttft=None,
        tpot=None,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=4,
        top_n=5,
        search_budget_seconds=60,
        demand=True,
    )


def test_recommend_demand_selects_fewest_gpus_that_sustains_rate(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(blis_service, "load_system_spec", lambda _system: {"node": {"num_gpus_per_node": 4}})
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        # Candidate order is ascending: 1 GPU, then 2, then 4.
        achieved = 4.0 if len(calls) == 1 else 12.0
        return _demand_replay(run_request.num_requests, achieved)

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(_demand_recommend_input())

    assert len(calls) == 3
    assert all(call.rate == 10.0 for call in calls)
    assert all(call.concurrency is None for call in calls)
    # max(4, round(10 req/s * 5 s)) = 50 requests per candidate.
    assert all(call.num_requests == 50 for call in calls)
    assert result.demand is not None
    assert result.demand.met is True
    assert result.demand.achieved_rps == pytest.approx(12.0)
    assert result.demand.evaluated_configurations == 3
    assert result.configs[0]["total_gpus_needed"] == 2
    assert result.search_summary["modes_searched"] == ["agg"]


@pytest.mark.parametrize("engine_in_flight", [None, 34.5])
def test_recommend_demand_labels_replay_metrics_by_source(monkeypatch, catalog, engine_in_flight):
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: BlisRuntime("/opt/blis"))
    monkeypatch.setattr(blis_service, "load_system_spec", lambda _system: {"node": {"num_gpus_per_node": 4}})

    def mock_run(_runtime, run_request, *, timeout_seconds):
        result = _demand_replay(run_request.num_requests, 18.208, e2e_ms=14562.0)
        result["metrics"]["tpot_mean_ms"] = _metric(100.0)
        result["metrics"]["interactivity_mean"] = _metric(10.1)
        if engine_in_flight is not None:
            result["reports"]["engine"]["cluster"]["in_flight_requests_mean"] = engine_in_flight
        return result

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    outcome = blis_service.recommend(_demand_recommend_input())

    assert outcome.demand is not None
    assert outcome.demand.achieved_rps == 18.208
    assert outcome.demand.replay_window_seconds == pytest.approx(17.308, abs=0.001)
    assert outcome.demand.replay_completion_rps == pytest.approx(2.889, abs=0.001)
    assert outcome.demand.observed_concurrency == (42.1 if engine_in_flight is None else engine_in_flight)
    assert outcome.demand.concurrency_basis == ("estimated_in_flight" if engine_in_flight is None else "engine_in_flight")
    assert outcome.demand.decode_tokens_per_second_per_request == 10.1
    assert outcome.configs[0]["concurrency"] == (42 if engine_in_flight is None else 34)
    assert outcome.configs[0]["bs"] == 50
    assert outcome.configs[0]["tpot"] == 100.0
    assert outcome.configs[0]["tokens_per_second_per_user"] == 10.1


def test_recommend_demand_reports_best_observed_when_rate_is_unmet(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(blis_service, "load_system_spec", lambda _system: {"node": {"num_gpus_per_node": 4}})

    def mock_run(_runtime, run_request, *, timeout_seconds):
        return _demand_replay(run_request.num_requests, 4.0)

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(_demand_recommend_input())

    assert result.demand is not None
    assert result.demand.met is False
    assert result.demand.best_observed_rps == pytest.approx(4.0)
    assert result.demand.target_rps == 10.0
    assert result.configs[0]["total_gpus_needed"] == 1


def test_recommend_demand_rejects_latency_targets(monkeypatch, catalog):
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    request = _demand_recommend_input()
    with pytest.raises(blis_service.BlisUnsupportedRequest, match="does not apply latency targets"):
        blis_service.recommend(blis_service.RecommendInput(
            **{**request.__dict__, "ttft": 1000.0}
        ))


def test_recommend_skips_pd_candidates_without_a_fabric(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(blis_service, "load_system_spec", lambda _system: {"node": {"num_gpus_per_node": 4}})
    monkeypatch.setattr(blis_service, "run_blis", lambda *_args, **_kwargs: _result())

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B", system="h100_sxm", backend="vllm", backend_version=None,
        isl=2048, osl=128, concurrency=8, request_rate=None, ttft=1000, tpot=30,
        request_latency=None, prefix=0, min_candidate_gpus=1, max_candidate_gpus=4,
        top_n=5, search_budget_seconds=60,
    ))

    assert result.search_summary["modes_searched"] == ["agg"]
    assert result.configs
    assert all(config["mode"] == "agg" for config in result.configs)
    assert all(
        any("No network fabric was selected" in warning for warning in config["warnings"])
        for config in result.configs
    )


def test_disagg_estimate_builds_p_and_d_pools_and_uses_requested_fabric(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        scenario_path = Path(run_request.scenario_directory) / run_request.scenario
        documents = list(yaml.safe_load_all(scenario_path.read_text()))
        calls.append((run_request, timeout_seconds, documents))
        return _result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)
    result = blis_service.estimate(blis_service.EstimateInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=8,
        tp=1,
        pp=1,
        dp=1,
        mode="disagg",
        fabric="ib-400g",
        prefill_tp_size=4,
        prefill_num_workers=2,
        prefill_batch_size=8,
        decode_tp_size=2,
        decode_num_workers=1,
        decode_batch_size=8,
    ))

    run_request, _timeout, documents = calls[0]
    assert documents[0]["cluster"]["fabric"] == "ib-400g"
    assert [pool["role"] for pool in documents[1]["pools"]] == ["prefill", "decode"]
    assert run_request.prefill_instances == 2
    assert run_request.decode_instances == 1
    assert result.summary["num_total_gpus"] == 10.0
    assert result.prefill_config["tp"] == 4
    assert result.decode_config["tp"] == 2
    assert result.serving_config is None


def test_predict_maps_requests_per_load_unit_to_the_simulation_slice(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 8}},
    )
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        calls.append(run_request)
        return _result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    def predict(**overrides):
        return blis_service.estimate(blis_service.EstimateInput(
            model_path="Qwen/Qwen3-32B",
            system="h100_sxm",
            backend="vllm",
            backend_version=None,
            isl=8192,
            osl=1024,
            concurrency=8,
            tp=1,
            pp=1,
            dp=1,
            **overrides,
        ))

    predict(requests_per_load_unit=10)
    predict()

    assert calls[0].num_requests == 80
    # Omitting the field stops after one total request, matching /predict.
    assert calls[1].num_requests == 1


def test_prediction_requests_rejects_an_oversized_slice():
    with pytest.raises(BlisUnsupportedRequest, match="supported limit"):
        blis_service._prediction_requests(8, 1e308)


def test_normalize_result_maps_the_engine_kv_pool():
    metrics = normalize_result({
        "schema_version": 4,
        "metrics": {},
        "reports": {
            "engine": {"cluster": {"kv_capacity_tokens_per_replica": 123456}},
        },
    })

    assert metrics["kv_capacity_tokens_per_replica"] == 123456


def _capacity_input(**overrides) -> blis_service.RecommendInput:
    values = {
        "model_path": "Qwen/Qwen3-32B",
        "system": "h100_sxm",
        "backend": "vllm",
        "backend_version": None,
        "isl": 2048,
        "osl": 128,
        "concurrency": 8,
        "request_rate": None,
        "ttft": None,
        "tpot": None,
        "request_latency": None,
        "prefix": 0,
        "min_candidate_gpus": 1,
        "max_candidate_gpus": 4,
        "top_n": 5,
        "search_budget_seconds": 60,
        "capacity": True,
    }
    values.update(overrides)
    return blis_service.RecommendInput(**values)


def test_recommend_capacity_reads_the_blis_kv_pool_and_sizes_replicas(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    calls = []
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, run_request, *, timeout_seconds: (
            calls.append(run_request) or _result(kv_capacity=10_000)
        ),
    )

    result = blis_service.recommend(_capacity_input())

    # Every shape is probed at concurrency 1; the pool is a shape property,
    # not a load property.
    assert len(calls) == 3
    assert all(call.concurrency == 1 for call in calls)
    capacity = result.capacity
    assert capacity is not None
    assert capacity.target_concurrency == 8
    assert capacity.context_per_sequence_tokens == 2176
    # 10,000 tokens hold 4 whole 2,176-token sequences per replica; two
    # replicas hold 8, not the 9 the pooled token total would suggest.
    assert capacity.capacity_sequences == 8
    assert capacity.fits is True
    assert capacity.minimum_gpus == 1
    assert capacity.replicas == 2
    assert capacity.per_rank_tokens == 10_000
    assert capacity.performance_available is False
    assert result.configs[0]["total_gpus_needed"] == 2
    assert result.configs[0]["replicas_needed"] == 2
    # num_total_gpus is one replica's scalable unit, not the cluster total.
    assert result.configs[0]["num_total_gpus"] == 1
    assert result.configs[0]["mode"] == "agg"
    assert "does not simulate the target concurrency" in " ".join(
        result.configs[0]["warnings"]
    )
    assert result.search_summary["strategy"] == "aggregate_tp_capacity"


def test_recommend_capacity_credits_the_shared_prefix_once_per_replica(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(kv_capacity=10_000),
    )

    result = blis_service.recommend(_capacity_input(
        max_candidate_gpus=8,
        concurrency=80,
        prefix=2_000,
    ))

    capacity = result.capacity
    assert capacity is not None
    assert capacity.shared_prefix_tokens == 2_000
    # 8,000 free tokens hold 45 sequences of the 176-token suffix per replica,
    # so two replicas reach 90. Charging the full context would hold only 4 per
    # replica, which cannot reach 80 inside this GPU window.
    assert capacity.capacity_sequences == 90
    assert capacity.fits is True
    assert capacity.replicas == 2
    assert result.configs[0]["total_gpus_needed"] == 2


def test_recommend_capacity_rejects_a_request_rate_before_running(monkeypatch, catalog):
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)

    with pytest.raises(BlisUnsupportedRequest, match="does not accept target_request_rate"):
        blis_service.recommend(_capacity_input(request_rate=10.0, concurrency=None))


def test_recommend_capacity_reports_the_shortfall_when_the_window_is_too_small(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(kv_capacity=5_000),
    )

    result = blis_service.recommend(_capacity_input(
        max_candidate_gpus=2,
        concurrency=16,
    ))

    capacity = result.capacity
    assert capacity is not None
    assert capacity.fits is False
    # Two replicas of 5,000 tokens hold 2 whole sequences each.
    assert capacity.capacity_sequences == 4
    assert capacity.shortfall_sequences == 12
    assert capacity.shortfall_tokens == 12 * 2176
    assert result.configs[0]["total_gpus_needed"] == 2
    assert result.configs[0]["num_total_gpus"] == 1


def test_recommend_capacity_sizes_replicas_beyond_one_node(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(kv_capacity=10_000),
    )

    # The window totals GPUs across replicas: 4 replicas of one GPU exceed the
    # two-GPU node but still fit the requested eight-GPU window.
    result = blis_service.recommend(_capacity_input(
        max_candidate_gpus=8,
        concurrency=16,
    ))

    capacity = result.capacity
    assert capacity is not None
    assert capacity.fits is True
    assert capacity.replicas == 4
    assert capacity.per_rank_tokens == 10_000
    assert result.configs[0]["total_gpus_needed"] == 4
    assert result.configs[0]["replicas_needed"] == 4
    assert result.configs[0]["num_total_gpus"] == 1
    assert result.search_summary["effective_max_gpus"] == 8
    assert result.search_summary["hardware_max_gpus"] == 2


def test_recommend_capacity_fails_when_blis_reports_no_kv_pool(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(),
    )

    with pytest.raises(BlisExecutionError, match="kv_capacity_tokens_per_replica"):
        blis_service.recommend(_capacity_input(max_candidate_gpus=2))


def test_recommend_pareto_enumerates_topologies_and_concurrency(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1, 8])
    calls = []

    def mock_run(_runtime, run_request, *, timeout_seconds):
        scenario_path = Path(run_request.scenario_directory) / run_request.scenario
        documents = list(yaml.safe_load_all(scenario_path.read_text()))
        tp = documents[1]["pools"][0]["parallel"]["tp"]
        concurrency = run_request.concurrency
        calls.append((tp, concurrency))
        # One GPU wins throughput per GPU; two GPUs win throughput per user.
        tokens_per_second = concurrency * (100 if tp == 1 else 150)
        return _result(
            completed=concurrency,
            tok_s=tokens_per_second,
            ttft=50.0,
            itl=10.0,
        )

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=2,
        pareto=True,
        ttft=1000.0,
        tpot=30.0,
        strict_sla=True,
    ))

    # The runs go to worker threads, so their order is not the ledger's order.
    assert sorted(calls) == [(1, 1), (1, 8), (2, 1), (2, 8)]
    assert result.search_summary["strategy"] == "anchored_screening"
    assert result.search_summary["candidate_configurations"] == 4
    assert result.search_summary["evaluated_configurations"] == 4
    assert result.search_summary["modes_searched"] == ["agg"]
    assert len(result.candidates) == 4
    assert all(candidate["status"] == "feasible" for candidate in result.candidates)
    assert all(candidate["simulator"] == "blis" for candidate in result.candidates)
    # Higher load wins both axes, so the c8 shapes dominate the c1 shapes.
    assert set(result.views["pareto_front"]) == {"agg-tp1-r1-c8", "agg-tp2-r1-c8"}
    assert len(result.configs) == 4
    assert all(config["simulator"] == "blis" for config in result.configs)


def test_recommend_pareto_folds_the_decision_front_into_its_response(
    monkeypatch, catalog
):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1])
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(
            completed=1, tok_s=100, ttft=50.0, itl=10.0
        ),
    )
    captured: dict = {}

    def fake_front(_runtime, results, *, isl, osl, timeout_seconds):
        captured["results"] = list(results)
        captured["isl"] = isl
        captured["osl"] = osl
        captured["timeout_seconds"] = timeout_seconds
        return {
            "available": True,
            "reason": None,
            "epsilon": 0.05,
            "points": [
                {
                    "name": name,
                    "basis": "simulated",
                    "estimated_because": None,
                    "excluded": None,
                    "fronts": {
                        "XI": {
                            "answered": True,
                            "estimated": False,
                            "on_front": True,
                            "front_score": 1.0,
                        },
                    },
                }
                for name, _result_document in results
            ],
            "certification": None,
            "artifact": None,
        }

    monkeypatch.setattr(blis_service, "build_front", fake_front)

    outcome = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=2,
        pareto=True,
        ttft=1000.0,
        tpot=30.0,
        strict_sla=True,
    ))

    # The stage reads the sweep's own Results, named as the ledger names them,
    # with the request's full workload lengths.
    assert {name for name, _document in captured["results"]} == {
        "agg-tp1-r1-c1",
        "agg-tp2-r1-c1",
    }
    assert captured["isl"] == 2048
    assert captured["osl"] == 128
    # The optional prediction may only spend what remains of the search
    # budget, so it cannot push the measured answer past the caller's deadline.
    assert 0 < captured["timeout_seconds"] <= 60
    assert outcome.front is not None
    assert outcome.front["available"] is True
    assert {point["name"] for point in outcome.front["points"]} == {
        "agg-tp1-r1-c1",
        "agg-tp2-r1-c1",
    }


def test_recommend_pareto_names_the_fabric_in_pd_configs(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1])
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, run_request, *, timeout_seconds: _result(
            completed=1, tok_s=100, ttft=50.0, itl=10.0
        ),
    )

    result = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=2,
        pareto=True,
        ttft=1000.0,
        tpot=30.0,
        strict_sla=True,
        fabric="ib-400g",
    ))

    disagg = [config for config in result.configs if config["mode"] == "disagg"]
    # A P/D config reports the topology assumption it was measured over, just
    # as the demand and latency paths do.
    assert disagg
    assert all(config["fabric"] == "ib-400g" for config in disagg)


def test_recommend_pareto_marks_sla_violations_infeasible(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1])
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, _run_request, *, timeout_seconds: _result(ttft=500.0),
    )

    result = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=1,
        pareto=True,
        ttft=100.0,
        tpot=30.0,
        strict_sla=True,
    ))

    assert result.configs == []
    assert result.views == {"pareto_front": [], "top_n": []}
    assert all(
        candidate["status"] == "infeasible"
        and candidate["reason_category"] == "latency_sla"
        for candidate in result.candidates
    )


def test_recommend_pareto_rejects_a_load_target(monkeypatch, catalog):
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)

    with pytest.raises(BlisUnsupportedRequest, match="drive their own load"):
        blis_service.recommend(_capacity_input(
            capacity=False,
            concurrency=8,
            pareto=True,
        ))


def test_disagg_estimate_rejects_heterogeneous_systems_before_runtime_load():
    request = blis_service.EstimateInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=8,
        tp=1,
        pp=1,
        dp=1,
        mode="disagg",
        decode_system="h200_sxm",
        fabric="ib-400g",
    )
    with pytest.raises(BlisUnsupportedRequest, match="decode_system must match system"):
        blis_service.estimate(request)


#: One pool's memory as a run's Result reports it, with the figures verified
#: against a real build. Every figure is per rank except the derived
#: `kv.aggregate_*` terms. The `role` is the key the Result files the block
#: under, not part of the block itself.
def _memory_block(
    *,
    role: str = "colocated",
    engine: str = "vllm",
    kv_bytes_per_rank: int = 58_869_153_792,
    kv_tokens_per_rank: int = 449_136,
) -> dict:
    block_tokens = 16
    blocks = kv_tokens_per_rank // block_tokens
    return {
        "role": role,
        "engine": engine,
        "per_gpu": {
            "device_total_bytes": 85_029_158_917,
            "budget_bytes": 76_526_243_026,
            "weights_bytes": 16_059_990_016,
            "activation_peak_bytes": 738_197_504,
            "cuda_graph_bytes": 858_783_744,
            "eplb_redundant_bytes": 0,
            "comm_buffers_bytes": 0,
            "non_torch_in_budget_bytes": 0,
            "engine_buffers_bytes": 0,
            "lora_reserved_bytes": 0,
            "kv_pool_bytes": kv_bytes_per_rank,
            "slack_bytes": 117_970,
        },
        "cuda_graph_in_budget": True,
        "gpus_per_replica": 1,
        "data_parallel": 1,
        "block_size_tokens": block_tokens,
        "kv_bytes_per_block": 2_097_152,
        "num_gpu_blocks": blocks + 1,
        "kv_blocks": blocks,
        "aggregate_blocks": blocks,
    }


#: The same record from a build modelling the other engine kind. Its block size
#: and CUDA-graph reservation differ, which is why the parser reads each term
#: instead of assuming one engine's numbers.
SGLANG_MEMORY_BLOCK = {
    "role": "colocated",
    "engine": "sglang",
    "per_gpu": {
        "device_total_bytes": 85_520_809_984,
        "budget_bytes": 81_603_922_498,
        "weights_bytes": 16_059_990_016,
        "activation_peak_bytes": 738_197_504,
        "cuda_graph_bytes": 1_159_725_056,
        "eplb_redundant_bytes": 0,
        "comm_buffers_bytes": 0,
        "non_torch_in_budget_bytes": 0,
        "engine_buffers_bytes": 0,
        "lora_reserved_bytes": 0,
        "kv_pool_bytes": 52_160_888_832,
        # The flat memory-fraction slack SGLang leaves; the real build states a
        # figure this size too, so the fixture has to carry it for the budget
        # equation to balance.
        "slack_bytes": 11_485_121_090,
    },
    "cuda_graph_in_budget": True,
    "gpus_per_replica": 1,
    "data_parallel": 1,
    "block_size_tokens": 1,
    "kv_bytes_per_block": 131_072,
    "num_gpu_blocks": 397_956,
    "kv_blocks": 397_956,
    "aggregate_blocks": 397_956,
}


def _memory_result(*, pools: list[dict] | None = None) -> dict:
    """A Result carrying each pool's memory under its role's kernel section."""
    blocks = pools if pools is not None else [_memory_block()]
    return {
        "reports": {
            "kernel": {
                block["role"]: {
                    "memory": {key: value for key, value in block.items() if key != "role"}
                }
                for block in blocks
            }
        }
    }


def _with_pool_memory(result: dict, *, pools: list[dict] | None = None) -> dict:
    """Attach each pool's memory to an existing Result document."""
    kernel = result.setdefault("reports", {}).setdefault("kernel", {})
    for role, section in _memory_result(pools=pools)["reports"]["kernel"].items():
        kernel.setdefault(role, {}).update(section)
    return result


def test_memory_report_reads_every_term_blis_states():
    report = pool_memory_from_result(_memory_result())

    assert len(report) == 1
    pool = report[0]
    assert pool.role == "colocated"
    assert pool.engine == "vllm"
    assert pool.device_bytes == 85_029_158_917
    assert pool.budget_bytes == 76_526_243_026
    assert (pool.fixed.total, pool.fixed.weights, pool.fixed.activation_peak) == (
        17_656_971_264,
        16_059_990_016,
        738_197_504,
    )
    assert pool.kv.per_token_bytes == 131_072
    assert pool.kv.tokens_per_rank == 449_136
    assert pool.kv.aggregate_bytes == pool.kv.bytes_per_rank
    # The buckets a client draws partition the kernel's own fixed total, so no
    # byte is lost or counted twice when they are folded.
    assert (
        pool.weights_bytes + pool.activations_bytes
        + pool.runtime_overhead_bytes + pool.comm_overhead_bytes
    ) == pool.fixed.total
    # The fixed occupancy, the reservation and the allocatable remainder are
    # the whole budget, so no charged term is missing from the record.
    assert pool.fixed.total + pool.reserved_bytes + pool.allocatable_bytes == pool.budget_bytes


def test_memory_report_reads_the_other_engines_numbers_too():
    pool = pool_memory_from_result(_memory_result(pools=[SGLANG_MEMORY_BLOCK]))[0]

    assert pool.engine == "sglang"
    assert pool.device_bytes == 85_520_809_984
    # One-token blocks and a larger graph reservation are that engine's, not a
    # default carried over from another kind.
    assert pool.kv.block_tokens == 1
    assert pool.runtime_overhead_bytes == 1_159_725_056
    # SGLang leaves a flat memory-fraction slack; allocatable is the KV pool
    # plus that slack, and the three charged parts still fill the budget.
    assert pool.allocatable_bytes == pool.kv.bytes_per_rank + 11_485_121_090
    assert pool.fixed.total + pool.reserved_bytes + pool.allocatable_bytes == pool.budget_bytes


def test_memory_report_refuses_a_block_outside_its_contract():
    block = _memory_block()
    broken = {
        "reports": {"kernel": {"colocated": {"memory": {
            **block,
            "per_gpu": {**block["per_gpu"], "kv_pool_bytes": "big"},
        }}}},
    }
    with pytest.raises(
        BlisExecutionError,
        match=r"no integer at reports\.kernel\.colocated\.memory\.per_gpu\.kv_pool_bytes",
    ):
        pool_memory_from_result(broken)


def test_pool_memory_from_result_skips_the_cluster_section_and_empty_pools():
    result = {
        "reports": {
            "kernel": {
                "colocated": {"memory": _memory_block()},
                # The cluster section carries run-wide figures and no pool
                # memory; a role without a memory block has none either.
                "cluster": {"whole_run": {"tokens_per_sec": 500.0}},
                "prefill": {"metrics": {}},
            },
        },
    }

    pools = pool_memory_from_result(result)

    assert [pool.role for pool in pools] == ["colocated"]


def test_pool_memory_from_result_is_empty_when_the_build_reports_none():
    assert pool_memory_from_result({}) == ()
    assert pool_memory_from_result({"reports": {"kernel": {"cluster": {}}}}) == ()


def _memory_input(**overrides) -> blis_service.MemoryInput:
    values = {
        "model_path": "Qwen/Qwen3-32B",
        "system": "h100_sxm",
        "backend": "vllm",
        "backend_version": None,
        "max_num_tokens": 8192,
        "max_batch_size": 128,
        "memory_fraction_kind": "of_total",
        "memory_fraction_value": 0.9,
        "tp": 1,
        "pp": 1,
        "dp": 1,
        "moe_tp_size": None,
        "moe_ep_size": None,
        "gemm_quant_mode": None,
        "moe_quant_mode": None,
        "kvcache_quant_mode": None,
    }
    values.update(overrides)
    return blis_service.MemoryInput(**values)


def test_memory_refuses_a_fraction_basis_blis_cannot_size():
    with pytest.raises(BlisUnsupportedRequest, match="no BLIS equivalent"):
        blis_service.memory(_memory_input(memory_fraction_kind="of_free"))


def test_memory_refuses_options_blis_cannot_represent():
    with pytest.raises(BlisUnsupportedRequest, match="fmha_quant_mode"):
        blis_service.memory(_memory_input(unsupported_options=("fmha_quant_mode",)))


def test_memory_sizes_the_pool_from_the_request_and_names_the_modeled_release(
    monkeypatch, catalog,
):
    _resolving(
        monkeypatch,
        catalog,
        "/opt/blis",
        (
            BlisEngine(
                kind="vllm",
                modeled_version="0.31.0",
                modeled_commit=None,
                build_version="0.34.0+0fda86a35419",
                roles=("colocated",),
            ),
        ),
    )
    captured: dict = {}

    def mock_run(_runtime, run_request, *, timeout_seconds):
        scenario_directory = Path(run_request.scenario_directory)
        captured["request"] = run_request
        captured["documents"] = list(
            yaml.safe_load_all((scenario_directory / run_request.scenario).read_text())
        )
        return _memory_result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    outcome = blis_service.memory(_memory_input(tp=2, max_num_tokens=8192, max_batch_size=128))

    _scenario, deployment = captured["documents"]
    engine = deployment["pools"][0]["engine"]
    # The request's own window, batch and memory fraction, not a default.
    assert engine["max_model_len"] == 8192
    assert engine["max_num_seqs"] == 128
    assert engine["gpu_memory_utilization"] == 0.9
    assert deployment["pools"][0]["parallel"]["tp"] == 2
    # The block is fixed when the engine is constructed, so the smallest run
    # emits it: placeholders for the workload lengths, one request at rate 1.
    assert captured["request"].scenario.endswith(".yaml")
    assert captured["request"].rate == 1.0
    assert captured["request"].num_requests == 1
    assert captured["request"].concurrency is None
    assert outcome.pool.kv.bytes_per_rank == 58_869_153_792
    # The modelled release is the kind's own, never the build snapshot.
    assert outcome.provenance["engine_version"] == "0.31.0"
    assert outcome.provenance["simulator"] == "blis"
    assert outcome.provenance["resolved_model"] == "qwen3-32b"
    assert outcome.warnings == []


def test_memory_leaves_an_unstated_fraction_to_the_engine(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    captured: dict = {}

    def mock_run(_runtime, run_request, *, timeout_seconds):
        scenario_directory = Path(run_request.scenario_directory)
        captured["documents"] = list(
            yaml.safe_load_all((scenario_directory / run_request.scenario).read_text())
        )
        return _memory_result()

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    blis_service.memory(_memory_input(memory_fraction_value=None))

    _scenario, deployment = captured["documents"]
    # A caller that states no fraction gets the engine's own default, so the
    # generated document must not pin one.
    assert "gpu_memory_utilization" not in deployment["pools"][0]["engine"]


def test_memory_warns_when_a_supplied_model_config_was_not_applied(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _memory_result(),
    )

    outcome = blis_service.memory(_memory_input(model_config_provided=True))

    assert outcome.warnings == [
        (
            "The selected simulator used its resolved catalog model; "
            "the supplied model_config was not applied."
        )
    ]


def test_memory_refuses_a_report_for_more_than_one_pool(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    result = _memory_result(pools=[_memory_block(), _memory_block(role="decode")])
    monkeypatch.setattr(blis_service, "run_blis", lambda *_args, **_kwargs: result)

    with pytest.raises(BlisExecutionError, match="2 memory pools for a single-pool"):
        blis_service.memory(_memory_input())


def test_memory_captures_the_command_that_produced_the_report(monkeypatch, catalog):
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _memory_result(),
    )
    recorder = ReplayRecorder(
        endpoint="/memory",
        simulator="blis",
        execution="subprocess",
        versions={},
        model_path="Qwen/Qwen3-32B",
    )

    with capture_into(recorder):
        blis_service.memory(_memory_input())

    record = recorder.build()
    assert record is not None
    invocation = record.invocations[0]
    assert invocation.label == "Memory report"
    # The captured command is the run that reported the block, not a separate
    # memory subcommand.
    assert "run" in invocation.command
    assert "memory" not in invocation.command
    assert "$BLIS_BINARY" in invocation.command
    # The run reads the scenario and the router configuration that scenario
    # names, so both are captured beside the command that read them.
    paths = [file.path for file in invocation.files]
    assert len(paths) == 2, paths
    scenario_path = next(path for path in paths if path.startswith("configiq-"))
    assert scenario_path.endswith(".yaml")
    assert "router/guides/optimized-baseline.yaml" in paths


# ─── recommend memory ────────────────────────────────────────────────────────


def _recommend_runtime(monkeypatch, catalog, *, gpus_per_node: int = 4) -> None:
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": gpus_per_node}},
    )


def _recommend_input(**overrides) -> blis_service.RecommendInput:
    values = {
        "model_path": "Qwen/Qwen3-32B",
        "system": "h100_sxm",
        "backend": "vllm",
        "backend_version": None,
        "isl": 2048,
        "osl": 128,
        "concurrency": 8,
        "request_rate": None,
        "ttft": 1000,
        "tpot": 30,
        "request_latency": None,
        "prefix": 0,
        "min_candidate_gpus": 1,
        "max_candidate_gpus": 4,
        "top_n": 5,
        "search_budget_seconds": 60,
    }
    values.update(overrides)
    return blis_service.RecommendInput(**values)


def test_recommend_reports_pool_memory_for_an_aggregate_candidate(monkeypatch, catalog):
    _recommend_runtime(monkeypatch, catalog)
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _with_pool_memory(_result()),
    )

    result = blis_service.recommend(_recommend_input(include_memory=True))

    config = result.configs[0]
    assert config["mode"] == "agg"
    assert config["memory_breakdown"] == {
        "weights_bytes": 16_059_990_016,
        "activations_bytes": 738_197_504,
        "runtime_overhead_bytes": 858_783_744,
        "comm_overhead_bytes": 0,
        "kv_cache_bytes": 58_869_153_792,
    }
    assert config["memory"] == pytest.approx(
        (17_656_971_264 + 58_869_153_792) / (1024 ** 3)
    )


def test_recommend_omits_pool_memory_unless_include_memory_is_set(monkeypatch, catalog):
    _recommend_runtime(monkeypatch, catalog)
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _with_pool_memory(_result()),
    )

    result = blis_service.recommend(_recommend_input())

    config = result.configs[0]
    assert "memory_breakdown" not in config
    assert "memory" not in config


def test_recommend_reports_each_worker_memory_for_a_disaggregated_candidate(monkeypatch, catalog):
    _recommend_runtime(monkeypatch, catalog)

    def mock_run(_runtime, run_request, *, timeout_seconds):
        if run_request.prefill_instances:
            return _with_pool_memory(
                _result(),
                pools=[
                    _memory_block(role="prefill", kv_bytes_per_rank=10 * 1024 ** 3),
                    _memory_block(role="decode", kv_bytes_per_rank=20 * 1024 ** 3),
                ],
            )
        return _with_pool_memory(_result())

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(_recommend_input(
        max_candidate_gpus=8,
        top_n=20,
        fabric="ib-400g",
        mode="disagg",
        include_memory=True,
    ))

    disagg = next(config for config in result.configs if config["mode"] == "disagg")
    prefill = disagg["prefill_config"]
    decode = disagg["decode_config"]
    assert prefill["memory_breakdown"]["kv_cache_bytes"] == 10 * 1024 ** 3
    assert decode["memory_breakdown"]["kv_cache_bytes"] == 20 * 1024 ** 3
    assert prefill["memory_gb"] == pytest.approx(
        (17_656_971_264 + 10 * 1024 ** 3) / (1024 ** 3)
    )
    assert decode["memory_gb"] == pytest.approx(
        (17_656_971_264 + 20 * 1024 ** 3) / (1024 ** 3)
    )
    # The headline figure is the larger per-GPU peak of the two pools.
    assert disagg["memory"] == decode["memory_gb"]


def test_recommend_capacity_reports_the_memory_the_probe_ran(monkeypatch, catalog):
    _recommend_runtime(monkeypatch, catalog)
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _with_pool_memory(_result(kv_capacity=10_000)),
    )

    result = blis_service.recommend(_capacity_input(include_memory=True))

    config = result.configs[0]
    assert config["mode"] == "agg"
    assert config["memory_breakdown"]["kv_cache_bytes"] == 58_869_153_792
    assert config["memory"] == pytest.approx(
        (17_656_971_264 + 58_869_153_792) / (1024 ** 3)
    )


def test_recommend_pareto_reports_pool_memory_on_each_config(monkeypatch, catalog):
    _recommend_runtime(monkeypatch, catalog, gpus_per_node=2)
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1])

    def mock_run(_runtime, _run_request, *, timeout_seconds):
        return _with_pool_memory(
            _result(completed=1, tok_s=100.0, ttft=50.0, itl=10.0)
        )

    monkeypatch.setattr(blis_service, "run_blis", mock_run)

    result = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=2,
        pareto=True,
        ttft=1000.0,
        tpot=30.0,
        strict_sla=True,
        include_memory=True,
    ))

    assert result.configs
    for config in result.configs:
        assert config["memory_breakdown"]["kv_cache_bytes"] == 58_869_153_792
        assert config["memory"] == pytest.approx(
            (17_656_971_264 + 58_869_153_792) / (1024 ** 3)
        )
def _assert_field(field: dict, value, source: str = "evaluated") -> None:
    assert field == {"value": value, "source": source}


def test_recommend_without_the_engine_extra_omits_it(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(
        blis_service, "run_blis", lambda *_args, **_kwargs: _result(completed=4)
    )

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=1,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=4,
        top_n=1,
        search_budget_seconds=60,
    ))

    assert "engine" not in result.configs[0]


def test_recommend_reports_the_engine_limits_it_evaluated(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(
        blis_service, "run_blis", lambda *_args, **_kwargs: _result(completed=4)
    )

    result = blis_service.recommend(blis_service.RecommendInput(
        model_path="Qwen/Qwen3-32B",
        system="h100_sxm",
        backend="vllm",
        backend_version=None,
        isl=2048,
        osl=128,
        concurrency=1,
        request_rate=None,
        ttft=1000,
        tpot=30,
        request_latency=None,
        prefix=0,
        min_candidate_gpus=1,
        max_candidate_gpus=4,
        top_n=1,
        search_budget_seconds=60,
        include_engine=True,
    ))

    engine = result.configs[0]["engine"]
    assert engine["mode"] == "agg"
    assert engine["backend"] == "vllm"
    assert engine["backend_version"] == "0.31.0"
    agg = engine["agg"]
    # Values the scenario states are evaluated. A setting the scenario leaves
    # out is the pinned engine's default, with no value invented here.
    _assert_field(agg["replicas"], 1)
    _assert_field(agg["tensor_parallel_size"], 1)
    _assert_field(agg["max_model_len"], 40960)
    _assert_field(agg["max_num_seqs"], 1)
    _assert_field(agg["max_num_batched_tokens"], 8192)
    _assert_field(agg["block_size"], 16)
    _assert_field(agg["gpu_memory_utilization"], None, "backend-default")
    _assert_field(agg["enable_prefix_caching"], None, "backend-default")
    _assert_field(agg["enable_chunked_prefill"], None, "not-modeled")


def test_recommend_demand_reports_the_pd_engine_pools(monkeypatch, catalog):
    _patch_demand_runtime(monkeypatch, catalog)
    request = _demand_recommend_input()
    result = blis_service.recommend(blis_service.RecommendInput(
        **{**request.__dict__, "fabric": "ib-400g", "mode": "disagg", "include_engine": True}
    ))

    engine = result.configs[0]["engine"]
    assert engine["mode"] == "disagg"
    assert engine["backend_version"] == "0.31.0"
    # The pool's admission cap is the run's request slice, not the concurrency
    # the open-loop replay happened to observe.
    _assert_field(engine["prefill"]["max_num_seqs"], 50)
    _assert_field(engine["decode"]["max_num_seqs"], 50)
    assert engine["prefill"]["replicas"]["value"] == result.configs[0]["prefill_config"]["num_workers"]
    assert engine["decode"]["replicas"]["value"] == result.configs[0]["decode_config"]["num_workers"]
    # Each pool names its own parallelism rather than the aggregate topology.
    assert engine["prefill"]["tensor_parallel_size"]["value"] == result.configs[0]["prefill_config"]["tp"]
    assert engine["decode"]["tensor_parallel_size"]["value"] == result.configs[0]["decode_config"]["tp"]


def test_recommend_capacity_reports_the_target_concurrency_as_requested(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 4}},
    )
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda *_args, **_kwargs: _result(kv_capacity=10_000),
    )

    result = blis_service.recommend(_capacity_input(include_engine=True))

    engine = result.configs[0]["engine"]
    assert engine["mode"] == "agg"
    agg = engine["agg"]
    # The probe ran one request; the answer sizes for the target. Each replica
    # admits its share of the caller's concurrency, not the whole target.
    _assert_field(agg["replicas"], result.capacity.replicas)
    _assert_field(
        agg["max_num_seqs"],
        max(1, math.ceil(result.capacity.target_concurrency / result.capacity.replicas)),
        "requested",
    )
    _assert_field(agg["tensor_parallel_size"], result.configs[0]["tp"])
    # The window is the per-sequence context capacity was sized for, not the
    # model's larger native window, so one replica can hold it.
    _assert_field(agg["max_model_len"], result.capacity.context_per_sequence_tokens)
    assert result.capacity.context_per_sequence_tokens == 2048 + 128


def test_recommend_pareto_reports_the_engine_of_each_candidate(monkeypatch, catalog):
    runtime = BlisRuntime("/opt/blis")
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_args, **_kwargs: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: runtime)
    monkeypatch.setattr(
        blis_service,
        "load_system_spec",
        lambda _system: {"node": {"num_gpus_per_node": 2}},
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: [1, 8])
    monkeypatch.setattr(
        blis_service,
        "run_blis",
        lambda _runtime, run_request, *, timeout_seconds: _result(
            completed=run_request.concurrency,
            tok_s=100.0 * run_request.concurrency,
            ttft=50.0,
            itl=10.0,
        ),
    )

    result = blis_service.recommend(_capacity_input(
        capacity=False,
        concurrency=None,
        max_candidate_gpus=2,
        pareto=True,
        ttft=1000.0,
        tpot=30.0,
        strict_sla=True,
        include_engine=True,
    ))

    assert len(result.candidates) == 4
    assert all(candidate["engine"] is not None for candidate in result.candidates)
    # `configs` is the top-N subset, in a different order from the ledger, so
    # each config's section is matched by value rather than by position.
    candidate_engines = [candidate["engine"] for candidate in result.candidates]
    for config in result.configs:
        engine = config["engine"]
        assert engine in candidate_engines
        # Each row reports the concurrency its own run held.
        _assert_field(engine["agg"]["max_num_seqs"], config["concurrency"])
        _assert_field(engine["agg"]["tensor_parallel_size"], config["tp"])
