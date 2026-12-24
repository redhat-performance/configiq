# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""``POST /memory`` sized from one role of an evaluated engine section."""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from tools.api_service import app as app_module
from tools.api_service.app import app
from tools.api_service.blis.errors import BlisUnsupportedRequest
from tools.api_service.engine_memory import (
    EngineMemoryError,
    read_role,
    resolve_role,
)
from tools.api_service.engine_models import EngineSection

client = TestClient(app)

KV_RESULT = {
    "total_gpu_capacity_bytes": 151_397_597_184,
    "total_kv_size_bytes": 98_507_266_457,
    "kv_size_per_token_bytes": 131_072,
    "total_kv_size_tokens": 751_550,
    "source": "native",
    "memory_breakdown": {
        "weights_bytes": 32_761_446_400,
        "activations_bytes": 532_480_000,
        "runtime_overhead_bytes": 3_758_096_384,
        "comm_overhead_bytes": 358_612_992,
    },
    "tolerance_adjusted": None,
}


def _field(value: Any, source: str = "evaluated") -> dict[str, Any]:
    return {"value": value, "source": source}


def _role(**overrides: Any) -> dict[str, Any]:
    role = {
        "replicas": _field(1),
        "tensor_parallel_size": _field(2),
        "pipeline_parallel_size": _field(1),
        "data_parallel_size": _field(1),
        "context_parallel_size": _field(1),
        "decode_context_parallel_size": _field(1),
        "moe_tensor_parallel_size": _field(2),
        "moe_expert_parallel_size": _field(1),
        "max_model_len": _field(4096),
        "max_num_seqs": _field(64),
        "max_num_batched_tokens": _field(8192),
        "block_size": _field(16),
        "gpu_memory_utilization": _field(0.85),
        "enable_prefix_caching": _field(True),
        "enable_chunked_prefill": _field(None, "not-modeled"),
        "kv_cache_dtype": _field(None, "backend-default"),
        "quantization": _field(None, "backend-default"),
    }
    role.update(overrides)
    return role


def _engine(mode: str = "agg", **overrides: Any) -> dict[str, Any]:
    engine: dict[str, Any] = {
        "model": "Qwen/Qwen3-32B",
        "backend": "vllm",
        "backend_version": "0.24.0",
        "mode": mode,
    }
    if mode == "agg":
        engine["agg"] = _role(**overrides)
    else:
        engine["prefill"] = _role(**overrides)
        engine["decode"] = _role(tensor_parallel_size=_field(4), max_num_seqs=_field(16))
    return engine


def _body(engine: dict[str, Any] | None = None, **extra: Any) -> dict[str, Any]:
    return {
        "model_path": "Qwen/Qwen3-32B",
        "system": "h200_sxm",
        "engine": engine if engine is not None else _engine(),
        **extra,
    }


class TestEngineRoleReading:
    def test_reads_the_limits_that_decide_a_pool(self):
        section = EngineSection.model_validate(_engine(
            quantization=_field("fp8"),
            kv_cache_dtype=_field("fp8_e4m3"),
        ))

        inputs = read_role(section, resolve_role(section, None))

        assert inputs.role == "agg"
        assert (inputs.tp_size, inputs.pp_size, inputs.attention_dp_size) == (2, 1, 1)
        assert (inputs.moe_tp_size, inputs.moe_ep_size) == (2, 1)
        assert (inputs.gemm_quant_mode, inputs.kvcache_quant_mode) == ("fp8", "fp8_e4m3")
        assert inputs.max_num_seqs == 64
        assert inputs.max_model_len == 4096
        assert inputs.memory_fraction == 0.85

    def test_a_dtype_that_means_no_override_reads_as_none(self):
        section = EngineSection.model_validate(_engine(
            quantization=_field("half"),
            kv_cache_dtype=_field("auto"),
        ))

        inputs = read_role(section, "agg")

        assert inputs.gemm_quant_mode is None
        assert inputs.kvcache_quant_mode is None

    def test_an_unmodeled_axis_is_a_pool_without_that_axis(self):
        section = EngineSection.model_validate(_engine(
            pipeline_parallel_size=_field(None, "not-modeled"),
            data_parallel_size=_field(None, "not-modeled"),
        ))

        inputs = read_role(section, "agg")

        assert (inputs.pp_size, inputs.attention_dp_size) == (1, 1)

    def test_one_moe_width_is_not_forwarded_beside_a_guessed_partner(self):
        section = EngineSection.model_validate(_engine(
            moe_expert_parallel_size=_field(None, "not-modeled"),
        ))

        inputs = read_role(section, "agg")

        assert (inputs.moe_tp_size, inputs.moe_ep_size) == (None, None)

    @pytest.mark.parametrize("name", ["tensor_parallel_size", "max_num_seqs"])
    def test_a_limit_the_estimate_cannot_do_without_is_refused(self, name):
        section = EngineSection.model_validate(_engine(**{name: _field(None, "not-modeled")}))

        with pytest.raises(EngineMemoryError, match=name):
            read_role(section, "agg")

    def test_a_disaggregated_section_needs_a_role(self):
        section = EngineSection.model_validate(_engine("disagg"))

        with pytest.raises(EngineMemoryError, match="name which one"):
            resolve_role(section, None)
        assert resolve_role(section, "decode") == "decode"

    def test_a_disaggregated_section_with_one_pool_still_needs_a_role(self):
        engine = _engine("disagg")
        engine["decode"] = None
        section = EngineSection.model_validate(engine)

        with pytest.raises(EngineMemoryError, match="name which one"):
            resolve_role(section, None)
        assert resolve_role(section, "prefill") == "prefill"

    def test_a_role_the_section_does_not_report_is_refused(self):
        section = EngineSection.model_validate(_engine())

        with pytest.raises(EngineMemoryError, match="no 'decode' role"):
            resolve_role(section, "decode")


class TestMemoryFromEngine:
    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_sizes_the_pool_the_engine_evaluated(self, estimate):
        response = client.post("/memory", json=_body(
            _engine(quantization=_field("fp8")),
            isl=1000,
            osl=200,
        ))

        assert response.status_code == 200
        kwargs = estimate.call_args.kwargs
        assert kwargs["tp_size"] == 2
        assert kwargs["pp_size"] == 1
        assert kwargs["max_batch_size"] == 64
        assert kwargs["max_num_tokens"] == 4096
        assert kwargs["memory_fraction_value"] == 0.85
        assert kwargs["backend_version"] == "0.24.0"
        assert kwargs["gemm_quant_mode"] == "fp8"
        assert kwargs["kvcache_quant_mode"] is None
        body = response.json()
        assert body["simulator"] == "aisim"
        assert body["role"] == "agg"
        assert body["kv_per_request_bytes"] == 131_072 * 1200

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_each_disaggregated_role_is_sized_from_its_own_limits(self, estimate):
        engine = _engine("disagg")

        prefill = client.post("/memory", json=_body(engine, role="prefill"))
        decode = client.post("/memory", json=_body(engine, role="decode"))

        assert prefill.status_code == decode.status_code == 200
        assert prefill.json()["role"] == "prefill"
        assert decode.json()["role"] == "decode"
        sized = [call.kwargs for call in estimate.call_args_list]
        assert [(call["tp_size"], call["max_batch_size"]) for call in sized] == [(2, 64), (4, 16)]

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_context_window_the_engine_does_not_state_falls_back_to_the_workload(self, estimate):
        engine = _engine(max_model_len=_field(None, "not-modeled"))

        response = client.post("/memory", json=_body(engine, isl=1000, osl=200))

        assert response.status_code == 200
        assert estimate.call_args.kwargs["max_num_tokens"] == 1200

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_no_context_window_and_no_workload_is_refused(self, estimate):
        engine = _engine(max_model_len=_field(None, "not-modeled"))

        response = client.post("/memory", json=_body(engine))

        assert response.status_code == 422
        assert "served context is unknown" in response.json()["detail"]
        estimate.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_no_stated_fraction_applies_the_backends_documented_default(self, estimate):
        engine = _engine(gpu_memory_utilization=_field(None, "not-modeled"))

        with patch.object(app_module, "_backend_memory_fraction", return_value=0.9):
            response = client.post("/memory", json=_body(engine))

        assert response.status_code == 200
        assert estimate.call_args.kwargs["memory_fraction_value"] == 0.9

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_workload_is_optional_and_leaves_the_per_request_figure_unstated(self, _estimate):
        response = client.post("/memory", json=_body())

        assert response.status_code == 200
        assert response.json()["kv_per_request_bytes"] is None

    @pytest.mark.parametrize("field", ["isl", "osl"])
    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_one_half_of_a_workload_is_refused(self, estimate, field):
        response = client.post("/memory", json=_body(**{field: 100}))

        assert response.status_code == 422
        estimate.assert_not_called()

    @pytest.mark.parametrize(
        "extra",
        [
            {"tp_size": 4},
            {"gemm_quant_mode": "fp8"},
            {"moe_quant_mode": "fp8"},
            {"fmha_quant_mode": "fp8"},
            {"comm_quant_mode": "fp8"},
            {"tolerance_fraction": 0.1},
            {"memory_fraction_value": 0.5},
            {"backend": "sglang"},
        ],
    )
    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_sizing_field_beside_the_engine_is_refused(self, estimate, extra):
        response = client.post("/memory", json=_body(**extra))

        assert response.status_code == 422
        assert "engine supplies" in str(response.json()["detail"])
        estimate.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_role_without_an_engine_is_refused(self, estimate):
        response = client.post("/memory", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "role": "decode",
        })

        assert response.status_code == 422
        estimate.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_model_other_than_the_sections_is_refused(self, estimate):
        body = _body()
        body["model_path"] = "Qwen/Qwen3-8B"

        response = client.post("/memory", json=body)

        assert response.status_code == 422
        assert "engine section's model" in response.json()["detail"]
        estimate.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_disaggregated_section_without_a_role_is_refused(self, estimate):
        response = client.post("/memory", json=_body(_engine("disagg")))

        assert response.status_code == 422
        assert "name which one" in response.json()["detail"]
        estimate.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT)
    def test_a_request_without_an_engine_is_unchanged(self, estimate):
        response = client.post("/memory", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "tp_size": 4,
        })

        assert response.status_code == 200
        assert estimate.call_args.kwargs["tp_size"] == 4
        assert response.json()["role"] is None
        assert response.json()["kv_per_request_bytes"] is None

    def test_the_engine_section_is_not_mutated_for_the_caller(self):
        engine = _engine()
        snapshot = deepcopy(engine)
        with patch("tools.api_service.app.estimate_kv_cache", return_value=KV_RESULT):
            client.post("/memory", json=_body(engine))

        assert engine == snapshot


def _blis_pool():
    from tests.unit.tools.test_blis_api import _pool_memory

    return _pool_memory()


class TestBlisMemoryFromEngine:
    def _outcome(self):
        return SimpleNamespace(
            pool=_blis_pool(),
            provenance={"simulator": "blis", "engine_version": "0.31.0"},
            warnings=[],
        )

    def test_forwards_the_engine_limits_and_keeps_the_engines_own_fraction_default(self):
        engine = _engine(gpu_memory_utilization=_field(None, "backend-default"))

        with patch("tools.api_service.app.blis_memory", return_value=self._outcome()) as run:
            response = client.post("/memory", json=_body(engine, simulator="blis", isl=1000, osl=200))

        assert response.status_code == 200
        request = run.call_args.args[0]
        assert (request.tp, request.pp, request.dp) == (2, 1, 1)
        assert request.max_batch_size == 64
        assert request.max_num_tokens == 4096
        assert request.memory_fraction_kind == "of_total"
        assert request.memory_fraction_value is None
        body = response.json()
        assert body["simulator"] == "blis"
        assert body["role"] == "agg"
        per_token = body["kv_size_per_token_bytes"]
        assert body["kv_per_request_bytes"] == per_token * 1200

    @pytest.mark.parametrize(
        ("reported", "sent"),
        [("bfloat16", "bf16"), ("float16", "fp16"), ("fp8_e4m3", "fp8_e4m3"), ("bf16", "bf16")],
    )
    def test_the_engines_own_kv_dtype_name_is_sent_as_the_api_spelling(self, reported, sent):
        engine = _engine(kv_cache_dtype=_field(reported))

        with patch("tools.api_service.app.blis_memory", return_value=self._outcome()) as run:
            response = client.post("/memory", json=_body(engine, simulator="blis"))

        assert response.status_code == 200
        assert run.call_args.args[0].kvcache_quant_mode == sent

    def test_the_engines_own_weight_quantization_name_is_sent_as_the_api_spelling(self):
        engine = _engine(quantization=_field("modelopt_fp4"))

        with patch("tools.api_service.app.blis_memory", return_value=self._outcome()) as run:
            client.post("/memory", json=_body(engine, simulator="blis"))

        assert run.call_args.args[0].gemm_quant_mode == "nvfp4"

    def test_a_name_the_api_also_takes_is_left_alone(self):
        engine = _engine(quantization=_field("fp8"))

        with patch("tools.api_service.app.blis_memory", return_value=self._outcome()) as run:
            client.post("/memory", json=_body(engine, simulator="blis"))

        assert run.call_args.args[0].gemm_quant_mode == "fp8"

    def test_an_unsupported_request_is_refused_with_no_fallback(self):
        with patch(
            "tools.api_service.app.blis_memory",
            side_effect=BlisUnsupportedRequest("BLIS cannot represent this pool"),
        ):
            response = client.post("/memory", json=_body(simulator="blis"))

        assert response.status_code == 422
        assert "BLIS cannot represent this pool" in response.json()["detail"]

