# SPDX-FileCopyrightText: Copyright (c) 2025-2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for the REST API service (tools/api_service/app.py).

These tests mock the SDK functions to test API layer logic without
requiring the Rust native extension or performance databases.
"""

from __future__ import annotations

import itertools
import json
import sys
import threading
import time
import types
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from configiq.systems import load_device_names_from_perf_data, supported_systems
from fastapi import HTTPException
from fastapi.testclient import TestClient

from aisim_core.sdk.errors import InsufficientMemoryError, KVCacheCapacityError
from tools.api_service import app as app_module
from tools.api_service.app import MemoryBreakdown, app
from tools.api_service.blis import runtime as blis_runtime

client = TestClient(app)


def _sdk_available() -> bool:
    try:
        from aisim_core.sdk.common import SupportedSystems
        return len(SupportedSystems) > 0
    except Exception:
        return False


@pytest.fixture(autouse=True)
def _default_fit_floor(monkeypatch):
    """Keep API-flow tests independent of model files and KV preflight.

    The service starts a min-GPU search at the model's fit floor by enumerating
    KV-feasible shapes. Tests that exercise the request/response contract only
    need a deterministic floor; discovery and ceiling policy have dedicated
    tests that override this patch.
    """
    monkeypatch.setattr(
        app_module,
        "_capacity_shapes",
        lambda *args, **kwargs: [_capacity_shape(tp=1)],
    )


# ─── Fixtures ────────────────────────────────────────────────────────────────

VALID_RECOMMEND_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "target_concurrency": 32,
    "isl": 4000,
    "osl": 1000,
    "ttft": 2000.0,
    "tpot": 30.0,
    "backend": "vllm",
    "database_mode": "HYBRID",
    "top_n": 2,
}

VALID_MEMORY_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "backend": "vllm",
    "backend_version": "0.24.0",
    "max_num_tokens": 8192,
    "max_batch_size": 128,
    "tp_size": 2,
    "pp_size": 1,
    "memory_fraction_kind": "of_total",
    "memory_fraction_value": 0.9,
}

MOCK_KV_CACHE_RESULT = {
    "total_gpu_capacity_bytes": 151397597184,
    "total_kv_size_bytes": 98507266457,
    "kv_size_per_token_bytes": 131072,
    "total_kv_size_tokens": 751550,
    "source": "native",
    "memory_breakdown": {
        "weights_bytes": 32761446400,
        "activations_bytes": 532480000,
        "runtime_overhead_bytes": 3758096384,
        "comm_overhead_bytes": 358612992,
    },
    "tolerance_adjusted": None,
}

MOCK_SYSTEM_SPEC = {
    "gpu": {
        "mem_bw": 4800000000000,
        "mem_capacity": 151397597184,
        "bfloat16_tc_flops": 989000000000000,
        "fp8_tc_flops": 1978000000000000,
        "power": 700,
        "sm_version": 90,
    },
    "node": {
        "num_gpus_per_node": 8,
    },
}


@dataclass
class MockCandidate:
    candidate_id: str = "candidate-000001"
    used_gpus: int = 2
    metrics: dict = field(default_factory=lambda: {
        "ttft_ms": 471.378,
        "tpot_ms": 28.118,
        "output_throughput_tok_s": 1678.925,
        "output_throughput_tok_s_per_gpu": 839.462,
        # A default target-concurrency request must be measurable: Little's law
        # at 16 req/s over a 2 s end-to-end latency is the 32 users the body
        # asks for.
        "mean_e2e_latency_ms": 2000.0,
        "request_throughput_rps": 16.0,
    })
    prediction_config: dict = field(default_factory=lambda: {
        "engine": {
            "model": "Qwen/Qwen3-32B", "hardware": "h200_sxm",
            # A literal the SDK still queries: the recommend path hands this
            # to the real KV-cache estimator, which refuses a version outside
            # the system's slots. Keep it on the current slot.
            "backend": "vllm", "backend_version": "0.32.0", "mode": "aggregated",
            "workers": {"aggregated": {
                "parallelism": {"tensor": 2, "pipeline": 1, "attention_data": 1, "replicas": 1},
                "scheduler": {"max_sequences": 48},
            }},
        },
    })
    provenance: object = field(
        default_factory=lambda: types.SimpleNamespace(topology={}, performance_data=[])
    )


@dataclass
class MockRecommendationResult:
    selected_candidates: list[MockCandidate] = field(default_factory=lambda: [MockCandidate()])


def make_mock_recommendation_result(candidates=None):
    return MockRecommendationResult(selected_candidates=candidates or [MockCandidate()])


#: Request shape for a throughput-demand run: no latency bound, an offered
#: arrival rate instead of closed-loop concurrency.
VALID_DEMAND_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "isl": 2048,
    "osl": 128,
    "objective": "throughput_demand",
    "sla_mode": "none",
    "target_request_rate": 10.0,
    "backend": "vllm",
}

#: Request shape for a concurrency-capacity run: a residency target, no SLA.
VALID_CAPACITY_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "isl": 2048,
    "osl": 128,
    "objective": "concurrency_capacity",
    "sla_mode": "none",
    "target_concurrency": 32,
    "backend": "vllm",
}


@dataclass
class MockLedgerProvenance:
    topology: dict = field(default_factory=lambda: {
        "deployment_mode": "agg",
        "tp": 2,
        "pp": 1,
        "attention_dp": 1,
        "replicas": 1,
    })


@dataclass
class MockLedgerCandidate:
    """A candidate as it appears in the SDK result ledger (not `selected_candidates`).

    The demand path reads `status`, `used_gpus`, `metrics`, `candidate_id`, and
    `provenance.topology` from every evaluated record, then converts only the
    winner into a RecommendConfig.
    """

    candidate_id: str = "candidate-000001"
    used_gpus: int = 2
    status: str = "feasible"
    metrics: dict = field(default_factory=dict)
    provenance: MockLedgerProvenance = field(default_factory=MockLedgerProvenance)
    #: The prediction config the record was measured with, when the ledger
    #: keeps one; `include=engine` reads its limits.
    prediction_config: dict | None = None


@dataclass
class MockRecommendationCounts:
    evaluated: int = 2
    feasible: int = 2
    timed_out: int = 0


@dataclass
class MockRecommendationProvenance:
    run_id: str = "run-test-1"


@dataclass
class MockLedgerRecommendationResult:
    candidates: list[MockLedgerCandidate] = field(default_factory=list)
    counts: MockRecommendationCounts | None = None
    provenance: MockRecommendationProvenance | None = None

    @property
    def selected_candidates(self) -> list[MockLedgerCandidate]:
        return self.candidates[:1]


@dataclass
class MockPredictionResult:
    summary: dict = field(default_factory=lambda: {
        "ttft_ms": 471.378, "tpot_ms": 28.118,
        "output_throughput_tok_s": 1678.925,
        "output_throughput_tok_s_per_gpu": 839.462,
    })
    native: dict = field(default_factory=lambda: {"summary": {}})


# ─── /recommend tests ────────────────────────────────────────────────────────


class TestRecommend:

    def test_recommendation_search_is_bounded(self, monkeypatch):
        monkeypatch.delenv("AISIMULATORS_MAX_CANDIDATE_GPUS", raising=False)
        request = app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)
        config = app_module._aisimulate_recommendation_config(request)

        assert config.optimization.constraints.max_candidate_gpus == 1024
        # A windowless config uses the full configured range, so the trial
        # budget is the escalation cap rather than one trial per GPU.
        assert config.optimizer.max_trials == 32

    def test_recommendation_search_budget_is_configurable(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "4096")
        request = app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)
        config = app_module._aisimulate_recommendation_config(request)

        assert config.optimization.constraints.max_candidate_gpus == 4096

    def test_aggregated_mode_searches_only_aggregated_candidates(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_RECOMMEND_BODY, "mode": "agg"}
        )
        config = app_module._aisimulate_recommendation_config(request, window=(4, 16))

        assert config.engine.mode.choices == ["aggregated"]
        assert "prefill" not in config.engine.workers
        assert "decode" not in config.engine.workers

    def test_pareto_rejects_a_serving_mode(self):
        # A Pareto sweep enumerates both deployment modes, so a mode would state
        # a narrowing the sweep does not apply. Reject it rather than ignore it.
        with pytest.raises(ValueError, match="does not accept mode"):
            app_module.RecommendRequest.model_validate(
                {**VALID_PARETO_BODY, "mode": "agg"}
            )

    def test_one_gpu_window_avoids_disaggregated_trials(self):
        body = {**VALID_RECOMMEND_BODY, "target_concurrency": 1}
        request = app_module.RecommendRequest.model_validate(body)
        config = app_module._aisimulate_recommendation_config(request, window=(1, 1))

        assert config.engine.mode.choices == ["aggregated"]
        assert config.optimizer.max_trials == 1
        assert config.optimizer.parallelism == 1
        assert config.optimizer.candidate_timeout_seconds == 30

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_success(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 200
        data = resp.json()
        assert "configs" in data
        assert "chosen_mode" in data
        assert data["chosen_mode"] == "agg"
        assert len(data["configs"]) >= 1

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_response_fields(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["tp"] == 2
        assert cfg["pp"] == 1
        assert cfg["dp"] == 1
        assert cfg["total_gpus_needed"] == 2
        assert cfg["replicas_needed"] == 1
        assert cfg["num_total_gpus"] == 2
        assert cfg["ttft"] == 471.378
        assert cfg["tpot"] == 28.118
        assert cfg["tokens_per_second"] == 1678.925
        assert cfg["tokens_per_second_per_gpu"] == 839.462
        assert cfg["memory"] is None
        assert cfg["model"] == "Qwen/Qwen3-32B"
        assert cfg["system"] == "h200_sxm"
        assert cfg["backend"] == "vllm"
        assert cfg["backend_version"] == "0.32.0"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_response_reports_the_concurrency_the_replay_filled(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        # Configured target 32; the mocked replay measures 16 req/s x 2 s.
        assert resp.json()["concurrency_target"] == {
            "requested": 32,
            "achieved": 32,
            "met": True,
        }

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_an_unmeasured_concurrency_is_not_reported_as_met(self, mock_recommend):
        candidate = MockCandidate(metrics={"ttft_ms": 471.378, "tpot_ms": 28.118})
        mock_recommend.return_value = make_mock_recommendation_result([candidate])

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        assert resp.json()["concurrency_target"] == {
            "requested": 32,
            "achieved": None,
            "met": None,
        }

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_response_derives_compatibility_metrics_from_engine_report(self, mock_recommend):
        # The engine runner reports canonical aggregate metrics rather than the
        # legacy REST names for concurrency and per-unit throughput.
        candidate = MockCandidate(
            used_gpus=1,
            metrics={
                "ttft_ms": 192.178766,
                "mean_tpot_ms": 8.88037,
                "mean_e2e_latency_ms": 1319.985776,
                "request_throughput_rps": 0.757584,
                "output_throughput_tok_s": 96.970742,
                "mean_output_token_throughput_per_user": 112.608,
            },
        )
        mock_recommend.return_value = make_mock_recommendation_result([candidate])

        body = {**VALID_RECOMMEND_BODY, "target_concurrency": 1, "isl": 2048, "osl": 128}
        resp = client.post("/recommend", json=body)

        assert resp.status_code == 200
        cfg = resp.json()["configs"][0]
        assert cfg["concurrency"] == 1
        assert cfg["request_rate"] == pytest.approx(0.757584)
        assert cfg["tokens_per_second_per_gpu"] == pytest.approx(96.970742)
        assert cfg["tokens_per_second_per_user"] == pytest.approx(112.608)

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_cluster_gpu_count_is_distinct_from_per_replica_count(self, mock_recommend):
        candidate = MockCandidate(
            used_gpus=8,
            metrics={
                "ttft_ms": 900.0,
                "tpot_ms": 25.0,
                "output_throughput_tok_s": 4000.0,
                "output_throughput_tok_s_per_gpu": 500.0,
            },
            prediction_config={"engine": {
                "model": "Qwen/Qwen3-8B", "hardware": "a100_sxm",
                "backend": "vllm", "backend_version": "0.24.0", "mode": "aggregated",
                "workers": {"aggregated": {
                    "parallelism": {
                        "tensor": 2, "pipeline": 1, "attention_data": 1,
                        "context": 1, "replicas": 4,
                    },
                    "scheduler": {"max_sequences": 256},
                }},
            }},
        )
        mock_recommend.return_value = make_mock_recommendation_result([candidate])

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        cfg = resp.json()["configs"][0]
        assert cfg["total_gpus_needed"] == 8
        assert cfg["replicas_needed"] == 4
        assert cfg["num_total_gpus"] == 2
        assert cfg["tokens_per_second"] == 4000.0

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_inclusive_tpot(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        body = {**VALID_RECOMMEND_BODY, "inclusive_tpot": True}
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 200
        cfg = resp.json()["configs"][0]
        expected = (471.378 + 28.118 * (1000 - 1)) / 1000
        assert cfg["tpot"] == pytest.approx(expected)
        assert cfg["ttft"] == pytest.approx(471.378)

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_inclusive_tpot_default_false(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.json()["configs"][0]["tpot"] == pytest.approx(28.118)

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_inclusive_tpot_preserves_missing_ttft(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result([
            MockCandidate(metrics={"tpot_ms": 28.118}),
        ])
        body = {**VALID_RECOMMEND_BODY, "inclusive_tpot": True}
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 200
        cfg = resp.json()["configs"][0]
        assert cfg["ttft"] is None
        assert cfg["tpot"] == pytest.approx(28.118)

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_inclusive_tpot_preserves_missing_tpot(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result([
            MockCandidate(metrics={"ttft_ms": 471.378}),
        ])
        body = {**VALID_RECOMMEND_BODY, "inclusive_tpot": True}
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 200
        assert resp.json()["configs"][0]["tpot"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_no_serving_config_by_default(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["serving_config"] is None
        assert cfg["memory_breakdown"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_include_config(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend?include=config", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["serving_config"] is not None
        assert cfg["serving_config"]["backend"] == "vllm"
        assert cfg["serving_config"]["tensor_parallel_size"] == 2
        assert cfg["serving_config"]["max_model_len"] == 5000
        assert cfg["memory_breakdown"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_include_memory(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend?include=memory", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["memory_breakdown"] is not None
        assert cfg["serving_config"] is None

    @patch("tools.api_service.app._build_memory_breakdown")
    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_include_memory_populates_peak_memory(self, mock_recommend, mock_breakdown):
        mock_recommend.return_value = make_mock_recommendation_result()
        mock_breakdown.return_value = MemoryBreakdown(
            weights_bytes=4 * 1024 ** 3,
            activations_bytes=1 * 1024 ** 3,
            runtime_overhead_bytes=512 * 1024 ** 2,
            comm_overhead_bytes=0,
            kv_cache_bytes=2 * 1024 ** 3,
        )

        resp = client.post("/recommend?include=memory", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        assert resp.json()["configs"][0]["memory"] == pytest.approx(7.5)

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_include_config_and_memory(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend?include=config,memory", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["serving_config"] is not None
        assert cfg["memory_breakdown"] is not None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_top_n_limits_results(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result(
            [MockCandidate() for _ in range(5)]
        )
        body = {**VALID_RECOMMEND_BODY, "top_n": 2}
        resp = client.post("/recommend", json=body)
        assert len(resp.json()["configs"]) == 2

    def test_requires_exactly_one_target(self):
        body = {**VALID_RECOMMEND_BODY}
        del body["target_concurrency"]
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 422

    def test_rejects_both_targets(self):
        body = {**VALID_RECOMMEND_BODY, "target_request_rate": 10}
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 422

    def test_accepts_target_request_rate(self):
        body = {**VALID_RECOMMEND_BODY}
        del body["target_concurrency"]
        body["target_request_rate"] = 10.0
        with patch("tools.api_service.app._run_aisimulate_recommendation") as mock:
            mock.return_value = make_mock_recommendation_result()
            resp = client.post("/recommend", json=body)
            assert resp.status_code == 200
            request = mock.call_args.args[0]
            assert request.target_request_rate == 10.0
            assert request.target_concurrency is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_passes_context_window_limits(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        body = {
            **VALID_RECOMMEND_BODY,
            "max_seq_len": 64000,
            "prefill_max_seq_len": 128000,
            "decode_max_seq_len": 64000,
        }
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 200
        request = mock_recommend.call_args.args[0]
        assert request.max_seq_len == 64000
        assert request.prefill_max_seq_len == 128000
        assert request.decode_max_seq_len == 64000

    def test_requires_model_path(self):
        body = {**VALID_RECOMMEND_BODY}
        del body["model_path"]
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 422

    def test_requires_system(self):
        body = {**VALID_RECOMMEND_BODY}
        del body["system"]
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 422

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_no_config_found_returns_422(self, mock_recommend):
        mock_recommend.return_value = MockRecommendationResult(selected_candidates=[])
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert "No GPU configuration" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_value_error_returns_422(self, mock_recommend):
        mock_recommend.side_effect = ValueError("bad input")
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert "bad input" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_wrapped_no_viable_parallel_config_returns_422(self, mock_recommend):
        mock_recommend.side_effect = RuntimeError(
            "NoViableParallelConfig: no deployment_mode has a viable parallel config"
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_wrapped_unsupported_combination_returns_422(self, mock_recommend):
        # The engine runner wraps the SDK's ValueError. A combination the
        # simulator cannot model is the caller's to fix, so it must not be
        # reported as a service failure.
        mock_recommend.side_effect = RuntimeError(
            "ValueError: unsupported model/backend/GPU for KV-cache estimation: "
            "model=Qwen/Qwen3-32B, backend=vllm, gpu_sku=h200_sxm"
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert "unsupported model/backend/GPU" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_no_viable_parallel_config_exception_returns_422(self, mock_recommend):
        class NoViableParallelConfig(Exception):
            pass

        mock_recommend.side_effect = NoViableParallelConfig(
            "no deployment_mode has a viable parallel config"
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        # The ladder exhausts every window and reports the range it searched,
        # rather than the last window's internal optimizer message.
        assert "No GPU configuration" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_insufficient_memory_returns_422_with_resource_code(self, mock_recommend):
        mock_recommend.side_effect = InsufficientMemoryError(
            "sweep_agg: no results — model does not fit in GPU memory for any "
            "parallel config. Try increasing --total-gpus."
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        body = resp.json()
        assert body["code"] == "INSUFFICIENT_MEMORY"
        assert body["gpu_retriable"] is True
        assert "does not fit in GPU memory" in body["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_a_model_config_missing_from_the_offline_cache_returns_422(self, mock_recommend):
        mock_recommend.side_effect = RuntimeError(
            "ModelFileMissingError: offline (AISIM_DATA_OFFLINE=1): example/model's config.json at "
            "revision 'main' has no pinned commit in the AISim data cache"
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert "Send it as model_config" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_kv_cache_capacity_returns_422_with_resource_code(self, mock_recommend):
        mock_recommend.side_effect = KVCacheCapacityError(
            "sweep_agg: no results — requested batch_size exceeds KV cache "
            "capacity for all configs."
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        body = resp.json()
        assert body["code"] == "KV_CACHE_CAPACITY"
        assert body["gpu_retriable"] is True
        assert "KV cache capacity" in body["detail"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_wrapped_resource_refusal_returns_422(self, mock_recommend):
        # The supervised worker re-raises an SDK refusal as a RuntimeError
        # whose message starts with the class name. It is still the caller's
        # answer, not a service failure.
        mock_recommend.side_effect = RuntimeError(
            "InsufficientMemoryError: sweep_agg: no results — model does not "
            "fit in GPU memory for any parallel config."
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert resp.json()["code"] == "INSUFFICIENT_MEMORY"
        assert resp.json()["detail"].startswith("sweep_agg:")

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_resource_refusal_without_class_name_returns_422(self, mock_recommend):
        # When every config fails, the sweep re-raises a generic RuntimeError
        # that carries only its own sentence. The refusal must stay a 422.
        mock_recommend.side_effect = RuntimeError(
            "sweep_agg: no results for any parallel configuration. Selected "
            "exception: sweep_agg: no results — model does not fit in GPU "
            "memory for any parallel config."
        )
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 422
        assert resp.json()["code"] == "INSUFFICIENT_MEMORY"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_unexpected_error_returns_500(self, mock_recommend):
        mock_recommend.side_effect = RuntimeError("internal failure")
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 500

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_defaults_applied(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        body = {
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "target_concurrency": 32,
            "ttft": 2000.0,
            "tpot": 30.0,
        }
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 200
        request = mock_recommend.call_args.args[0]
        assert request.backend == "vllm"
        assert request.isl == 4000
        assert request.osl == 1000
        assert request.ttft == 2000.0
        assert request.tpot == 30.0
        assert request.database_mode == "HYBRID"
        assert request.top_n == 5

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_null_fields_get_request_defaults(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        cfg = resp.json()["configs"][0]
        assert cfg["system"] == "h200_sxm"
        assert cfg["backend"] == "vllm"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_recommend_builds_memory_breakdown(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend?include=memory", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 200
        assert resp.json()["configs"][0]["memory_breakdown"] is not None

    @patch("tools.api_service.app._blis_recommend")
    def test_blis_recommendation_reports_an_enumerated_sweep(self, mock_blis):
        mock_blis.return_value = MagicMock(
            configs=[{"mode": "agg", "total_gpus_needed": 1}],
            search_summary={
                "candidate_configurations": 4,
                "evaluated_configurations": 3,
                "budget_exhausted": False,
                "effective_max_gpus": 4,
            },
            demand=None,
        )

        resp = client.post(
            "/recommend", json={**VALID_RECOMMEND_BODY, "simulator": "blis"}
        )

        assert resp.status_code == 200
        sweep = resp.json()["sweep"]
        assert sweep["algorithm"] == "enumerate"
        assert sweep["max_trials"] == 4
        assert sweep["evaluated"] == 3
        assert sweep["window_max_gpus"] == 4
        assert sweep["strict_sla"] is True

    @patch("tools.api_service.app._blis_recommend")
    def test_blis_recommendation_forwards_include_memory(self, mock_blis):
        mock_blis.return_value = MagicMock(
            configs=[{
                "mode": "agg",
                "total_gpus_needed": 1,
                "memory": 70.5,
                "memory_breakdown": {
                    "weights_bytes": 16_000,
                    "activations_bytes": 700,
                    "runtime_overhead_bytes": 800,
                    "comm_overhead_bytes": 0,
                    "kv_cache_bytes": 58_000,
                },
            }],
            search_summary={
                "candidate_configurations": 1,
                "evaluated_configurations": 1,
                "budget_exhausted": False,
                "effective_max_gpus": 1,
            },
            demand=None,
        )

        resp = client.post(
            "/recommend?include=memory",
            json={**VALID_RECOMMEND_BODY, "simulator": "blis"},
        )

        assert resp.status_code == 200
        assert mock_blis.call_args.kwargs["include_memory"] is True
        config = resp.json()["configs"][0]
        assert config["memory"] == 70.5
        assert config["memory_breakdown"]["kv_cache_bytes"] == 58_000

    @patch("tools.api_service.app._blis_recommend")
    def test_blis_recommendation_keeps_memory_off_by_default(self, mock_blis):
        mock_blis.return_value = MagicMock(
            configs=[{"mode": "agg", "total_gpus_needed": 1}],
            search_summary={
                "candidate_configurations": 1,
                "evaluated_configurations": 1,
                "budget_exhausted": False,
                "effective_max_gpus": 1,
            },
            demand=None,
        )

        resp = client.post(
            "/recommend", json={**VALID_RECOMMEND_BODY, "simulator": "blis"}
        )

        assert resp.status_code == 200
        assert mock_blis.call_args.kwargs["include_memory"] is False
        assert resp.json()["configs"][0].get("memory") is None
        assert resp.json()["configs"][0].get("memory_breakdown") is None


#: Parsed-config stand-ins the model-facts resolver classifies.
_DENSE_MODEL_CONFIG = {"architecture": "Qwen3ForCausalLM"}
_MOE_MODEL_CONFIG = {"architecture": "Qwen3MoeForCausalLM"}


def _raw_qwen_config() -> dict[str, Any]:
    """A complete raw Hugging Face config, as a caller supplies it."""
    from aisim_core.sdk.utils import get_model_config_from_model_path

    parsed = get_model_config_from_model_path("Qwen/Qwen3-32B")
    return json.loads(json.dumps(parsed["raw_config"]))


class TestModelInfoInclude:
    """`include=model_info` reports facts captured from the evaluated config."""

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_omitted_without_the_include(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()

        def refuse_to_resolve(path):  # pragma: no cover - must not run
            raise AssertionError("model facts must not be resolved without the include")

        with patch.object(app_module, "get_model_config_from_model_path", refuse_to_resolve):
            resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        assert resp.json()["model_info"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_a_bundled_model_is_classified_once_and_not_relooked_up(self, mock_recommend):
        """A second lookup returning a different config must not change the facts.

        The deployment's config for a bundled model id is a packaged file, so the
        capture describes exactly what the run evaluated. If the facts resolver
        ran again after evaluation, this getter's second answer would replace the
        captured one.
        """
        mock_recommend.return_value = make_mock_recommendation_result()
        paths: list[str] = []

        def getter(path):
            paths.append(path)
            return dict(_MOE_MODEL_CONFIG) if len(paths) == 1 else dict(_DENSE_MODEL_CONFIG)

        with patch.object(app_module, "get_model_config_from_model_path", getter):
            resp = client.post("/recommend?include=model_info", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200, resp.text
        assert resp.json()["model_info"] == {
            "model": "Qwen/Qwen3-32B",
            "available": True,
            "is_moe": True,
            "architecture": "Qwen3MoeForCausalLM",
            "source": "resolved",
            "reason": None,
        }
        assert paths == ["Qwen/Qwen3-32B"]
        # The evaluation was handed the same path the facts were classified from,
        # with the model id unchanged.
        assert mock_recommend.call_args.args[0].model_path == "Qwen/Qwen3-32B"
        assert mock_recommend.call_args.kwargs["effective_path"] == "Qwen/Qwen3-32B"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_a_supplied_config_is_evaluated_and_reported_from_one_snapshot(self, mock_recommend):
        """Evaluation and facts read the same supplied config, never the model id."""
        supplied = {
            "architectures": ["Qwen3MoeForCausalLM"],
            "num_experts": 128,
            "num_experts_per_tok": 8,
        }
        looked_up: list[str] = []
        evaluated: dict[str, Any] = {}
        classified_from: list[str] = []

        def getter(path):
            classified_from.append(path)
            if path == VALID_RECOMMEND_BODY["model_path"]:
                # What a second resolution of the id would return.
                looked_up.append(path)
                return dict(_DENSE_MODEL_CONFIG)
            raw = json.loads((Path(path) / "config.json").read_text())
            raw["architecture"] = (raw.get("architectures") or [None])[0]
            return raw

        def recommend(request, **kwargs):
            captured = kwargs.get("effective_path")
            evaluated["path"] = captured
            evaluated["config"] = json.loads((Path(captured) / "config.json").read_text())
            return make_mock_recommendation_result()

        mock_recommend.side_effect = recommend

        with patch.object(app_module, "get_model_config_from_model_path", getter):
            resp = client.post(
                "/recommend?include=model_info",
                json={**VALID_RECOMMEND_BODY, "model_config_data": supplied},
            )

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is True
        assert info["is_moe"] is True
        assert info["architecture"] == "Qwen3MoeForCausalLM"
        assert info["source"] == "supplied-config"
        # The simulator was handed the captured directory, holding exactly the
        # supplied config; the facts were classified from that same directory,
        # and the id was never resolved a second time.
        assert evaluated["config"] == supplied
        assert evaluated["path"] != VALID_RECOMMEND_BODY["model_path"]
        assert classified_from == [evaluated["path"]]
        assert looked_up == []

    @patch("tools.api_service.app._blis_recommend")
    def test_blis_reports_unavailable_because_it_prices_its_own_graph(self, mock_blis):
        mock_blis.return_value = MagicMock(
            configs=[{"mode": "agg", "total_gpus_needed": 1}],
            search_summary={
                "candidate_configurations": 1,
                "evaluated_configurations": 1,
                "budget_exhausted": False,
                "effective_max_gpus": 1,
            },
            demand=None,
        )

        def refuse_to_resolve(path):  # pragma: no cover - must not run
            raise AssertionError("the request's config is not this simulator's input")

        with patch.object(app_module, "get_model_config_from_model_path", refuse_to_resolve):
            resp = client.post(
                "/recommend?include=model_info",
                json={**VALID_RECOMMEND_BODY, "simulator": "blis"},
            )

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is False
        assert info["is_moe"] is None
        assert info["architecture"] is None
        assert info["source"] is None
        assert "own catalog model" in info["reason"]

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_predict_reports_facts_beside_the_estimate(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()

        with patch.object(
            app_module, "get_model_config_from_model_path", lambda path: dict(_DENSE_MODEL_CONFIG)
        ):
            resp = client.post("/predict?include=model_info", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is True
        assert info["is_moe"] is False
        assert info["architecture"] == "Qwen3ForCausalLM"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_an_id_fetched_at_evaluation_time_is_explicitly_unavailable(
        self, mock_recommend
    ):
        mock_recommend.return_value = make_mock_recommendation_result()
        body = {**VALID_RECOMMEND_BODY, "model_path": "example/unbundled-7b"}

        def refuse_to_resolve(path):  # pragma: no cover - must not run
            raise AssertionError("an unpinned config must not be claimed")

        with patch.object(app_module, "get_model_config_from_model_path", refuse_to_resolve):
            resp = client.post("/recommend?include=model_info", json=body)

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["model"] == "example/unbundled-7b"
        assert info["available"] is False
        assert info["is_moe"] is None
        assert info["architecture"] is None
        assert info["source"] is None
        assert "fetched at evaluation time" in info["reason"]
        # The evaluation still ran, with the caller's id unchanged.
        assert mock_recommend.call_args.args[0].model_path == "example/unbundled-7b"

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_an_unknown_architecture_is_unavailable_with_the_sdk_reason(
        self, mock_recommend
    ):
        mock_recommend.return_value = make_mock_recommendation_result()

        with patch.object(
            app_module,
            "get_model_config_from_model_path",
            lambda path: {"architecture": "SomeUnknownForCausalLM"},
        ):
            resp = client.post("/recommend?include=model_info", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is False
        assert info["is_moe"] is None
        assert "Unknown architecture" in info["reason"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_a_config_without_architecture_is_unavailable(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()

        with patch.object(
            app_module, "get_model_config_from_model_path", lambda path: {"model_type": "qwen3"}
        ):
            resp = client.post("/recommend?include=model_info", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is False
        assert info["is_moe"] is None
        assert "states no architecture" in info["reason"]

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_a_lookup_failure_is_reported_not_assumed_dense(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()

        def fail(path):
            raise ValueError("config.json could not be downloaded")

        with patch.object(app_module, "get_model_config_from_model_path", fail):
            resp = client.post("/recommend?include=model_info", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["available"] is False
        assert info["is_moe"] is None
        assert info["architecture"] is None
        assert "config.json could not be downloaded" in info["reason"]

    def test_a_local_checkpoint_directory_is_not_treated_as_immutable(
        self, tmp_path
    ):
        """A directory's files can change; the answer says so instead of binding."""
        (tmp_path / "config.json").write_text(json.dumps(_MOE_MODEL_CONFIG))

        def refuse_to_resolve(path):  # pragma: no cover - must not be claimed
            raise AssertionError("a mutable local config must not be pinned")

        with (
            patch.object(app_module, "_run_aisimulate_recommendation") as mock_recommend,
            patch.object(app_module, "get_model_config_from_model_path", refuse_to_resolve),
        ):
            mock_recommend.return_value = make_mock_recommendation_result()
            resp = client.post(
                "/recommend?include=model_info",
                json={**VALID_RECOMMEND_BODY, "model_path": str(tmp_path)},
            )

        assert resp.status_code == 200, resp.text
        info = resp.json()["model_info"]
        assert info["model"] == str(tmp_path)
        assert info["available"] is False
        assert info["is_moe"] is None
        assert info["architecture"] is None
        assert "local directory" in info["reason"]
        assert mock_recommend.call_args.args[0].model_path == str(tmp_path)

    def test_a_supplied_config_keeps_the_request_model_in_the_public_answer(self):
        """A capture path is internal to compilation, never the reported model."""
        supplied = _raw_qwen_config()
        base = app_module._aisimulate_prediction_config(
            app_module.EstimateRequest(**VALID_ESTIMATE_BODY)
        ).model_dump()
        captured: dict[str, str] = {}

        def recommend(request, **kwargs):
            path = kwargs["effective_path"]
            captured["path"] = path
            raw = json.loads(json.dumps(base))
            raw["engine"]["model"] = path
            raw["engine"]["hardware"] = request.system
            raw["engine"]["backend"] = request.backend
            return make_mock_recommendation_result(
                [MockCandidate(prediction_config=raw)]
            )

        with patch.object(
            app_module, "_run_aisimulate_recommendation", side_effect=recommend
        ):
            resp = client.post(
                "/recommend?include=engine,model_info",
                json={
                    **VALID_RECOMMEND_BODY,
                    "model_path": "org/custom-model",
                    "model_config_data": supplied,
                },
            )

        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert captured["path"] != "org/custom-model"
        # The captured directory is what evaluation and compilation read; the
        # public config and engine name the model the caller requested, as the
        # prediction and Pareto rows do.
        assert data["configs"][0]["model"] == "org/custom-model"
        assert data["configs"][0]["engine"]["model"] == "org/custom-model"
        assert data["model_info"]["source"] == "supplied-config"

    def test_memory_enrichment_reads_the_captured_config_while_it_is_alive(self):
        """Response enrichment reads the captured source, then it is removed."""
        supplied = _raw_qwen_config()
        reads: list[tuple[str, dict[str, Any]]] = []

        def memory(path, *args, **kwargs):
            reads.append((path, json.loads((Path(path) / "config.json").read_text())))

        with (
            patch.object(app_module, "_run_aisimulate_recommendation") as mock_recommend,
            patch.object(app_module, "_build_memory_breakdown", side_effect=memory),
        ):
            mock_recommend.return_value = make_mock_recommendation_result()
            resp = client.post(
                "/recommend?include=model_info,memory",
                json={
                    **VALID_RECOMMEND_BODY,
                    "model_path": "org/custom-model",
                    "model_config_data": supplied,
                },
            )

        assert resp.status_code == 200, resp.text
        assert reads
        for path, config in reads:
            assert config == supplied
            assert not Path(path).exists()

    def test_memory_enrichment_reads_a_supplied_config_without_the_include(self):
        """Enrichment uses the supplied config, not a fresh lookup of the model id."""
        supplied = _raw_qwen_config()
        reads: list[tuple[str, dict[str, Any]]] = []
        looked_up: list[str] = []

        def memory(path, *args, **kwargs):
            reads.append((path, json.loads((Path(path) / "config.json").read_text())))

        def getter(path):
            looked_up.append(path)
            return dict(_DENSE_MODEL_CONFIG)

        with (
            patch.object(app_module, "_run_aisimulate_recommendation") as mock_recommend,
            patch.object(app_module, "_build_memory_breakdown", side_effect=memory),
            patch.object(app_module, "get_model_config_from_model_path", getter),
        ):
            mock_recommend.return_value = make_mock_recommendation_result()
            resp = client.post(
                "/recommend?include=memory",
                json={
                    **VALID_RECOMMEND_BODY,
                    "model_path": "org/custom-model",
                    "model_config_data": supplied,
                },
            )

        assert resp.status_code == 200, resp.text
        assert reads
        assert all(config == supplied for _, config in reads)
        assert looked_up == []
        assert all(not Path(path).exists() for path, _ in reads)

    def test_predict_enrichment_reads_the_captured_config_while_it_is_alive(self):
        """Predict keeps one capture alive through its response enrichment."""
        supplied = _raw_qwen_config()
        memories: list[tuple[str, dict[str, Any]]] = []
        evaluated: dict[str, str] = {}

        def estimate(req, includes, **kwargs):
            evaluated["path"] = kwargs.get("effective_path")
            return make_mock_estimate_result()

        def memory(path, *args, **kwargs):
            memories.append((path, json.loads((Path(path) / "config.json").read_text())))

        with (
            patch.object(app_module, "_run_aisimulate_prediction", side_effect=estimate),
            patch.object(app_module, "_build_memory_breakdown", side_effect=memory),
        ):
            resp = client.post(
                "/predict?include=model_info,memory",
                json={
                    **VALID_ESTIMATE_BODY,
                    "model_path": "org/custom-model",
                    "model_config_data": supplied,
                },
            )

        assert resp.status_code == 200, resp.text
        path = evaluated["path"]
        assert path != "org/custom-model"
        # Enrichment read the same directory the evaluation did, while it was
        # still present, and the capture is gone once the answer is returned.
        assert [p for p, _ in memories] == [path]
        assert memories[0][1] == supplied
        assert not Path(path).exists()

    def test_the_captured_config_is_removed_after_an_evaluation_error(self):
        supplied = _raw_qwen_config()
        paths: list[str] = []
        original_capture = app_module._capture_model

        def capture(req, includes, simulator):
            result = original_capture(req, includes, simulator)
            if result is not None:
                paths.append(result.path)
            return result

        with (
            patch.object(app_module, "_capture_model", side_effect=capture),
            patch.object(
                app_module,
                "_run_aisimulate_recommendation",
                side_effect=RuntimeError("evaluation exploded"),
            ),
        ):
            resp = client.post(
                "/recommend?include=model_info",
                json={
                    **VALID_RECOMMEND_BODY,
                    "model_path": "org/custom-model",
                    "model_config_data": supplied,
                },
            )

        assert resp.status_code == 500
        assert paths
        assert not Path(paths[0]).exists()


# ─── throughput-demand tests ─────────────────────────────────────────────────


def _demand_metrics(
    offered_rps: float,
    *,
    gpus: int = 2,
    e2e_ms: float = 2000.0,
    window_s: float | None = None,
    completed: float | None = None,
) -> dict:
    """Metrics for a run that offered `offered_rps` for `window_s` seconds.

    A replay is timed from the first arrival to the last completion, so the
    recorded throughput is `completed / (window + e2e)` while the arrival-window
    rate is `completed / window`. Deriving both from the same numbers keeps the
    fixture physically consistent with the compliance check.

    The default request count is at least what a default-target demand run
    offers, so a fixture that is not deliberately broken still satisfies the
    completion-integrity guard.
    """
    if completed is None:
        base_window = 10.0 if window_s is None else window_s
        requests: float = max(
            round(offered_rps * base_window),
            app_module._demand_offered_requests(10.0),
        )
    else:
        requests = completed
    if window_s is None:
        window_s = requests / offered_rps if offered_rps > 0 and requests > 0 else 10.0
    duration_ms = window_s * 1000.0 + e2e_ms
    return {
        "request_throughput_rps": requests / (duration_ms / 1000.0),
        "mean_e2e_latency_ms": e2e_ms,
        "duration_ms": duration_ms,
        "completed_requests": requests,
        "mean_ttft_ms": 180.0,
        "mean_tpot_ms": 18.0,
        "output_throughput_tok_s": requests * 128 / (duration_ms / 1000.0),
    }


def test_demand_offered_requests_matches_sdk():
    """The mirrored request count must equal the pinned SDK's own resolution.

    The service owns the count because the ledger does not report it. Both
    sides use Python's `round` on the same floats, so the mirror is exact. The
    SDK wheel is not installed on every developer machine, so this skips there
    rather than pretending the mirror is verified.
    """
    config = pytest.importorskip("aisim.sweeper.config")
    for rate in (0.05, 0.2, 0.5, 1.0, 2.0, 7.5, 33.3):
        workload = config.Workload(
            request_rate=rate,
            num_request_ratio=app_module._demand_requests_per_load_unit(),
            isl=4096,
            osl=512,
        )
        assert workload.resolved_request_count() == app_module._demand_offered_requests(rate)


VALID_PARETO_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "isl": 4096,
    "osl": 512,
    "objective": "pareto",
    "sla_mode": "none",
    "backend": "vllm",
}


class TestFitFloorAndCeiling:
    """The service owns the fit floor and the soft search ceiling."""

    def test_small_floor_does_not_raise_the_configured_ceiling(self):
        assert app_module._effective_search_ceiling(1024, 8) == 1024

    def test_large_floor_raises_the_ceiling_to_twice_the_floor(self):
        assert app_module._effective_search_ceiling(1024, 800) == 1600

    def test_floor_above_the_configured_budget_is_discovered_by_doubling(
        self, monkeypatch
    ):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "8")
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        budgets: list[int] = []

        def shapes(*args, **kwargs):
            budgets.append(kwargs["gpu_budget"])
            return [_capacity_shape(tp=64)] if kwargs["gpu_budget"] >= 64 else []

        monkeypatch.setattr(app_module, "_capacity_shapes", shapes)

        floor = app_module._discover_fit_floor(
            request,
            configured=app_module._max_candidate_gpus(),
            deadline=time.monotonic() + 5,
        )

        assert floor == 64
        assert budgets == [8, 16, 32, 64]

    def test_discovery_budget_exhaustion_falls_back_to_no_floor(self, monkeypatch):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        monkeypatch.setattr(app_module, "_capacity_shapes", lambda *args, **kwargs: [])

        assert (
            app_module._discover_fit_floor(
                request, configured=8, deadline=time.monotonic() - 1
            )
            is None
        )

    def test_failed_preflight_falls_back_to_no_floor(self, monkeypatch):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)

        def shapes(*args, **kwargs):
            raise RuntimeError("estimator unavailable")

        monkeypatch.setattr(app_module, "_capacity_shapes", shapes)

        assert (
            app_module._discover_fit_floor(
                request, configured=8, deadline=time.monotonic() + 5
            )
            is None
        )

    def test_discovery_uses_the_sweep_runtime_envelope(self, monkeypatch):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        captured: dict[str, object] = {}

        def shapes(*args, **kwargs):
            captured.update(kwargs)
            return [_capacity_shape(tp=1)]

        monkeypatch.setattr(app_module, "_capacity_shapes", shapes)

        app_module._discover_fit_floor(
            request, configured=8, deadline=time.monotonic() + 5
        )

        # The sweep reserves these engine defaults; discovery must agree.
        assert captured["max_num_tokens"] == 32768
        assert captured["max_batch_size"] == 1024
        assert captured["memory_fraction"] == 0.9

    def test_sglang_discovery_uses_its_lower_memory_fraction(self, monkeypatch):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_PARETO_BODY, "backend": "sglang"}
        )
        captured: dict[str, object] = {}

        def shapes(*args, **kwargs):
            captured.update(kwargs)
            return [_capacity_shape(tp=1)]

        monkeypatch.setattr(app_module, "_capacity_shapes", shapes)

        app_module._discover_fit_floor(
            request, configured=8, deadline=time.monotonic() + 5
        )

        assert captured["memory_fraction"] == 0.88


class TestParetoAutoWindow:
    """A Pareto window starts at the model's own fit floor."""

    @pytest.mark.parametrize(
        ("floor", "expected"),
        [
            (1, (1, 16)),
            (4, (4, 16)),
            (8, (8, 16)),
            (16, (16, 32)),
            (20, (20, 40)),
            (64, (64, 128)),
        ],
    )
    def test_floor_and_ceiling_follow_the_minimum_fit(self, monkeypatch, floor, expected):
        monkeypatch.delenv("AISIMULATORS_MAX_CANDIDATE_GPUS", raising=False)
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        monkeypatch.setattr(
            app_module,
            "_capacity_shapes",
            lambda *args, **kwargs: [_capacity_shape(tp=floor)],
        )

        assert app_module._pareto_auto_window(request) == expected

    def test_discovery_failure_uses_the_wide_fallback(self, monkeypatch):
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: None)
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)

        assert app_module._pareto_auto_window(request) == (1, 16)

    def test_a_large_floor_gets_headroom_above_the_configured_budget(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "64")
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)

        def shapes(*args, **kwargs):
            return [_capacity_shape(tp=100)] if kwargs["gpu_budget"] >= 100 else []

        monkeypatch.setattr(app_module, "_capacity_shapes", shapes)

        assert app_module._pareto_auto_window(request) == (100, 200)

    def test_resolved_window_is_applied_and_reported(self, monkeypatch):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        monkeypatch.setattr(app_module, "_pareto_auto_window", lambda req: (4, 16))
        captured: list[tuple[int, int] | None] = []
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda req, *, window=None, **kwargs: captured.append(window) or object(),
        )

        _, window = app_module._run_pareto_recommendation(request)

        assert window == (4, 16)
        assert captured == [(4, 16)]
        sweep = app_module._sweep_meta(
            types.SimpleNamespace(counts=None, provenance=None, candidates=[]),
            request,
            window=window,
        )
        assert sweep.window_min_gpus == 4
        assert sweep.window_max_gpus == 16
        assert sweep.configured_max_gpus == 1024
        assert sweep.effective_max_gpus == 1024

    def test_report_follows_the_modes_the_sweep_evaluated(self):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        result = types.SimpleNamespace(
            counts=types.SimpleNamespace(evaluated=4, feasible=2, timed_out=0),
            provenance=types.SimpleNamespace(run_id="run-1"),
            candidates=[
                types.SimpleNamespace(
                    provenance=types.SimpleNamespace(
                        topology={"deployment_mode": "agg", "tp": 2}
                    )
                )
            ],
        )

        sweep = app_module._sweep_meta(result, request, window=(4, 16))

        # Both modes were configured, but the ledger shows the sweep only
        # evaluated aggregate candidates.
        assert sweep.modes_searched == ["agg"]

    def test_a_latency_bounded_sweep_draws_its_load_on_a_log_scale(self, monkeypatch):
        monkeypatch.delenv("PARETO_MAX_TRIALS", raising=False)
        request = app_module.RecommendRequest.model_validate(
            {**VALID_PARETO_BODY, "sla_mode": "enforce", "ttft": 1000, "tpot": 30}
        )
        config = app_module._aisimulate_recommendation_config(request, window=(4, 16))

        fraction = config.traffic.load.fraction.range
        assert (fraction.min, fraction.max, fraction.scale) == (0.002, 0.9, "log")
        assert config.optimizer.max_trials == 30

    def test_a_sweep_with_no_bound_draws_its_load_uniformly(self, monkeypatch):
        monkeypatch.delenv("PARETO_MAX_TRIALS", raising=False)
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        config = app_module._aisimulate_recommendation_config(request, window=(4, 16))

        fraction = config.traffic.load.fraction.range
        assert (fraction.min, fraction.max, fraction.scale) == (0.1, 0.9, "linear")
        assert config.optimizer.max_trials == 40

    def test_the_load_ranges_are_not_shared_between_requests(self):
        enforced = app_module.RecommendRequest.model_validate(
            {**VALID_PARETO_BODY, "sla_mode": "enforce", "ttft": 1000, "tpot": 30}
        )
        app_module._aisimulate_recommendation_config(enforced, window=(4, 16))

        assert app_module._PARETO_SLA_LOAD == {"range": {"min": 0.002, "max": 0.9, "scale": "log"}}
        assert app_module._PARETO_LOAD == {"range": {"min": 0.1, "max": 0.9}}

    def test_window_searches_both_deployment_modes(self):
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        config = app_module._aisimulate_recommendation_config(request, window=(4, 16))

        assert config.engine.mode.choices == ["aggregated", "disaggregated"]
        assert config.optimization.constraints.min_candidate_gpus == 4
        assert config.optimization.constraints.max_candidate_gpus == 16


@dataclass
class MockParetoResult:
    selected_candidates: list = field(default_factory=lambda: [MockCandidate()])
    candidates: list = field(default_factory=lambda: [MockCandidate()])
    counts: object = field(
        default_factory=lambda: types.SimpleNamespace(evaluated=20, feasible=20, timed_out=0)
    )
    provenance: object = field(
        default_factory=lambda: types.SimpleNamespace(run_id="run-1")
    )
    views: object = field(
        default_factory=lambda: types.SimpleNamespace(pareto_front=[], top_n=[])
    )


@dataclass
class LedgerRecord:
    """One SDK candidate record: what the sweep boundary renames."""

    candidate_id: str
    topology: dict
    prediction_config: dict | None = None
    status: str = "feasible"
    used_gpus: int = 4
    metrics: dict = field(default_factory=lambda: {"ttft_ms": 100.0, "tpot_ms": 20.0})
    objectives: dict = field(default_factory=lambda: {"throughput_per_gpu": 1.0, "throughput_per_user": 2.0})
    reason_category: object = None
    provenance: object = None

    def __post_init__(self):
        self.provenance = types.SimpleNamespace(topology=self.topology, performance_data=[])


def _ledger_result(records: list[LedgerRecord], *, views: tuple[list[str], list[str]]):
    return types.SimpleNamespace(
        candidates=records,
        selected_candidates=records[:1],
        counts=types.SimpleNamespace(
            evaluated=len(records), feasible=len(records), timed_out=0
        ),
        provenance=types.SimpleNamespace(run_id="run-1"),
        views=types.SimpleNamespace(pareto_front=views[0], top_n=views[1]),
    )


class TestParetoCandidateIds:
    """Rows are named by what they measured; every id in the response follows."""

    def _post(self, records, views=([], [])):
        with (
            patch("tools.api_service.app._run_pareto_recommendation") as mock_run,
            patch("tools.api_service.app._aisimulate_candidate_config") as mock_config,
        ):
            mock_run.return_value = (_ledger_result(records, views=views), (1, 16))
            mock_config.return_value = app_module.RecommendConfig(total_gpus_needed=4)
            return client.post("/recommend", json=VALID_PARETO_BODY).json()

    def test_rows_are_named_by_shape_and_load(self):
        records = [
            LedgerRecord(
                "candidate-000001",
                {"deployment_mode": "agg", "tp": 2, "replicas": 8, "strategy": "step"},
                {"traffic": {"load": {"type": "concurrency", "concurrency": 268}}},
            ),
            LedgerRecord(
                "candidate-000002",
                {"deployment_mode": "disagg", "prefill_tp": 2, "prefill_replicas": 1,
                 "decode_tp": 4, "decode_replicas": 1},
                {"traffic": {"load": {"type": "concurrency", "concurrency": 16}}},
            ),
        ]

        body = self._post(records, views=(["candidate-000001"], ["candidate-000002"]))

        ids = [row["candidate_id"] for row in body["candidates"]]
        assert ids == ["agg-tp2-r8-sstep-c268", "pd-p2x1-d4x1-c16"]
        # The views the SDK computed against its ledger ids follow the rows.
        assert body["views"]["pareto_front"] == ["agg-tp2-r8-sstep-c268"]
        assert body["views"]["top_n"] == ["pd-p2x1-d4x1-c16"]

    def test_a_repeated_shape_gets_a_suffix_in_ledger_order(self):
        shape = {"deployment_mode": "agg", "tp": 1, "replicas": 1}
        load = {"traffic": {"load": {"type": "concurrency", "concurrency": 4}}}
        records = [LedgerRecord(f"candidate-{i:06d}", shape, load) for i in (1, 2, 3)]

        body = self._post(records)

        assert [row["candidate_id"] for row in body["candidates"]] == [
            "agg-tp1-r1-c4",
            "agg-tp1-r1-c4-2",
            "agg-tp1-r1-c4-3",
        ]

    def test_a_row_without_a_recorded_load_omits_the_load_segment(self):
        records = [
            LedgerRecord(
                "candidate-000001",
                {"deployment_mode": "agg", "tp": 2, "replicas": 1},
                # A failed trial: the SDK kept no resolved configuration.
                None,
                status="failed",
                metrics={},
                objectives=None,
            ),
        ]

        body = self._post(records)

        assert [row["candidate_id"] for row in body["candidates"]] == ["agg-tp2-r1"]

    def test_non_default_widths_are_named_and_defaults_are_not(self):
        records = [
            LedgerRecord(
                "candidate-000001",
                {"deployment_mode": "agg", "tp": 2, "pp": 2, "attention_dp": 2,
                 "moe_tp": 1, "moe_ep": 4, "replicas": 2},
                {"traffic": {"load": {"type": "concurrency", "concurrency": 32}}},
            ),
        ]

        body = self._post(records)

        assert [row["candidate_id"] for row in body["candidates"]] == [
            "agg-tp2-pp2-dp2-mep4-r2-c32"
        ]


class TestParetoEndpointWindow:
    @patch("tools.api_service.app._candidate_record_to_response")
    @patch("tools.api_service.app._aisimulate_candidate_config")
    @patch("tools.api_service.app._run_pareto_recommendation")
    def test_service_resolves_and_reports_the_window(
        self, mock_run, mock_config, mock_candidate
    ):
        mock_run.return_value = (MockParetoResult(), (1, 16))
        mock_config.return_value = app_module.RecommendConfig(total_gpus_needed=4)
        mock_candidate.return_value = app_module.CandidateResponse(
            candidate_id="candidate-000001",
            status="feasible",
            mode="agg",
            topology={},
            used_gpus=4,
        )

        response = client.post("/recommend", json=VALID_PARETO_BODY)

        assert response.status_code == 200
        mock_run.assert_called_once()
        sweep = response.json()["sweep"]
        assert sweep["window_min_gpus"] == 1
        assert sweep["window_max_gpus"] == 16
        assert sweep["configured_max_gpus"] == 1024
        assert sweep["effective_max_gpus"] == 1024

    def test_common_error_handler_preserves_an_explicit_status(self):
        with pytest.raises(HTTPException) as raised:
            app_module._common_error_handler(
                HTTPException(status_code=422, detail="no fitting shape"),
                "recommend",
                "Qwen/Qwen3-32B",
                "vllm",
                "h200_sxm",
            )

        assert raised.value.status_code == 422
        assert raised.value.detail == "no fitting shape"


class TestRecommendDemand:
    def test_config_uses_open_loop_rate_and_no_sla(self):
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)
        config = app_module._aisimulate_recommendation_config(request)

        dumped = config.model_dump()
        assert dumped["traffic"]["load"]["type"] == "constant_rate"
        assert dumped["traffic"]["load"]["requests_per_second"] == 10.0
        # A demand run stops after enough requests to measure the offered rate,
        # not after a fixed handful of requests.
        assert dumped["traffic"]["stop"]["requests_per_load_unit"] == (
            app_module._demand_requests_per_load_unit()
        )
        assert (dumped.get("evaluation") or {}).get("sla") is None
        assert dumped["optimization"]["strict_sla"] is False
        assert dumped["optimization"]["target"] == "throughput_per_gpu"

    def test_demand_trial_budget_is_separate_from_sizing(self, monkeypatch):
        monkeypatch.setenv("DEMAND_MAX_TRIALS", "12")
        monkeypatch.setenv("DEMAND_PARALLELISM", "3")
        monkeypatch.setenv("DEMAND_CANDIDATE_TIMEOUT_S", "9")
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)
        config = app_module._aisimulate_recommendation_config(request)

        assert config.optimizer.max_trials == 12
        assert config.optimizer.parallelism == 3
        assert config.optimizer.candidate_timeout_seconds == 9

    def test_demand_rejects_an_enforced_sla(self):
        body = {**VALID_DEMAND_BODY, "sla_mode": "enforce"}
        with pytest.raises(ValueError, match="sla_mode='none'"):
            app_module.RecommendRequest.model_validate(body)

    def test_demand_rejects_latency_targets(self):
        for field_name, value in (("ttft", 1000.0), ("tpot", 30.0), ("request_latency", 3000.0)):
            body = {**VALID_DEMAND_BODY, field_name: value}
            with pytest.raises(ValueError, match="does not accept"):
                app_module.RecommendRequest.model_validate(body)

    def test_demand_requires_rate_and_hides_concurrency(self):
        body = {**VALID_DEMAND_BODY}
        del body["target_request_rate"]
        with pytest.raises(ValueError, match="requires target_request_rate"):
            app_module.RecommendRequest.model_validate(body)

        with pytest.raises(ValueError, match="no target_concurrency"):
            app_module.RecommendRequest.model_validate(
                {**VALID_DEMAND_BODY, "target_concurrency": 8}
            )

    def test_min_gpus_still_requires_an_enforced_sla(self):
        body = {**VALID_RECOMMEND_BODY, "sla_mode": "none"}
        with pytest.raises(ValueError, match="min_gpus"):
            app_module.RecommendRequest.model_validate(body)

    def test_transfer_bandwidth_is_rejected_outside_pareto(self):
        for body in (VALID_RECOMMEND_BODY, VALID_DEMAND_BODY):
            with pytest.raises(ValueError, match="only supported with objective='pareto'"):
                app_module.RecommendRequest.model_validate(
                    {**body, "kv_transfer_bandwidth_gb_per_second": 50.0}
                )

    def test_transfer_bandwidth_is_accepted_for_pareto(self):
        request = app_module.RecommendRequest.model_validate({
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "objective": "pareto",
            "sla_mode": "none",
            "kv_transfer_bandwidth_gb_per_second": 50.0,
        })
        assert request.kv_transfer_bandwidth_gb_per_second == 50.0

    def test_closed_loop_rate_skips_the_arrival_window_correction(self):
        # A closed-loop replay starts every request together, so its duration is
        # about one wave. Subtracting a mean latency would inflate the rate.
        metrics = _demand_metrics(10.0, e2e_ms=4000.0, window_s=10.0)
        raw = metrics["request_throughput_rps"]

        assert app_module._measured_request_rate(metrics, open_loop=False) == raw
        assert app_module._measured_request_rate(metrics, open_loop=True) > raw

    def test_closed_loop_concurrency_does_not_use_the_arrival_window(self):
        request = app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)
        metrics = _demand_metrics(10.0, e2e_ms=4000.0, window_s=10.0)

        concurrency = app_module._recommendation_concurrency(metrics, request)

        assert concurrency == round(metrics["request_throughput_rps"] * 4)

    def test_enforced_sla_requires_a_bound(self):
        body = {**VALID_RECOMMEND_BODY}
        del body["ttft"]
        del body["tpot"]
        with pytest.raises(ValueError, match="requires request_latency"):
            app_module.RecommendRequest.model_validate(body)

    def test_e2e_bound_replaces_decomposed_bounds(self):
        body = {**VALID_RECOMMEND_BODY, "request_latency": 2500.0}
        del body["ttft"]
        del body["tpot"]
        request = app_module.RecommendRequest.model_validate(body)
        assert request.request_latency == 2500.0

        with pytest.raises(ValueError, match="mutually exclusive"):
            app_module.RecommendRequest.model_validate(
                {**VALID_RECOMMEND_BODY, "request_latency": 2500.0, "ttft": 1000.0}
            )

    def test_sla_block_maps_each_bound_shape(self):
        token_request = app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)
        token_config = app_module._aisimulate_recommendation_config(token_request)
        token_sla = (token_config.model_dump().get("evaluation") or {}).get("sla") or {}
        assert token_sla.get("ttft_ms") == 2000.0
        assert token_sla.get("itl_ms") == 30.0
        # The SDK serializes an unused bound as None rather than omitting it.
        assert token_sla.get("e2e_ms") is None

        e2e_request = app_module.RecommendRequest.model_validate({
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "target_concurrency": 32,
            "request_latency": 2500.0,
        })
        e2e_config = app_module._aisimulate_recommendation_config(e2e_request)
        e2e_sla = (e2e_config.model_dump().get("evaluation") or {}).get("sla") or {}
        assert e2e_sla.get("e2e_ms") == 2500.0
        assert e2e_sla.get("ttft_ms") is None


class TestRecommendServingMode:
    """A serving mode must name a search the request can actually run."""

    def test_aggregated_mode_rejects_per_pool_context_limits(self):
        body = {
            **VALID_RECOMMEND_BODY,
            "mode": "agg",
            "prefill_max_seq_len": 8192,
            "decode_max_seq_len": 4096,
        }
        with pytest.raises(ValueError, match="prefill_max_seq_len"):
            app_module.RecommendRequest.model_validate(body)

    def test_capacity_rejects_disaggregated_serving(self):
        # Capacity sizes aggregated deployments and reports P/D options
        # separately; it does not search a prefill/decode topology.
        with pytest.raises(ValueError, match="mode='disagg'"):
            app_module.RecommendRequest.model_validate(
                {**VALID_CAPACITY_BODY, "mode": "disagg"}
            )

    def test_capacity_accepts_an_aggregated_mode(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "mode": "agg"}
        )

        assert request.mode == "agg"

    def test_disagg_without_a_fabric_is_rejected_where_pd_needs_one(self):
        # BLIS models P/D through a fabric, so an explicit null names a topology
        # it cannot run. The rule reads the simulator's capability, not its ID.
        with pytest.raises(ValueError, match="through a named fabric"):
            app_module.RecommendRequest.model_validate(
                {
                    **VALID_RECOMMEND_BODY,
                    "simulator": "blis",
                    "mode": "disagg",
                    "fabric": None,
                }
            )

    def test_disagg_without_a_fabric_is_accepted_where_it_needs_none(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_RECOMMEND_BODY, "simulator": "aisim", "mode": "disagg"}
        )

        assert request.fabric is None

    def test_the_search_modes_follow_the_mode_and_the_window(self):
        request = app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)

        # An omitted mode keeps the pre-existing search, which includes P/D when
        # the window has room for two pools.
        assert app_module._aisimulate_search_modes(request, (4, 16)) == ["agg", "disagg"]
        # A one-GPU window cannot hold a P/D deployment.
        assert app_module._aisimulate_search_modes(request, (1, 1)) == ["agg"]

        aggregated = app_module.RecommendRequest.model_validate(
            {**VALID_RECOMMEND_BODY, "mode": "agg"}
        )
        assert app_module._aisimulate_search_modes(aggregated, (4, 16)) == ["agg"]

    def test_a_merged_ladder_reports_every_mode_it_covered(self):
        assert app_module._merge_search_modes(["agg"], ["agg", "disagg"]) == [
            "agg",
            "disagg",
        ]
        assert app_module._merge_search_modes([], ["agg"]) == ["agg"]

    def test_an_unreported_search_mode_is_absent_rather_than_guessed(self):
        assert app_module._reported_search_modes(None) is None
        assert app_module._reported_search_modes([]) is None
        assert app_module._reported_search_modes(["aggregated"]) is None
        assert app_module._reported_search_modes(["agg", "disagg"]) == ["agg", "disagg"]

    def test_omitted_fabric_takes_the_catalog_default_before_the_mode_check(self):
        # Omission is not "no fabric": the simulator's default names the
        # topology, so a disagg request that leaves the field out still runs.
        request = app_module.RecommendRequest.model_validate(
            {**VALID_RECOMMEND_BODY, "simulator": "blis", "mode": "disagg"}
        )

        assert request.fabric == "roce-200g"


class TestSelectDemandRecord:
    def test_prefers_fewest_gpus_that_sustains_the_rate(self):
        small = MockLedgerCandidate(
            candidate_id="small", used_gpus=1, metrics=_demand_metrics(12.0)
        )
        medium = MockLedgerCandidate(
            candidate_id="medium", used_gpus=2, metrics=_demand_metrics(40.0)
        )
        winner, met, best, measured = app_module._select_demand_record(
            [small, medium], 10.0
        )

        assert winner is small
        assert met is True
        assert best == 40.0
        assert measured == 2

    def test_a_rate_without_completion_evidence_is_not_a_measurement(self):
        # The engine runner has used both names for measured request rate, but
        # a bare rate cannot show that the replay served its own traffic. The
        # service now requires a completion count, so this stays unmeasured
        # rather than silently winning.
        record = MockLedgerCandidate(used_gpus=2, metrics={"requests_per_second": 12.0})

        winner, met, best, measured = app_module._select_demand_record([record], 10.0)
        assert winner is None
        assert met is False
        assert best is None
        assert measured == 0

    def test_reads_the_legacy_rate_when_completion_evidence_is_present(self):
        # Both rate spellings remain readable; the completion count is what
        # gates selection.
        metrics = _demand_metrics(12.0, window_s=10.0)
        metrics["requests_per_second"] = metrics.pop("request_throughput_rps")
        record = MockLedgerCandidate(used_gpus=2, metrics=metrics)

        winner, met, _, _ = app_module._select_demand_record([record], 10.0)
        assert winner is record
        assert met is True

    def test_ties_on_gpus_break_by_highest_rate_then_latency(self):
        faster = MockLedgerCandidate(
            candidate_id="faster", used_gpus=2, metrics=_demand_metrics(20.0)
        )
        slower = MockLedgerCandidate(
            candidate_id="slower", used_gpus=2, metrics=_demand_metrics(15.0)
        )
        winner, _, _, _ = app_module._select_demand_record([slower, faster], 10.0)
        assert winner is faster

        lower_latency = MockLedgerCandidate(
            candidate_id="low-latency",
            used_gpus=2,
            metrics=_demand_metrics(20.0, e2e_ms=1500.0),
        )
        same_rate = MockLedgerCandidate(
            candidate_id="same-rate", used_gpus=2, metrics=_demand_metrics(20.0, e2e_ms=2500.0)
        )
        winner, _, _, _ = app_module._select_demand_record([same_rate, lower_latency], 10.0)
        assert winner is lower_latency

    def test_unmet_target_returns_best_observed_at_200(self):
        weak = MockLedgerCandidate(
            candidate_id="weak", used_gpus=1, metrics=_demand_metrics(3.0)
        )
        better = MockLedgerCandidate(
            candidate_id="better", used_gpus=4, metrics=_demand_metrics(7.0)
        )
        winner, met, best, measured = app_module._select_demand_record(
            [weak, better], 10.0
        )

        assert winner is better
        assert met is False
        assert best == 7.0
        assert measured == 2

    def test_ignores_infeasible_and_unmeasured_records(self):
        infeasible = MockLedgerCandidate(
            candidate_id="infeasible",
            used_gpus=1,
            status="infeasible",
            metrics=_demand_metrics(99.0),
        )
        unmeasured = MockLedgerCandidate(
            candidate_id="unmeasured",
            used_gpus=1,
            status="timed_out",
            metrics={},
        )
        zero_completed = MockLedgerCandidate(
            candidate_id="zero",
            used_gpus=1,
            metrics=_demand_metrics(50.0, completed=0.0),
        )
        usable = MockLedgerCandidate(
            candidate_id="usable", used_gpus=2, metrics=_demand_metrics(11.0)
        )

        winner, met, _, measured = app_module._select_demand_record(
            [infeasible, unmeasured, zero_completed, usable], 10.0
        )
        assert winner is usable
        assert met is True
        assert measured == 1

    def test_rejects_a_record_that_did_not_complete_every_request(self):
        # The run generated the offered request count but served only 8 of
        # them. Its rate is not a throughput measurement, so it can be neither
        # the winner nor the best-observed fallback.
        short = MockLedgerCandidate(
            candidate_id="short",
            used_gpus=1,
            metrics=_demand_metrics(12.0, completed=8),
        )
        usable = MockLedgerCandidate(
            candidate_id="usable", used_gpus=2, metrics=_demand_metrics(4.0)
        )

        winner, met, best, measured = app_module._select_demand_record(
            [short, usable], 10.0
        )

        assert winner is usable
        assert met is False
        assert best == 4.0
        assert measured == 1

    def test_a_shedding_record_alone_is_not_a_measurement(self):
        short = MockLedgerCandidate(
            candidate_id="short",
            used_gpus=1,
            metrics=_demand_metrics(12.0, completed=8),
        )

        winner, met, best, measured = app_module._select_demand_record([short], 10.0)

        assert winner is None
        assert met is False
        assert best is None
        assert measured == 0

    def test_no_measured_records_returns_nothing(self):
        winner, met, best, measured = app_module._select_demand_record(
            [MockLedgerCandidate(status="infeasible", metrics={})], 10.0
        )
        assert winner is None
        assert met is False
        assert best is None
        assert measured == 0

    def test_unknown_gpu_count_is_not_ranked_cheapest(self):
        unknown = MockLedgerCandidate(
            candidate_id="unknown", used_gpus=None, metrics=_demand_metrics(12.0)
        )
        known = MockLedgerCandidate(
            candidate_id="known", used_gpus=2, metrics=_demand_metrics(12.0)
        )

        winner, _, _, _ = app_module._select_demand_record([unknown, known], 10.0)
        assert winner is known

    def test_compliance_excludes_the_final_response_drain(self):
        # 100 requests offered over 10 s, timed to the last completion. The
        # recorded throughput is below target, but the arrival-window rate is
        # exactly the offered rate.
        record = MockLedgerCandidate(
            used_gpus=2,
            metrics=_demand_metrics(10.0, e2e_ms=4000.0, window_s=10.0),
        )
        assert record.metrics["request_throughput_rps"] < 10.0

        winner, met, _, _ = app_module._select_demand_record([record], 10.0)
        assert winner is record
        assert met is True


class TestDemandWindows:
    def test_bands_are_contiguous_and_double_their_upper_bound(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "64")
        monkeypatch.delenv("DEMAND_WINDOW_START_GPUS", raising=False)
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        assert app_module._demand_gpu_windows(request) == [
            (1, 8), (9, 16), (17, 32), (33, 64),
        ]

    def test_bands_cover_the_ceiling_without_gaps_or_overlap(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "50")
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)
        windows = app_module._demand_gpu_windows(request)

        assert windows[0][0] == 1
        assert windows[-1][1] == 50
        for (_, upper), (lower, _) in itertools.pairwise(windows):
            # No band re-samples a size an earlier band already ruled out.
            assert lower == upper + 1

    def test_ceiling_below_the_start_window_yields_one_window(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "4")
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        assert app_module._demand_gpu_windows(request) == [(1, 4)]


class TestRunDemandWindows:
    def _request(self, **overrides):
        return app_module.RecommendRequest.model_validate(
            {**VALID_DEMAND_BODY, **overrides}
        )

    def _ledger(self, *modes: str):
        """A window result whose ledger shows one candidate per evaluated mode."""
        return MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(
                    candidate_id=f"fits-{mode}",
                    used_gpus=8,
                    metrics=_demand_metrics(12.0),
                    provenance=MockLedgerProvenance(
                        topology={
                            "deployment_mode": mode,
                            "tp": 2,
                            "pp": 1,
                            "attention_dp": 1,
                            "replicas": 1,
                        }
                    ),
                )
                for mode in modes
            ],
            counts=MockRecommendationCounts(evaluated=4, feasible=1, timed_out=0),
            provenance=MockRecommendationProvenance(run_id="run-demand"),
        )

    def test_reports_the_modes_the_ladder_evaluated(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._ledger("agg", "disagg"),
        )

        _records, sweep = app_module._run_demand_windows(self._request())

        # Demand keeps the simulator's own search when the page sends no mode,
        # so the response says which deployments were explored.
        assert sweep.modes_searched == ["agg", "disagg"]

    def test_does_not_report_a_mode_the_ledger_never_evaluated(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        # The window is configured for both modes, but the SDK skipped P/D here
        # and evaluated aggregated candidates only, so the response must not
        # claim the P/D half ran.
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._ledger("agg"),
        )

        _records, sweep = app_module._run_demand_windows(self._request())

        assert sweep.modes_searched == ["agg"]

    def test_an_aggregated_demand_search_reports_one_mode(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._ledger("agg"),
        )

        _records, sweep = app_module._run_demand_windows(self._request(mode="agg"))

        assert sweep.modes_searched == ["agg"]

    def test_a_ladder_that_search_nothing_reports_no_modes(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        def no_fit(request, **kwargs):
            raise RuntimeError("No configuration meets the specified requirements.")

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", no_fit)
        # `_is_no_viable_config` only skips a window; every window failing means
        # the ladder searched no deployment mode at all.
        monkeypatch.setattr(app_module, "_is_no_viable_config", lambda exc: True)

        records, sweep = app_module._run_demand_windows(self._request())

        assert records == []
        assert sweep.modes_searched is None

    def test_stops_at_the_first_window_that_sustains_the_rate(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        windows: list[tuple[int, int]] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(
                        candidate_id="fits", used_gpus=8, metrics=_demand_metrics(12.0)
                    )
                ],
                counts=MockRecommendationCounts(evaluated=4, feasible=1, timed_out=0),
                provenance=MockRecommendationProvenance(run_id="run-demand"),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        records, sweep = app_module._run_demand_windows(self._request())

        assert windows == [(1, 8)]
        assert [record.candidate_id for record in records] == ["fits"]
        assert sweep.window_min_gpus == 1
        assert sweep.window_max_gpus == 8
        assert sweep.evaluated_gpus == [8]
        assert sweep.run_id == "run-demand"
        assert sweep.strict_sla is False
        assert sweep.evaluated == 4

    def test_reports_the_ladder_floor_when_a_later_band_stops_it(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            # The first band cannot sustain the rate; the second can.
            gpus = 8 if window == (1, 8) else 16
            rate = 4.0 if gpus == 8 else 12.0
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(
                        candidate_id=f"g{gpus}", used_gpus=gpus, metrics=_demand_metrics(rate)
                    )
                ],
                counts=MockRecommendationCounts(evaluated=1, feasible=1, timed_out=0),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        records, sweep = app_module._run_demand_windows(self._request())

        assert [record.candidate_id for record in records] == ["g8", "g16"]
        # The floor is the ladder's floor, not the band that happened to stop
        # it: reporting 9 would claim the ladder started at 9 GPUs.
        assert sweep.window_min_gpus == 1
        assert sweep.window_max_gpus == 16
        assert sweep.evaluated_gpus == [8, 16]

    def test_skips_a_window_that_cannot_hold_the_model(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")

        class NoViableParallelConfig(Exception):
            pass

        windows: list[tuple[int, int]] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            if len(windows) == 1:
                raise NoViableParallelConfig(
                    "no deployment_mode has a viable parallel config"
                )
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(
                        candidate_id="fits", used_gpus=16, metrics=_demand_metrics(12.0)
                    )
                ],
                counts=MockRecommendationCounts(evaluated=2, feasible=1, timed_out=0),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        records, sweep = app_module._run_demand_windows(self._request())

        assert windows == [(1, 8), (9, 16)]
        assert [record.candidate_id for record in records] == ["fits"]
        assert sweep.window_max_gpus == 16
        assert sweep.evaluated == 2
        assert sweep.feasible == 1

    def test_merges_and_deduplicates_records_across_windows(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "16")
        windows: list[tuple[int, int]] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            if len(windows) == 1:
                return MockLedgerRecommendationResult(
                    candidates=[
                        MockLedgerCandidate(
                            candidate_id="small", used_gpus=2, metrics=_demand_metrics(5.0)
                        ),
                        MockLedgerCandidate(
                            candidate_id="medium", used_gpus=4, metrics=_demand_metrics(6.0)
                        ),
                    ],
                    counts=MockRecommendationCounts(evaluated=2, feasible=2, timed_out=0),
                )
            return MockLedgerRecommendationResult(
                candidates=[
                    # A re-measured shape from the previous window.
                    MockLedgerCandidate(
                        candidate_id="small-again", used_gpus=2, metrics=_demand_metrics(5.0)
                    ),
                    MockLedgerCandidate(
                        candidate_id="large", used_gpus=8, metrics=_demand_metrics(12.0)
                    ),
                ],
                counts=MockRecommendationCounts(evaluated=3, feasible=2, timed_out=1),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        records, sweep = app_module._run_demand_windows(self._request())

        assert windows == [(1, 8), (9, 16)]
        assert {record.candidate_id for record in records} == {"small", "medium", "large"}
        # Coverage is the deduped ledger, so a shape remeasured in the second
        # band is reported once.
        assert sweep.evaluated_gpus == [2, 4, 8]
        assert sweep.evaluated == 5
        assert sweep.feasible == 4
        assert sweep.timed_out == 1
        assert sweep.max_trials > 0

    def test_a_spent_trial_budget_does_not_mark_the_ladder_exhausted(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "16")

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            # Evaluate more trials than the window offered. That is trial spend,
            # not a wall-clock stop, so it must not set budget_exhausted.
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(
                        candidate_id="weak", used_gpus=2, metrics=_demand_metrics(1.0)
                    )
                ],
                counts=MockRecommendationCounts(evaluated=12, feasible=1, timed_out=0),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        _, sweep = app_module._run_demand_windows(self._request())

        assert sweep.budget_exhausted is False
        assert sweep.evaluated >= 12
        assert sweep.max_trials is not None

    def test_stops_growing_when_the_wall_clock_budget_is_spent(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "64")
        monkeypatch.setattr(app_module, "_demand_search_budget_seconds", lambda: 1)
        windows: list[tuple[int, int]] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(
                        candidate_id="weak", used_gpus=2, metrics=_demand_metrics(1.0)
                    )
                ],
                counts=MockRecommendationCounts(evaluated=1, feasible=1, timed_out=0),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        _, sweep = app_module._run_demand_windows(self._request())

        assert windows == [(1, 8)]
        assert sweep.budget_exhausted is True
        assert sweep.window_max_gpus == 8


class TestParetoTrialBudget:
    """A Pareto sweep's trial budget, and that it leaves the other goals' budgets alone."""

    def test_the_default_is_five_waves_of_eight_trials(self, monkeypatch):
        monkeypatch.delenv("PARETO_MAX_TRIALS", raising=False)
        monkeypatch.delenv("PARETO_PARALLELISM", raising=False)
        monkeypatch.delenv("PARETO_CANDIDATE_TIMEOUT_S", raising=False)

        assert app_module._recommendation_trial_budget("pareto", 16) == (40, 8, 8)

    def test_a_latency_bounded_sweep_needs_fewer_trials(self, monkeypatch):
        monkeypatch.delenv("PARETO_MAX_TRIALS", raising=False)
        monkeypatch.delenv("PARETO_PARALLELISM", raising=False)
        monkeypatch.delenv("PARETO_CANDIDATE_TIMEOUT_S", raising=False)

        assert app_module._recommendation_trial_budget("pareto", 16, sla_enforced=True) == (30, 8, 8)

    def test_the_env_budget_applies_whether_or_not_a_bound_is_enforced(self, monkeypatch):
        monkeypatch.setenv("PARETO_MAX_TRIALS", "80")

        for enforced in (True, False):
            assert app_module._recommendation_trial_budget("pareto", 16, sla_enforced=enforced)[0] == 80

    def test_the_budget_is_env_configurable(self, monkeypatch):
        monkeypatch.setenv("PARETO_MAX_TRIALS", "80")
        monkeypatch.setenv("PARETO_PARALLELISM", "16")
        monkeypatch.setenv("PARETO_CANDIDATE_TIMEOUT_S", "10")

        assert app_module._recommendation_trial_budget("pareto", 16) == (80, 16, 10)

    def test_a_one_gpu_window_needs_one_trial(self, monkeypatch):
        monkeypatch.delenv("PARETO_MAX_TRIALS", raising=False)

        assert app_module._recommendation_trial_budget("pareto", 1)[:2] == (1, 1)

    def test_the_pareto_settings_do_not_change_the_other_goals(self, monkeypatch):
        for name in (
            "MIN_GPUS_MAX_TRIALS", "MIN_GPUS_PARALLELISM", "MIN_GPUS_CANDIDATE_TIMEOUT_S",
            "DEMAND_MAX_TRIALS", "DEMAND_PARALLELISM", "DEMAND_CANDIDATE_TIMEOUT_S",
        ):
            monkeypatch.delenv(name, raising=False)
        before = {
            objective: app_module._recommendation_trial_budget(objective, 16)
            for objective in ("min_gpus", "throughput_demand", "concurrency_capacity")
        }
        monkeypatch.setenv("PARETO_MAX_TRIALS", "77")
        monkeypatch.setenv("PARETO_PARALLELISM", "3")
        monkeypatch.setenv("PARETO_CANDIDATE_TIMEOUT_S", "2")

        after = {
            objective: app_module._recommendation_trial_budget(objective, 16)
            for objective in ("min_gpus", "throughput_demand", "concurrency_capacity")
        }

        assert after == before


class TestMinGpusTrialBudget:
    """A min_gpus window budget comes from that window's upper bound."""

    def test_budget_grows_with_the_window_upper_bound(self, monkeypatch):
        monkeypatch.delenv("MIN_GPUS_MAX_TRIALS", raising=False)
        monkeypatch.delenv("MIN_GPUS_PARALLELISM", raising=False)

        assert app_module._recommendation_trial_budget("min_gpus", 8)[:2] == (8, 4)
        assert app_module._recommendation_trial_budget("min_gpus", 16)[:2] == (16, 4)

    def test_a_large_window_is_capped(self, monkeypatch):
        monkeypatch.setenv("MIN_GPUS_MAX_TRIALS", "32")
        monkeypatch.delenv("MIN_GPUS_PARALLELISM", raising=False)

        assert app_module._recommendation_trial_budget("min_gpus", 256)[:2] == (32, 4)

    def test_a_one_gpu_window_needs_one_trial(self):
        assert app_module._recommendation_trial_budget("min_gpus", 1)[:2] == (1, 1)

    def test_the_trial_budget_is_env_configurable(self, monkeypatch):
        monkeypatch.setenv("MIN_GPUS_MAX_TRIALS", "12")
        monkeypatch.setenv("MIN_GPUS_PARALLELISM", "3")
        monkeypatch.setenv("MIN_GPUS_CANDIDATE_TIMEOUT_S", "7")

        assert app_module._recommendation_trial_budget("min_gpus", 16) == (12, 3, 7)


class TestClosedLoopRequestSlice:
    """The replayed request slice grows with the concurrency it must fill."""

    def _request(self, **overrides):
        return app_module.RecommendRequest.model_validate({**VALID_RECOMMEND_BODY, **overrides})

    def test_stop_requests_cover_several_waves(self, monkeypatch):
        monkeypatch.delenv("CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT", raising=False)
        monkeypatch.delenv("CLOSED_LOOP_MAX_REQUESTS", raising=False)

        assert app_module._closed_loop_stop_requests(32) == 192
        assert app_module._closed_loop_stop_requests(1) == 6

    def test_stop_requests_grow_with_the_target(self):
        # The old fixed ceiling of 32 requests could not fill a slot above ~30.
        for target in (40, 64, 128, 512):
            assert app_module._closed_loop_stop_requests(target) >= target

    def test_stop_requests_are_bounded(self, monkeypatch):
        monkeypatch.setenv("CLOSED_LOOP_MAX_REQUESTS", "100")

        assert app_module._closed_loop_stop_requests(512) == 100

    def test_replay_factor_shrinks_the_trial_budget_without_erasing_it(self):
        request = self._request(target_concurrency=64)
        factor = app_module._closed_loop_replay_factor(request)
        trials, _, _ = app_module._recommendation_trial_budget(
            "min_gpus", 64, replay_factor=factor
        )
        baseline, _, _ = app_module._recommendation_trial_budget("min_gpus", 64)

        assert factor > 1
        assert trials < baseline
        assert trials >= app_module._MIN_GPUS_MIN_TRIALS

    def test_replay_factor_does_not_raise_an_explicit_trial_cap(self, monkeypatch):
        monkeypatch.setenv("MIN_GPUS_MAX_TRIALS", "4")
        request = self._request(target_concurrency=32)
        factor = app_module._closed_loop_replay_factor(request)

        trials, _, _ = app_module._recommendation_trial_budget(
            "min_gpus", 16, replay_factor=factor
        )

        assert factor > 1
        # Eight trials is a floor for a truncated budget, not a licence to
        # exceed a budget the deployment set lower.
        assert trials == 4


class TestClosedLoopConcurrencyTarget:
    """A closed-loop answer must hold the concurrency it was asked to size."""

    def _request(self, **overrides):
        return app_module.RecommendRequest.model_validate({**VALID_RECOMMEND_BODY, **overrides})

    def test_open_loop_requests_have_no_closed_loop_target(self):
        body = {**VALID_RECOMMEND_BODY, "target_concurrency": None, "target_request_rate": 10.0}

        assert app_module._concurrency_target(
            app_module.RecommendRequest.model_validate(body)
        ) is None
        assert app_module._concurrency_target(self._request()) == 32

    def test_measured_concurrency_never_echoes_the_target(self):
        request = self._request(target_concurrency=32)
        metrics = {"request_throughput_rps": 2.0, "mean_e2e_latency_ms": 4000.0}

        assert app_module._measured_concurrency(metrics) == 8
        # No measurement is None, not the requested 32: an unmeasured run must
        # not look like one that filled every slot.
        assert app_module._recommendation_concurrency({}, request) is None

    def test_allowance_covers_the_final_wave_only(self):
        allowance = app_module._concurrency_allowance(32)

        assert 1 <= allowance <= 3
        assert app_module._meets_concurrency_target(32, 32 - allowance)
        assert not app_module._meets_concurrency_target(32, 32 - allowance - 1)

    def test_a_replay_that_cannot_fill_the_target_is_never_met(self, monkeypatch):
        monkeypatch.setenv("CLOSED_LOOP_MAX_REQUESTS", "100")
        target = 200

        # The cap cannot generate the requested concurrency, so even a
        # measurement at the cap is not evidence that the target was filled.
        assert app_module._closed_loop_stop_requests(target) == 100
        assert not app_module._meets_concurrency_target(target, 100)

    def test_a_target_above_the_replay_cap_is_rejected_before_searching(self, monkeypatch):
        monkeypatch.setenv("CLOSED_LOOP_MAX_REQUESTS", "100")

        def unexpected(*args, **kwargs):
            raise AssertionError("the search must not start for an unmeasurable target")

        monkeypatch.setattr(app_module, "_discover_fit_floor", unexpected)

        with pytest.raises(HTTPException) as raised:
            app_module._run_min_gpus_windows(self._request(target_concurrency=200))

        assert raised.value.status_code == 422
        assert "CLOSED_LOOP_MAX_REQUESTS" in raised.value.detail
        assert "200" in raised.value.detail

    def test_only_candidates_that_filled_the_target_are_qualified(self):
        result = types.SimpleNamespace(
            selected_candidates=[types.SimpleNamespace(used_gpus=2, metrics={})],
            feasible_candidates=[
                types.SimpleNamespace(
                    used_gpus=2,
                    metrics={"request_throughput_rps": 1.0, "mean_e2e_latency_ms": 1000.0},
                ),
                types.SimpleNamespace(
                    used_gpus=4,
                    metrics={"request_throughput_rps": 8.0, "mean_e2e_latency_ms": 4000.0},
                ),
            ],
        )

        qualified = app_module._concurrency_qualified_candidates(result, self._request())

        assert [candidate.used_gpus for candidate in qualified] == [4]


class TestRunMinGpusWindows:
    def _request(self):
        return app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY)

    def _result(self, used_gpus: int, *, evaluated: int = 2, modes: tuple[str, ...] = ("agg",), metrics: dict | None = None):
        return MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(
                    candidate_id=f"g{used_gpus}-{mode}",
                    used_gpus=used_gpus,
                    metrics=metrics or {},
                    provenance=MockLedgerProvenance(
                        topology={
                            "deployment_mode": mode,
                            "tp": 2,
                            "pp": 1,
                            "attention_dp": 1,
                            "replicas": 1,
                        }
                    ),
                )
                for mode in modes
            ],
            counts=MockRecommendationCounts(
                evaluated=evaluated, feasible=1, timed_out=0
            ),
            provenance=MockRecommendationProvenance(run_id="run-min"),
        )

    def test_starts_with_a_wide_window_at_the_fit_floor(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        windows: list[tuple[int, int] | None] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            return self._result(8)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        result, sweep = app_module._run_min_gpus_windows(self._request())

        assert result is not None
        assert windows == [(8, 16)]
        assert sweep.window_min_gpus == 8
        assert sweep.window_max_gpus == 16
        assert sweep.configured_max_gpus == 32
        assert sweep.effective_max_gpus == 32
        assert sweep.run_id == "run-min"
        assert sweep.evaluated == 2

    def test_the_configured_search_is_the_one_the_ledger_reports(self, monkeypatch):
        # The configured modes and the report share one rule, so this pins them
        # together: if the config stops asking for P/D while the sweep still
        # reports it, the two disagree about what was searched.
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        configs = []

        def fake(request, *, window=None, **kwargs):
            configs.append(
                app_module._aisimulate_recommendation_config(request, window=window)
            )
            return self._result(8, modes=("agg", "disagg"))

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        _result, sweep = app_module._run_min_gpus_windows(self._request())

        assert configs
        assert configs[0].engine.mode.choices == ["aggregated", "disaggregated"]
        # The SDK model does not support `in` (it iterates field/value pairs),
        # so read the dumped fields: a both-modes window must configure both
        # pools, which is what the reported modes claim it searched.
        workers = configs[0].engine.workers.model_dump()
        assert workers["prefill"] is not None
        assert workers["decode"] is not None
        assert sweep.modes_searched == ["agg", "disagg"]

    def test_reports_both_modes_for_the_wide_ladder(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._result(8, modes=("agg", "disagg")),
        )

        _result, sweep = app_module._run_min_gpus_windows(self._request())

        assert sweep.modes_searched == ["agg", "disagg"]

    def test_does_not_report_a_mode_the_ledger_never_evaluated(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        # The window is configured for both modes, but the SDK skipped P/D for
        # it, so only the evaluated mode is reported.
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._result(8, modes=("agg",)),
        )

        _result, sweep = app_module._run_min_gpus_windows(self._request())

        assert sweep.modes_searched == ["agg"]

    def test_reports_one_mode_for_an_aggregated_request(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, **kwargs: self._result(8),
        )
        request = app_module.RecommendRequest.model_validate(
            {**VALID_RECOMMEND_BODY, "mode": "agg"}
        )

        _result, sweep = app_module._run_min_gpus_windows(request)

        assert sweep.modes_searched == ["agg"]

    def test_passes_the_window_parallelism_with_its_trial_budget(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        captured: dict[str, int | None] = {}

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            captured["max_trials"] = max_trials_override
            captured["parallelism"] = parallelism_override
            return self._result(8)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        app_module._run_min_gpus_windows(self._request())

        assert captured["max_trials"] is not None
        assert captured["parallelism"] == min(4, captured["max_trials"])

    def test_expands_past_an_infeasible_window_then_refines(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 4)
        windows: list[tuple[int, int] | None] = []

        class NoViableParallelConfig(Exception):
            pass

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            if window == (4, 16):
                raise NoViableParallelConfig(
                    "no deployment_mode has a viable parallel config"
                )
            return self._result(18 if window == (17, 32) else 17)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        result, sweep = app_module._run_min_gpus_windows(self._request())

        assert result is not None
        assert windows == [(4, 16), (17, 32), (17, 17)]
        assert sweep.window_min_gpus == 4
        assert sweep.window_max_gpus == 32

    def test_an_infeasible_refinement_keeps_the_known_good_candidate(
        self, monkeypatch
    ):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        windows: list[tuple[int, int] | None] = []

        class NoViableParallelConfig(Exception):
            pass

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            if window == (8, 15):
                # TP8 × 2 = 16, so no shape fits below the 16-GPU candidate.
                raise NoViableParallelConfig(
                    "no deployment_mode has a viable parallel config"
                )
            return self._result(16)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        result, sweep = app_module._run_min_gpus_windows(self._request())

        assert result is not None
        assert result.selected_candidates[0].used_gpus == 16
        # The refinement failed, so the known-good 16-GPU result stands and
        # the ladder must not grow past it.
        assert windows == [(8, 16), (8, 15)]
        assert sweep.window_max_gpus == 16

    def test_a_fitting_window_without_an_sla_candidate_still_grows(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 4)
        windows: list[tuple[int, int] | None] = []

        empty = MockLedgerRecommendationResult(
            candidates=[],
            counts=MockRecommendationCounts(evaluated=1, feasible=0, timed_out=0),
        )

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            if window == (17, 32):
                return self._result(32)
            return empty

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        result, sweep = app_module._run_min_gpus_windows(self._request())

        assert result is not None
        # (4, 16) held the model but no SLA candidate; (17, 32) found one and
        # a refinement below it found nothing, so 32 remains the minimum.
        assert windows == [(4, 16), (17, 32), (17, 31)]
        assert sweep.window_min_gpus == 4
        assert sweep.window_max_gpus == 32
        assert sweep.evaluated == 4  # two empty windows + one feasible window

    def test_a_large_floor_raises_the_reported_ceiling(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "8")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_recommendation",
            lambda request, *, window=None, **kwargs: self._result(8),
        )

        _, sweep = app_module._run_min_gpus_windows(self._request())

        assert sweep.configured_max_gpus == 8
        assert sweep.effective_max_gpus == 16

    def test_fit_floor_failure_uses_the_wide_one_gpu_fallback(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: None)
        windows: list[tuple[int, int] | None] = []

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            windows.append(window)
            return self._result(1)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        result, sweep = app_module._run_min_gpus_windows(self._request())

        assert result is not None
        assert windows == [(1, 16)]
        assert sweep.window_min_gpus == 1
        assert sweep.window_max_gpus == 16

    def test_no_fitting_window_is_an_explicit_error(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "8")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 4)

        class NoViableParallelConfig(Exception):
            pass

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            raise NoViableParallelConfig(
                "no deployment_mode has a viable parallel config"
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        with pytest.raises(HTTPException) as raised:
            app_module._run_min_gpus_windows(self._request())

        assert raised.value.status_code == 422
        assert "between 4 and 8 GPUs" in raised.value.detail

    def test_a_cluster_that_cannot_fill_the_target_is_an_explicit_error(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "16")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)
        # One measured in-flight request at a target of 32: the smallest shape
        # cannot admit the requested concurrency, and no larger one was found.
        below_target = {"request_throughput_rps": 1.0, "mean_e2e_latency_ms": 1000.0}

        def fake(request, *, window=None, **kwargs):
            return self._result(8, metrics=below_target)

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        with pytest.raises(HTTPException) as raised:
            app_module._run_min_gpus_windows(self._request())

        assert raised.value.status_code == 422
        assert "sustained 32 concurrent users" in raised.value.detail
        assert "filled 1 in flight" in raised.value.detail

    def test_wall_clock_budget_sets_budget_exhausted(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 4)
        monkeypatch.setattr(app_module, "_min_gpus_search_budget_seconds", lambda: 1)

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            return MockLedgerRecommendationResult(
                candidates=[],
                counts=MockRecommendationCounts(evaluated=8, feasible=0, timed_out=0),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        with pytest.raises(HTTPException) as raised:
            app_module._run_min_gpus_windows(self._request())

        assert raised.value.status_code == 422
        assert "time budget" in raised.value.detail

    def test_a_spent_trial_budget_does_not_mark_the_search_exhausted(self, monkeypatch):
        monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", "32")
        monkeypatch.setattr(app_module, "_discover_fit_floor", lambda *a, **kw: 8)

        def fake(request, *, window=None, max_trials_override=None, parallelism_override=None, candidate_timeout_override=None):
            # Evaluate more trials than the window offered; this is trial
            # spend, not a wall-clock stop.
            return MockLedgerRecommendationResult(
                candidates=[
                    MockLedgerCandidate(candidate_id="g8", used_gpus=8)
                ],
                counts=MockRecommendationCounts(
                    evaluated=max_trials_override + 10, feasible=1, timed_out=0
                ),
            )

        monkeypatch.setattr(app_module, "_run_aisimulate_recommendation", fake)

        _, sweep = app_module._run_min_gpus_windows(self._request())

        assert sweep.budget_exhausted is False
        assert sweep.max_trials is not None
        assert sweep.evaluated is not None
        assert sweep.evaluated > sweep.max_trials


class TestDemandConfigFromRecord:
    def test_maps_aggregated_topology_and_measured_metrics(self):
        record = MockLedgerCandidate(
            used_gpus=4,
            metrics=_demand_metrics(12.0),
            provenance=MockLedgerProvenance(topology={
                "deployment_mode": "agg",
                "tp": 4,
                "pp": 1,
                "attention_dp": 1,
                "replicas": 1,
                "moe_tp": 2,
                "moe_ep": 2,
            }),
        )
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        config = app_module._demand_config_from_record(record, request)

        assert config.total_gpus_needed == 4
        assert config.num_total_gpus == 4
        assert config.replicas_needed == 1
        assert config.tp == 4
        assert config.moe_tp == 2
        assert config.mode == "agg"
        assert config.request_rate == 12.0
        # The replay completed 10 req/s over its full window, with 2 s mean E2E.
        assert config.concurrency == 20
        assert config.prefill_config is None
        assert config.decode_config is None

    def test_maps_disaggregated_topology_into_role_configs(self):
        record = MockLedgerCandidate(
            used_gpus=6,
            metrics=_demand_metrics(9.0),
            provenance=MockLedgerProvenance(topology={
                "deployment_mode": "disagg",
                "prefill_tp": 4,
                "prefill_pp": 1,
                "prefill_attention_dp": 1,
                "prefill_replicas": 1,
                "decode_tp": 2,
                "decode_pp": 1,
                "decode_attention_dp": 1,
                "decode_replicas": 2,
            }),
        )
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        config = app_module._demand_config_from_record(record, request)

        assert config.mode == "disagg"
        # A complete P/D deployment is one scaling unit.
        assert config.num_total_gpus == 6
        assert config.prefill_config is not None
        assert config.prefill_config.tp == 4
        assert config.decode_config is not None
        assert config.decode_config.tp == 2
        assert config.decode_config.num_workers == 2


class TestDemandOutcome:
    def test_overloaded_replay_uses_its_full_window_for_concurrency(self):
        metrics = _demand_metrics(15.889, e2e_ms=3727.36, completed=50)
        record = MockLedgerCandidate(used_gpus=2, metrics=metrics)
        outcome = app_module._demand_outcome(
            record, target_rps=10.0, met=True, best_observed_rps=None, evaluated=1,
        )
        config = app_module._demand_config_from_record(
            record, app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY),
        )

        assert outcome.achieved_rps == pytest.approx(15.889)
        assert outcome.replay_completion_rps == pytest.approx(metrics["output_throughput_tok_s"] / 128)
        assert outcome.observed_concurrency == 27.1
        assert outcome.concurrency_basis == "estimated_in_flight"
        assert config.concurrency == 27
        assert config.tokens_per_second_per_user is None

    def test_reports_replay_derived_window_and_concurrency(self):
        record = MockLedgerCandidate(
            used_gpus=2,
            metrics=_demand_metrics(12.0, e2e_ms=2000.0, window_s=10.0),
        )
        outcome = app_module._demand_outcome(
            record,
            target_rps=10.0,
            met=True,
            best_observed_rps=40.0,
            evaluated=5,
        )

        assert outcome.target_rps == 10.0
        # 120 requests over the 10 s arrival window, excluding the e2e drain.
        assert outcome.achieved_rps == 12.0
        assert outcome.met is True
        assert outcome.best_observed_rps == 40.0
        assert outcome.evaluated_configurations == 5
        assert outcome.replay_window_seconds == 12.0
        assert outcome.replay_completion_rps == 10.0
        assert outcome.observed_concurrency == 20.0
        assert outcome.concurrency_basis == "estimated_in_flight"
        assert outcome.window_seconds == 10.0
        assert outcome.completed_requests == 120
        assert outcome.simulator == "aisim"

    def test_omits_derived_values_when_metrics_are_missing(self):
        record = MockLedgerCandidate(metrics={"request_throughput_rps": 4.0})
        outcome = app_module._demand_outcome(
            record,
            target_rps=10.0,
            met=False,
            best_observed_rps=None,
            evaluated=1,
        )

        assert outcome.achieved_rps == 4.0
        # Falling back to the selected candidate's own rate is explicit.
        assert outcome.best_observed_rps == 4.0
        assert outcome.observed_concurrency is None
        assert outcome.concurrency_basis is None
        assert outcome.replay_completion_rps is None
        assert outcome.window_seconds is None


class TestSweepMeta:
    def test_trial_spend_does_not_set_the_time_budget_flag(self, monkeypatch):
        monkeypatch.setenv("PARETO_MAX_TRIALS", "4")
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        result = MockLedgerRecommendationResult(
            candidates=[MockLedgerCandidate()],
            counts=MockRecommendationCounts(evaluated=4, feasible=1, timed_out=0),
            provenance=MockRecommendationProvenance(run_id="run-42"),
        )

        meta = app_module._sweep_meta(result, request, window=(1, 1024))

        assert meta.run_id == "run-42"
        assert meta.max_trials == 4
        assert meta.evaluated == 4
        # The sampled sweep is bounded by trials; trial spend is visible in
        # max_trials/evaluated and is not a wall-clock exhaustion signal.
        assert meta.budget_exhausted is False
        assert meta.strict_sla is False
        assert meta.window_min_gpus == 1
        assert meta.window_max_gpus == 1024
        assert meta.algorithm in {"random", "bayesian"}

    def test_not_exhausted_when_the_search_stops_early(self, monkeypatch):
        monkeypatch.setenv("PARETO_MAX_TRIALS", "16")
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        result = MockLedgerRecommendationResult(
            candidates=[MockLedgerCandidate(), MockLedgerCandidate(candidate_id="c2")],
            counts=MockRecommendationCounts(evaluated=2, feasible=2, timed_out=0),
        )

        meta = app_module._sweep_meta(result, request, window=(1, 1024))
        assert meta.budget_exhausted is False
        assert meta.evaluated == 2

    def test_falls_back_to_ledger_length_without_counts(self, monkeypatch):
        monkeypatch.setenv("PARETO_MAX_TRIALS", "16")
        request = app_module.RecommendRequest.model_validate(VALID_PARETO_BODY)
        result = MockLedgerRecommendationResult(
            candidates=[MockLedgerCandidate(), MockLedgerCandidate(candidate_id="c2")],
        )

        meta = app_module._sweep_meta(result, request, window=(1, 1024))
        assert meta.evaluated == 2


class TestRecommendDemandEndpoint:
    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_met_demand_returns_200_with_measured_outcome(self, mock_recommend):
        small = MockLedgerCandidate(
            candidate_id="small", used_gpus=1, metrics=_demand_metrics(4.0)
        )
        medium = MockLedgerCandidate(
            candidate_id="medium", used_gpus=2, metrics=_demand_metrics(12.0)
        )
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[small, medium],
            counts=MockRecommendationCounts(evaluated=2),
        )

        resp = client.post("/recommend", json=VALID_DEMAND_BODY)

        assert resp.status_code == 200
        data = resp.json()
        assert data["demand"] is not None
        assert data["demand"]["met"] is True
        assert data["demand"]["target_rps"] == 10.0
        assert data["demand"]["achieved_rps"] == 12.0
        assert data["demand"]["evaluated_configurations"] == 2
        assert data["demand"]["simulator"] == "aisim"
        # The winner, not the SDK's throughput-per-GPU pick, is the response.
        assert data["configs"][0]["total_gpus_needed"] == 2
        assert data["sweep"]["strict_sla"] is False
        # Coverage is the sizes the ledger measured, reported on the shared
        # sweep facts.
        assert data["sweep"]["evaluated_gpus"] == [1, 2]
        assert data["sweep"]["window_min_gpus"] == 1
        # A simulator that models no fabric reports none rather than inventing
        # one.
        assert data["configs"][0]["fabric"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_unmet_demand_returns_200_with_best_observed(self, mock_recommend):
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(candidate_id="a", used_gpus=1, metrics=_demand_metrics(3.0)),
                MockLedgerCandidate(candidate_id="b", used_gpus=4, metrics=_demand_metrics(7.0)),
            ],
            counts=MockRecommendationCounts(evaluated=2),
        )

        resp = client.post("/recommend", json=VALID_DEMAND_BODY)

        assert resp.status_code == 200
        demand = resp.json()["demand"]
        assert demand["met"] is False
        assert demand["achieved_rps"] == 7.0
        assert demand["best_observed_rps"] == 7.0
        assert demand["target_rps"] == 10.0

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_no_feasible_candidate_returns_422(self, mock_recommend):
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(status="infeasible", metrics={}),
                MockLedgerCandidate(candidate_id="c2", status="timed_out", metrics={}),
            ],
        )

        resp = client.post("/recommend", json=VALID_DEMAND_BODY)

        assert resp.status_code == 422
        assert "demand traffic" in resp.json()["detail"]

    def test_rejects_an_enforced_sla_before_running(self):
        body = {**VALID_DEMAND_BODY, "sla_mode": "enforce", "ttft": 1000.0}
        resp = client.post("/recommend", json=body)
        assert resp.status_code == 422

    @patch("tools.api_service.app._build_memory_breakdown", return_value=None)
    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_config_and_memory_use_evaluated_scheduler_limit(self, mock_recommend, mock_memory):
        prediction = app_module._aisimulate_prediction_config(
            app_module.EstimateRequest(**VALID_ESTIMATE_BODY, max_num_seqs=384)
        )
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(
                    used_gpus=2,
                    metrics=_demand_metrics(12.0),
                    prediction_config=prediction.model_dump(),
                ),
            ],
            counts=MockRecommendationCounts(evaluated=1),
        )

        resp = client.post("/recommend?include=config,memory", json=VALID_DEMAND_BODY)

        assert resp.status_code == 200, resp.text
        config = resp.json()["configs"][0]
        assert config["engine"] is None
        assert config["concurrency"] == 20
        assert config["bs"] == config["serving_config"]["max_num_seqs"] == 384
        assert mock_memory.call_args.args[8] == 384


# ─── concurrency-capacity tests ──────────────────────────────────────────────


def _capacity_shape(
    *,
    tp: int = 1,
    dp: int = 1,
    per_rank_tokens: int = 100_000,
    moe_tp: int | None = None,
    moe_ep: int | None = None,
) -> app_module._CapacityShape:
    return app_module._CapacityShape(
        tp=tp,
        dp=dp,
        moe_tp=tp if moe_tp is None else moe_tp,
        moe_ep=dp if moe_ep is None else moe_ep,
        per_rank_tokens=per_rank_tokens,
    )


def _stub_capacity_sdk(monkeypatch):
    """Replace the SDK modules capacity imports lazily (the stub env has no sweeper)."""
    kv_estimate = types.ModuleType("aisim.sweeper.kv_estimate")
    kv_estimate.resolve_backend_version = lambda system, backend: "0.24.0"
    monkeypatch.setitem(sys.modules, "aisim.sweeper", types.ModuleType("aisim.sweeper"))
    monkeypatch.setitem(sys.modules, "aisim.sweeper.kv_estimate", kv_estimate)


class TestCapacityRequestValidation:
    def test_capacity_accepts_a_whole_sequence_target_without_an_sla(self):
        request = app_module.RecommendRequest.model_validate(VALID_CAPACITY_BODY)
        assert request.objective == "concurrency_capacity"
        assert request.target_concurrency == 32
        assert request.sla_mode == "none"

    def test_capacity_accepts_blis(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "simulator": "blis"}
        )
        assert request.simulator == "blis"
        assert request.objective == "concurrency_capacity"
        assert request.target_concurrency == 32

    def test_capacity_rejects_an_enforced_sla(self):
        with pytest.raises(ValueError, match="sla_mode='none'"):
            app_module.RecommendRequest.model_validate(
                {**VALID_CAPACITY_BODY, "sla_mode": "enforce"}
            )

    def test_capacity_rejects_an_arrival_rate(self):
        with pytest.raises(ValueError, match="does not accept target_request_rate"):
            app_module.RecommendRequest.model_validate(
                {**VALID_CAPACITY_BODY, "target_request_rate": 10.0}
            )

    def test_capacity_requires_concurrency(self):
        body = {**VALID_CAPACITY_BODY}
        del body["target_concurrency"]
        with pytest.raises(ValueError, match="requires target_concurrency"):
            app_module.RecommendRequest.model_validate(body)

    @pytest.mark.parametrize("target", [0, -1, 2.5])
    def test_capacity_requires_a_positive_whole_number(self, target):
        with pytest.raises(ValueError, match="positive whole number"):
            app_module.RecommendRequest.model_validate(
                {**VALID_CAPACITY_BODY, "target_concurrency": target}
            )

    def test_capacity_rejects_latency_targets(self):
        for field_name, value in (("ttft", 1000.0), ("tpot", 30.0), ("request_latency", 3000.0)):
            with pytest.raises(ValueError, match="does not accept"):
                app_module.RecommendRequest.model_validate(
                    {**VALID_CAPACITY_BODY, field_name: value}
                )


class TestCapacityContextTokens:
    def test_max_seq_len_is_the_residency_bound(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "max_seq_len": 8192}
        )
        assert app_module._capacity_context_tokens(request) == 8192

    def test_falls_back_to_isl_plus_osl_and_keeps_the_peak_context(self):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "isl": 2048, "osl": 128, "prefix": 1024}
        )
        assert app_module._capacity_context_tokens(request) == 2176

    @pytest.mark.parametrize(
        ("prefix", "context", "expected"),
        [
            (0, 2176, 0),
            (1024, 2176, 1024),
            (2176, 2176, 0),
            (3000, 2176, 0),
        ],
    )
    def test_prefix_credit_is_stored_once_per_rank_only_when_it_shortens(
        self, prefix, context, expected
    ):
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "prefix": prefix}
        )
        assert app_module._capacity_prefix_credit(request, context) == expected


class TestCapacityCandidatePrefixCredit:
    def test_additional_sequences_need_only_the_suffix(self):
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=1, per_rank_tokens=10_000),
            replicas=1,
            context_tokens=1000,
            prefix_tokens=800,
        )
        assert candidate.suffix_tokens == 200
        # 9,200 free tokens / 200-token suffixes = 46 sequences, not 10.
        assert candidate.capacity_sequences == 46

    def test_a_pool_smaller_than_the_prefix_holds_nothing(self):
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=1, per_rank_tokens=500),
            replicas=1,
            context_tokens=1000,
            prefix_tokens=800,
        )
        assert candidate.capacity_sequences == 0

    def test_replicas_scale_the_prefix_aware_count(self):
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=1, per_rank_tokens=10_000),
            replicas=3,
            context_tokens=1000,
            prefix_tokens=800,
        )
        assert candidate.capacity_sequences == 138

    def test_attention_dp_charges_the_prefix_on_every_rank(self):
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, dp=4, per_rank_tokens=10_000),
            replicas=1,
            context_tokens=1000,
            prefix_tokens=800,
        )
        # Each of the four ranks caches the 800-token prefix against its own
        # 10,000-token budget: (10,000 - 800) // 200 = 46 per rank, 184 total.
        # Charging the prefix once against the pooled 40,000 tokens would
        # wrongly claim 196.
        assert candidate.capacity_sequences == 184


class TestPrefixValidation:
    def test_capacity_rejects_a_prefix_longer_than_isl(self):
        response = client.post(
            "/recommend", json={**VALID_CAPACITY_BODY, "prefix": 3000}
        )

        assert response.status_code == 422
        assert response.json()["detail"] == (
            "prefix must not exceed isl: got prefix=3000 and isl=2048. "
            "A cached prefix is part of the input, not additional to it."
        )

    def test_capacity_rejects_a_prefix_longer_than_the_context(self):
        response = client.post(
            "/recommend",
            json={**VALID_CAPACITY_BODY, "prefix": 1024, "max_seq_len": 512},
        )

        assert response.status_code == 422
        assert response.json()["detail"].startswith(
            "prefix must not exceed max_seq_len"
        )

    def test_recommend_checks_pool_limits_when_the_mode_is_omitted(self):
        # No mode means the search may still evaluate P/D candidates, so a pool
        # limit the request supplies is a context the prefix must fit.
        response = client.post(
            "/recommend",
            json={
                **VALID_PARETO_BODY,
                "prefix": 1024,
                "prefill_max_seq_len": 512,
            },
        )

        assert response.status_code == 422
        assert response.json()["detail"].startswith(
            "prefix must not exceed prefill_max_seq_len"
        )

    def test_predict_rejects_a_prefix_longer_than_isl(self):
        response = client.post(
            "/predict", json={**VALID_ESTIMATE_BODY, "prefix": 5000}
        )

        assert response.status_code == 422
        assert response.json()["detail"].startswith("prefix must not exceed isl")

    def test_predict_rejects_a_prefix_longer_than_the_context(self):
        response = client.post(
            "/predict",
            json={**VALID_ESTIMATE_BODY, "prefix": 1024, "max_seq_len": 512},
        )

        assert response.status_code == 422
        assert response.json()["detail"].startswith(
            "prefix must not exceed max_seq_len"
        )

    def test_predict_rejects_a_prefix_longer_than_a_disaggregated_pool(self):
        response = client.post(
            "/predict",
            json={
                **VALID_ESTIMATE_BODY,
                "mode": "disagg",
                "prefix": 1024,
                "decode_max_seq_len": 512,
            },
        )

        assert response.status_code == 422
        assert response.json()["detail"].startswith(
            "prefix must not exceed decode_max_seq_len"
        )


class TestSelectCapacity:
    def _aggregate(self, shapes, *, target=100, context=1000, lower=1, upper=8, prefix=0):
        return app_module._capacity_aggregate_candidates(
            shapes,
            target_concurrency=target,
            context_tokens=context,
            lower_gpus=lower,
            upper_gpus=upper,
            prefix_tokens=prefix,
        )

    def _select(self, shapes, *, target=100, context=1000, lower=1, upper=8, prefix=0):
        fitting, best_effort, minimum = self._aggregate(
            shapes, target=target, context=context, lower=lower, upper=upper, prefix=prefix
        )
        selected = app_module._select_capacity_options(
            aggregate_fitting=fitting,
            aggregate_best_effort=best_effort,
            disagg_candidates=[],
            option_count=6,
        )
        return selected, minimum

    def test_picks_the_fewest_gpus_that_hold_the_target(self):
        selected, minimum = self._select([
            _capacity_shape(tp=1, per_rank_tokens=100_000),
            _capacity_shape(tp=2, per_rank_tokens=300_000),
        ])
        role, winner = selected[0]
        assert role == "minimum"
        assert winner.shape.tp == 1
        assert winner.replicas == 1
        assert winner.total_gpus == 1
        assert winner.capacity_sequences == 100
        assert minimum == 1

    def test_attention_dp_multiplies_capacity_per_replica(self):
        shape = _capacity_shape(tp=2, dp=4, per_rank_tokens=30_000)
        candidate = app_module._CapacityCandidate(shape=shape, replicas=2, context_tokens=1000)
        assert candidate.total_gpus == 16
        assert candidate.capacity_tokens == 240_000
        assert candidate.capacity_sequences == 240

    def test_adds_replicas_to_reach_the_target(self):
        selected, minimum = self._select(
            [_capacity_shape(tp=2, per_rank_tokens=40_000)], upper=16
        )
        winner = selected[0][1]
        assert winner.replicas == 3
        assert winner.total_gpus == 6
        assert winner.capacity_sequences == 120
        assert minimum == 2

    def test_lower_bound_is_met_with_replicas_not_a_bigger_shape(self):
        selected, minimum = self._select(
            [_capacity_shape(tp=1, per_rank_tokens=100_000)], lower=8, upper=8
        )
        winner = selected[0][1]
        # The shape stays a one-GPU worker; only the replica count grows.
        assert winner.shape.gpus_per_worker == 1
        assert winner.replicas == 8
        assert winner.total_gpus == 8
        assert minimum == 8

    def test_sequences_cannot_span_replicas(self):
        fitting, _best_effort, minimum = self._aggregate(
            [_capacity_shape(tp=1, per_rank_tokens=10_000)],
            target=9,
            context=2176,
            upper=4,
        )
        winner = min(fitting, key=app_module._capacity_order)
        # Each replica holds 4 whole sequences, so 9 need 3 replicas (12).
        # Pooled-token math would pick 2 replicas and claim 9 fit.
        assert winner.replicas == 3
        assert winner.capacity_sequences == 12
        assert minimum == 1

    def test_shape_that_cannot_hold_one_sequence_is_not_a_candidate(self):
        fitting, best_effort, minimum = self._aggregate(
            [_capacity_shape(tp=1, per_rank_tokens=2_000)],
            target=1,
            context=2176,
            upper=4,
        )
        assert fitting == []
        assert best_effort == []
        assert minimum is None

    def test_target_miss_reports_the_largest_deployment_inside_the_window(self):
        _fitting, best_effort, minimum = self._aggregate(
            [_capacity_shape(tp=1, per_rank_tokens=10_000)], upper=4
        )
        winner = min(best_effort, key=app_module._capacity_shortfall_order)
        assert winner.total_gpus == 4
        assert winner.capacity_sequences == 40
        assert minimum == 1

    def test_shared_prefix_reduces_the_replicas_a_target_needs(self):
        selected, minimum = self._select(
            [_capacity_shape(tp=1, per_rank_tokens=10_000)],
            target=100,
            context=1000,
            upper=8,
            prefix=800,
        )
        winner = selected[0][1]
        assert winner.prefix_tokens == 800
        # 9,200 free tokens hold 46 sequences of the 200-token suffix, so three
        # replicas reach 138 instead of the ten replicas the full context needs.
        assert winner.replicas == 3
        assert winner.capacity_sequences == 138
        assert minimum == 1

    def test_prefix_does_not_change_the_one_sequence_floor(self):
        _fitting, _best_effort, minimum = self._aggregate(
            [_capacity_shape(tp=1, per_rank_tokens=2_100)],
            target=1,
            context=2_176,
            upper=1,
            prefix=1_000,
        )
        # Holding one sequence still costs the full context: prefix (1,000) plus
        # suffix (1,176) is 2,176, so a 2,100-token pool holds nothing whether or
        # not a prefix is cached.
        assert minimum is None

    def test_returns_none_when_the_window_cannot_fit_any_shape(self):
        _fitting, _best_effort, minimum = self._aggregate(
            [_capacity_shape(tp=2, per_rank_tokens=100_000)], target=10, lower=3, upper=3
        )
        assert minimum is None

    def test_selection_does_not_depend_on_shape_order(self):
        shapes = [
            _capacity_shape(tp=1, per_rank_tokens=10_000),
            _capacity_shape(tp=2, per_rank_tokens=60_000),
            _capacity_shape(tp=4, per_rank_tokens=160_000),
        ]

        def selection(order):
            selected, minimum = self._select(order, upper=16)
            return [
                (role, candidate.shape.tp, candidate.replicas, candidate.total_gpus)
                for role, candidate in selected
            ], minimum

        forward, forward_minimum = selection(shapes)
        backward, backward_minimum = selection(list(reversed(shapes)))

        assert forward == backward
        # The 4-GPU tie is broken by more capacity per replica, not list order.
        assert forward[0] == ("minimum", 4, 1, 4)
        assert forward_minimum == backward_minimum == 1


class TestCapacityConfig:
    def _prediction(self, **summary):
        prediction = MagicMock()
        prediction.summary = summary
        prediction.warnings = []
        return prediction

    def _config(self, *, replicas=3, prediction=None):
        request = app_module.RecommendRequest.model_validate(VALID_CAPACITY_BODY)
        return app_module._capacity_config(
            request,
            backend_version="0.24.0",
            candidate=app_module._CapacityCandidate(
                shape=_capacity_shape(tp=2, dp=1, per_rank_tokens=100_000),
                replicas=replicas,
                context_tokens=1000,
            ),
            target_concurrency=100,
            prediction=prediction,
        )

    def test_reports_cluster_totals_with_one_replica_as_the_scalable_unit(self):
        config = self._config(prediction=self._prediction(
            output_throughput_tok_s=250.0,
            power_w=700.0,
            ttft_ms=100.0,
            tpot_ms=20.0,
            e2e_latency_ms=2100.0,
            memory_gb=80.0,
            gemm="bf16",
            kvcache="auto",
        ))
        assert config.total_gpus_needed == 6
        assert config.num_total_gpus == 2
        assert config.replicas_needed == 3
        assert config.tp == 2
        assert config.bs == 100
        assert config.concurrency == 100
        assert config.tokens_per_second == 750.0
        assert config.tokens_per_second_per_gpu == 125.0
        assert config.tokens_per_second_per_user == 7.5
        assert config.power_w == 2100.0
        assert config.mode == "agg"
        assert config.simulator == "aisim"

    def test_no_simulation_leaves_performance_empty_but_sizing_intact(self):
        config = self._config(prediction=None)
        assert config.total_gpus_needed == 6
        assert config.tokens_per_second is None
        assert config.ttft is None
        assert config.power_w is None


class TestCapacityOptionEngine:
    """The probe runs one worker; the option's replica count is what deploys."""

    def _engine(self, mode: str = "agg"):
        role = {
            "replicas": {"value": 1, "source": "evaluated"},
            "tensor_parallel_size": {"value": 2, "source": "evaluated"},
            "pipeline_parallel_size": {"value": 1, "source": "evaluated"},
            "data_parallel_size": {"value": 1, "source": "evaluated"},
            "context_parallel_size": {"value": 1, "source": "evaluated"},
            "decode_context_parallel_size": {"value": 1, "source": "evaluated"},
            "moe_tensor_parallel_size": {"value": 1, "source": "evaluated"},
            "moe_expert_parallel_size": {"value": 1, "source": "evaluated"},
            "max_model_len": {"value": 4096, "source": "evaluated"},
            "max_num_seqs": {"value": 64, "source": "evaluated"},
            "max_num_batched_tokens": {"value": 8192, "source": "evaluated"},
            "block_size": {"value": 64, "source": "evaluated"},
            "gpu_memory_utilization": {"value": 0.9, "source": "evaluated"},
            "enable_prefix_caching": {"value": True, "source": "evaluated"},
            "enable_chunked_prefill": {"value": None, "source": "not-modeled"},
            "kv_cache_dtype": {"value": None, "source": "backend-default"},
            "quantization": {"value": None, "source": "backend-default"},
        }
        engine = {
            "model": "Qwen/Qwen3-32B",
            "backend": "vllm",
            "backend_version": "0.24.0",
            "mode": mode,
        }
        if mode == "agg":
            engine["agg"] = dict(role)
        else:
            engine["prefill"] = dict(role)
            engine["decode"] = dict(role)
        return app_module.EngineSection.model_validate(engine)

    def test_an_aggregate_option_reports_its_own_replicas(self):
        engine = self._engine("agg")
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, dp=1, per_rank_tokens=100_000),
            replicas=3,
            context_tokens=1000,
        )

        merged = app_module._engine_with_option_replicas(engine, candidate)

        assert merged.agg.replicas.value == 3
        assert merged.agg.replicas.source == "evaluated"
        assert merged.agg.max_num_seqs.value == 64
        assert engine.agg.replicas.value == 1

    def test_a_disaggregated_option_reports_each_pool_replicas(self):
        engine = self._engine("disagg")
        candidate = app_module._DisaggCapacityCandidate(
            prefill=app_module._CapacityCandidate(
                shape=_capacity_shape(tp=1), replicas=1, context_tokens=1000
            ),
            decode=app_module._CapacityCandidate(
                shape=_capacity_shape(tp=2), replicas=4, context_tokens=1000
            ),
        )

        merged = app_module._engine_with_option_replicas(engine, candidate)

        assert merged.prefill.replicas.value == 1
        assert merged.decode.replicas.value == 4


class TestCapacityOptionSelection:
    def _aggregate(self, shapes, *, target=100, context=1000, lower=1, upper=16):
        return app_module._capacity_aggregate_candidates(
            shapes,
            target_concurrency=target,
            context_tokens=context,
            lower_gpus=lower,
            upper_gpus=upper,
        )

    def test_ranks_minimum_ties_and_larger_options(self):
        shapes = [
            _capacity_shape(tp=2, per_rank_tokens=100_000),
            _capacity_shape(tp=1, dp=2, per_rank_tokens=50_000),
        ]
        fitting, best_effort, minimum = self._aggregate(shapes)
        assert minimum == 2
        selected = app_module._select_capacity_options(
            aggregate_fitting=fitting,
            aggregate_best_effort=best_effort,
            disagg_candidates=[],
            option_count=6,
        )
        roles = [role for role, _candidate in selected]
        assert roles[0] == "minimum"
        assert "same_gpus" in roles
        assert "larger" in roles
        assert selected[0][1].total_gpus == 2
        assert len(selected) <= 6

    def test_option_count_limits_the_comparison(self):
        shapes = [_capacity_shape(tp=1, per_rank_tokens=100_000)]
        fitting, best_effort, _minimum = self._aggregate(shapes)
        selected = app_module._select_capacity_options(
            aggregate_fitting=fitting,
            aggregate_best_effort=best_effort,
            disagg_candidates=[],
            option_count=2,
        )
        assert len(selected) == 2

    def test_disaggregated_options_are_added_as_larger_alternatives(self):
        shapes = [_capacity_shape(tp=2, per_rank_tokens=100_000)]
        fitting, best_effort, _minimum = self._aggregate(shapes)
        prefill = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=1000,
        )
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=1000,
        )
        disagg = app_module._DisaggCapacityCandidate(prefill=prefill, decode=decode)
        selected = app_module._select_capacity_options(
            aggregate_fitting=fitting,
            aggregate_best_effort=best_effort,
            disagg_candidates=[disagg],
            option_count=8,
        )
        roles = [role for role, _candidate in selected]
        assert "disaggregated" in roles
        disagg_index = roles.index("disaggregated")
        assert selected[disagg_index][1].total_gpus == 6
        assert roles[0] == "minimum"

    def test_best_effort_is_used_when_the_target_does_not_fit(self):
        shapes = [_capacity_shape(tp=1, per_rank_tokens=10_000)]
        fitting, best_effort, minimum = self._aggregate(shapes, upper=4)
        assert fitting == []
        assert minimum == 1
        selected = app_module._select_capacity_options(
            aggregate_fitting=fitting,
            aggregate_best_effort=best_effort,
            disagg_candidates=[],
            option_count=4,
        )
        assert [role for role, _candidate in selected] == ["shortfall"]
        assert selected[0][1].total_gpus == 4


class TestCapacityDisaggOutcome:
    def _candidate(self):
        prefill = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=1000,
        )
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=1000,
        )
        return app_module._DisaggCapacityCandidate(prefill=prefill, decode=decode)

    def test_outcome_reports_the_decode_pool_as_the_resident_side(self):
        outcome = app_module._capacity_option_outcome(
            candidate=self._candidate(),
            context_tokens=1000,
            target_concurrency=100,
            minimum_gpus=2,
            evaluated_shapes=2,
            feasible_shapes=2,
            prediction=MagicMock(),
            unavailable_reason=None,
        )
        assert outcome.mode == "disagg"
        assert outcome.prefill_gpus == 2
        assert outcome.decode_gpus == 4
        assert outcome.prefill_replicas == 1
        assert outcome.decode_replicas == 2
        assert outcome.replicas == 2
        assert outcome.per_rank_tokens == 200_000
        assert outcome.fits is True

    def test_outcome_credits_the_shared_prefix_on_the_decode_pool(self):
        # The decode pool holds resident sequences, so it is the side that
        # stores the prefix once and charges each additional sequence its suffix.
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=1000,
            prefix_tokens=800,
        )
        candidate = app_module._DisaggCapacityCandidate(
            prefill=app_module._CapacityCandidate(
                shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
                replicas=1,
                context_tokens=1000,
            ),
            decode=decode,
        )
        outcome = app_module._capacity_option_outcome(
            candidate=candidate,
            context_tokens=1000,
            target_concurrency=2000,
            minimum_gpus=2,
            evaluated_shapes=2,
            feasible_shapes=2,
            prediction=MagicMock(),
            unavailable_reason=None,
        )
        # 2 replicas x (200,000 - 800) // 200 = 1,992 of 2,000.
        assert outcome.shared_prefix_tokens == 800
        assert outcome.capacity_sequences == 1_992
        assert outcome.shortfall_sequences == 8
        assert outcome.shortfall_tokens == 8 * 200

    def test_disagg_config_sums_pool_gpus_and_keeps_one_scalable_unit(self):
        request = app_module.RecommendRequest.model_validate(VALID_CAPACITY_BODY)
        config = app_module._capacity_disagg_config(
            request,
            backend_version="0.24.0",
            candidate=self._candidate(),
            target_concurrency=100,
            prediction=None,
        )
        assert config.mode == "disagg"
        assert config.total_gpus_needed == 6
        assert config.num_total_gpus == 6
        assert config.replicas_needed == 1
        assert config.prefill_config is not None
        assert config.decode_config is not None
        assert config.prefill_config.num_workers == 1
        assert config.decode_config.num_workers == 2
        assert config.prefill_config.tp == 2
        assert config.decode_config.tp == 2


class TestRunCapacityRecommendation:
    def _run(self, monkeypatch, shapes, *, prediction=None, reason=None, disagg=None, **overrides):
        _stub_capacity_sdk(monkeypatch)
        max_candidate_gpus = overrides.pop("max_candidate_gpus", None)
        if max_candidate_gpus is not None:
            monkeypatch.setenv("AISIMULATORS_MAX_CANDIDATE_GPUS", str(max_candidate_gpus))
        monkeypatch.setattr(app_module, "_capacity_shapes", lambda *args, **kwargs: shapes)
        monkeypatch.setattr(
            app_module, "_capacity_disagg_candidates", lambda *args, **kwargs: disagg or []
        )
        monkeypatch.setattr(
            app_module, "_capacity_prediction", lambda *args, **kwargs: (prediction, reason)
        )
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, **overrides}
        )
        return app_module._run_capacity_recommendation(request, include=set())

    def _available_prediction(self):
        prediction = MagicMock()
        prediction.summary = {"output_throughput_tok_s": 250.0, "power_w": 700.0}
        prediction.warnings = []
        return prediction

    def test_capacity_is_decided_by_kv_residency_not_the_simulation(self, monkeypatch):
        config, capacity, _sweep, options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=100_000)],
            prediction=self._available_prediction(),
            max_candidate_gpus=8,
        )
        assert capacity.fits is True
        assert capacity.capacity_sequences == 45  # 100_000 // 2_176
        assert capacity.target_concurrency == 32
        assert capacity.context_per_sequence_tokens == 2176
        assert capacity.performance_available is True
        assert capacity.performance_unavailable_reason is None
        assert config.total_gpus_needed == 1
        assert config.replicas_needed == 1
        assert config.tokens_per_second == 250.0
        assert options[0].role == "minimum"
        assert options[0].config is config

    def test_capacity_reports_one_mode_without_a_pd_option(self, monkeypatch):
        _config, _capacity, sweep, _options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=100_000)],
            prediction=self._available_prediction(),
            max_candidate_gpus=8,
        )
        # Nothing disaggregated was simulated, so the search covered one mode.
        assert sweep.modes_searched == ["agg"]

    def test_capacity_reports_both_modes_when_it_simulated_a_pd_option(self, monkeypatch):
        shapes = [_capacity_shape(tp=2, per_rank_tokens=100_000)]
        prefill = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=2176,
        )
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=2176,
        )
        disagg = app_module._DisaggCapacityCandidate(prefill=prefill, decode=decode)
        _config, _capacity, sweep, options = self._run(
            monkeypatch,
            shapes,
            disagg=[disagg],
            prediction=self._available_prediction(),
            max_candidate_gpus=16,
        )
        # A returned P/D comparison option is evidence that a disaggregated
        # deployment was simulated, so the search covered both modes.
        assert any(option.role == "disaggregated" for option in options)
        assert sweep.modes_searched == ["agg", "disagg"]

    def test_capacity_reports_pd_coverage_when_truncation_hides_the_option(self, monkeypatch):
        shapes = [_capacity_shape(tp=2, per_rank_tokens=100_000)]
        prefill = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=2176,
        )
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=2176,
        )
        disagg = app_module._DisaggCapacityCandidate(prefill=prefill, decode=decode)
        _config, _capacity, sweep, options = self._run(
            monkeypatch,
            shapes,
            disagg=[disagg],
            prediction=self._available_prediction(),
            max_candidate_gpus=16,
            top_n=1,
        )
        # The top-N cut keeps only the aggregate minimum, but the disaggregated
        # enumeration still ran, so the search covered both modes.
        assert options
        assert all(option.role != "disaggregated" for option in options)
        assert sweep.modes_searched == ["agg", "disagg"]

    def test_gpus_over_minimum_is_measured_from_the_fitting_minimum(self, monkeypatch):
        _config, capacity, _sweep, options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=20_000)],
            prediction=self._available_prediction(),
            max_candidate_gpus=8,
        )
        # One GPU holds a single 2_176-token sequence, but the target needs four.
        assert capacity.minimum_gpus == 1
        assert options[0].role == "minimum"
        assert options[0].config.total_gpus_needed == 4
        assert options[0].gpus_over_minimum == 0
        assert any(option.gpus_over_minimum > 0 for option in options[1:])

    def test_target_miss_is_still_200_shaped_data_with_a_shortfall(self, monkeypatch):
        config, capacity, _sweep, _options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=25_000)],
            prediction=self._available_prediction(),
            target_concurrency=100,
            max_candidate_gpus=4,
        )
        # 4 replicas × 25_000 tokens hold 11 whole sequences each, so 44 of
        # the 100 requested sequences — not the 45 the pooled tokens suggest.
        assert capacity.fits is False
        assert capacity.capacity_sequences == 44
        assert capacity.shortfall_sequences == 56
        assert capacity.shortfall_tokens == 56 * 2176
        assert capacity.minimum_gpus == 1
        assert config.total_gpus_needed == 4
        assert config.replicas_needed == 4

    def test_shared_prefix_is_reported_and_the_shortfall_uses_the_suffix(self, monkeypatch):
        _config, capacity, _sweep, _options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=10_000)],
            prediction=self._available_prediction(),
            target_concurrency=100,
            prefix=2_000,
            max_candidate_gpus=2,
        )
        # 2 replicas × 45 suffix sequences = 90 of 100; each missing sequence
        # needs 2,176 − 2,000 = 176 tokens, not the full context.
        assert capacity.shared_prefix_tokens == 2_000
        assert capacity.capacity_sequences == 90
        assert capacity.shortfall_sequences == 10
        assert capacity.shortfall_tokens == 10 * 176

    def test_performance_gap_keeps_the_capacity_answer_and_adds_a_warning(self, monkeypatch):
        config, capacity, _sweep, options = self._run(
            monkeypatch,
            [_capacity_shape(tp=1, per_rank_tokens=100_000)],
            prediction=None,
            reason="no timing coverage",
            max_candidate_gpus=8,
        )
        assert capacity.fits is True
        assert capacity.performance_available is False
        assert capacity.performance_unavailable_reason == "no timing coverage"
        assert config.tokens_per_second is None
        assert any(
            "Performance simulation was unavailable" in warning
            for warning in config.warnings
        )
        assert options[0].capacity.performance_available is False
        assert options[0].capacity.performance_unavailable_reason == "no timing coverage"

    def test_disaggregated_candidates_become_larger_options(self, monkeypatch):
        shapes = [_capacity_shape(tp=2, per_rank_tokens=100_000)]
        prefill = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=2176,
        )
        decode = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=2, per_rank_tokens=200_000),
            replicas=2,
            context_tokens=2176,
        )
        disagg = app_module._DisaggCapacityCandidate(prefill=prefill, decode=decode)
        _config, _capacity, _sweep, options = self._run(
            monkeypatch,
            shapes,
            disagg=[disagg],
            prediction=self._available_prediction(),
            max_candidate_gpus=16,
        )
        assert next(option.role for option in options) == "minimum"
        disagg_option = next(option for option in options if option.role == "disaggregated")
        assert disagg_option.capacity.mode == "disagg"
        assert disagg_option.config.mode == "disagg"
        assert disagg_option.gpus_over_minimum > 0

    def test_sweep_reports_an_exhaustive_deterministic_enumeration(self, monkeypatch):
        shapes = [
            _capacity_shape(tp=1, per_rank_tokens=100_000),
            _capacity_shape(tp=2, per_rank_tokens=300_000),
        ]
        _config, _capacity, sweep, _options = self._run(
            monkeypatch, shapes, max_candidate_gpus=8
        )
        assert sweep.algorithm == "enumerate"
        assert sweep.evaluated == 2
        assert sweep.feasible == 2
        assert sweep.max_trials == 2
        assert sweep.budget_exhausted is False
        assert sweep.strict_sla is False
        assert (sweep.window_min_gpus, sweep.window_max_gpus) == (1, 8)
        assert sweep.configured_max_gpus == 8
        assert sweep.effective_max_gpus == 8

    def test_empty_shape_space_names_the_budget(self, monkeypatch):
        with pytest.raises(HTTPException) as excinfo:
            self._run(monkeypatch, [], max_candidate_gpus=8)
        assert excinfo.value.status_code == 422
        assert "no aggregated parallel configuration" in excinfo.value.detail
        assert "1-8 GPUs" in excinfo.value.detail

    def test_shape_above_the_ceiling_is_an_explicit_error(self, monkeypatch):
        with pytest.raises(HTTPException) as excinfo:
            self._run(
                monkeypatch,
                [_capacity_shape(tp=8, per_rank_tokens=100_000)],
                max_candidate_gpus=4,
            )
        assert excinfo.value.status_code == 422
        assert "holds even one" in excinfo.value.detail
        assert "1-4 GPUs" in excinfo.value.detail


class TestCapacityPredictionPrefix:
    def test_aggregate_replay_forwards_the_requested_prefix(self, monkeypatch):
        seen: list[app_module.EstimateRequest] = []
        monkeypatch.setattr(
            app_module, "_backend_memory_fraction", lambda *_args, **_kwargs: 0.9
        )
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_prediction",
            lambda req, _include: seen.append(req) or MagicMock(),
        )
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "prefix": 1024}
        )
        candidate = app_module._CapacityCandidate(
            shape=_capacity_shape(tp=1, per_rank_tokens=100_000),
            replicas=1,
            context_tokens=2176,
            prefix_tokens=1024,
        )

        _prediction, reason = app_module._capacity_prediction(
            request,
            "Qwen/Qwen3-32B",
            backend_version="0.24.0",
            candidate=candidate,
            target_concurrency=32,
        )

        assert reason is None
        assert seen[0].prefix == 1024

    def test_disaggregated_replay_forwards_the_requested_prefix(self, monkeypatch):
        seen: list[app_module.EstimateRequest] = []
        monkeypatch.setattr(
            app_module, "_backend_memory_fraction", lambda *_args, **_kwargs: 0.9
        )
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_prediction",
            lambda req, _include: seen.append(req) or MagicMock(),
        )
        request = app_module.RecommendRequest.model_validate(
            {**VALID_CAPACITY_BODY, "prefix": 1024}
        )
        shape = _capacity_shape(tp=2, per_rank_tokens=100_000)
        candidate = app_module._DisaggCapacityCandidate(
            prefill=app_module._CapacityCandidate(shape, 1, 2176),
            decode=app_module._CapacityCandidate(shape, 2, 2176, 1024),
        )

        _prediction, reason = app_module._capacity_prediction(
            request,
            "Qwen/Qwen3-32B",
            backend_version="0.24.0",
            candidate=candidate,
            target_concurrency=32,
        )

        assert reason is None
        assert seen[0].prefix == 1024


class TestCapacitySimulationBudget:
    def test_abandoned_simulation_holds_its_process_slot(self, monkeypatch):
        slots = threading.BoundedSemaphore(2)
        monkeypatch.setattr(app_module, "_CAPACITY_SIMULATION_SLOTS", slots)
        monkeypatch.setattr(app_module, "_CAPACITY_OPTION_SIMULATION_BUDGET_S", 0.5)
        started = threading.Semaphore(0)
        release = threading.Event()

        def blocking_prediction(*_args, **_kwargs):
            started.release()
            assert release.wait(timeout=10)
            return (None, None)

        monkeypatch.setattr(app_module, "_capacity_prediction", blocking_prediction)
        request = app_module.RecommendRequest.model_validate(VALID_CAPACITY_BODY)

        results = app_module._simulate_capacity_option_predictions(
            request,
            "Qwen/Qwen3-32B",
            backend_version="0.24.0",
            candidates=[MagicMock() for _ in range(3)],
            target_concurrency=32,
        )

        assert started.acquire(timeout=2)
        assert started.acquire(timeout=2)
        # The response budget expired and the request returned, but both
        # abandoned simulations still occupy their process-wide slots.
        assert slots.acquire(blocking=False) is False
        assert slots.acquire(blocking=False) is False
        assert all(reason is not None for _prediction, reason in results.values())

        release.set()
        # Slots are only returned once the abandoned simulations finish.
        assert slots.acquire(timeout=10)
        slots.release()
        assert slots.acquire(timeout=10)
        slots.release()


class TestRecommendCapacityEndpoint:
    @patch("tools.api_service.app._run_capacity_recommendation")
    def test_capacity_is_200_with_a_capacity_block_and_enumeration_sweep(self, mock_run):
        config = app_module.RecommendConfig(total_gpus_needed=4, replicas_needed=2)
        capacity = app_module.CapacityOutcome(
            target_concurrency=32,
            context_per_sequence_tokens=2176,
            shared_prefix_tokens=0,
            capacity_tokens=500_000,
            capacity_sequences=229,
            fits=True,
            minimum_gpus=2,
            per_rank_tokens=125_000,
            replicas=2,
            attention_dp=1,
            evaluated_shapes=3,
            feasible_shapes=3,
            performance_available=True,
        )
        mock_run.return_value = (
            config,
            capacity,
            app_module.SweepMeta(
                algorithm="enumerate",
                max_trials=3,
                evaluated=3,
                feasible=3,
                timed_out=0,
                budget_exhausted=False,
                strict_sla=False,
            ),
            [
                app_module.CapacityOption(
                    option_id="agg-t2-d1-mt2-me1-r2",
                    rank=1,
                    role="minimum",
                    gpus_over_minimum=0,
                    config=config,
                    capacity=capacity,
                )
            ],
        )

        response = client.post("/recommend", json=VALID_CAPACITY_BODY)

        assert response.status_code == 200
        data = response.json()
        assert data["capacity"]["fits"] is True
        assert data["capacity"]["capacity_sequences"] == 229
        assert data["capacity"]["simulator"] == "aisim"
        assert data["configs"][0]["total_gpus_needed"] == 4
        assert data["sweep"]["algorithm"] == "enumerate"
        assert data["demand"] is None
        assert data["capacity_options"][0]["option_id"] == "agg-t2-d1-mt2-me1-r2"
        assert data["capacity_options"][0]["role"] == "minimum"
        assert data["capacity_options"][0]["capacity"]["capacity_sequences"] == 229

    @patch("tools.api_service.app._run_capacity_recommendation")
    def test_capacity_inclusive_tpot_is_not_transformed_twice(self, mock_run):
        config = app_module.RecommendConfig(
            total_gpus_needed=4,
            replicas_needed=2,
            ttft=100.0,
            tpot=20.0,
        )
        capacity = app_module.CapacityOutcome(
            target_concurrency=32,
            context_per_sequence_tokens=2176,
            shared_prefix_tokens=0,
            capacity_tokens=500_000,
            capacity_sequences=229,
            fits=True,
            minimum_gpus=2,
            per_rank_tokens=125_000,
            replicas=2,
            attention_dp=1,
            evaluated_shapes=3,
            feasible_shapes=3,
            performance_available=True,
        )
        mock_run.return_value = (
            config,
            capacity,
            app_module.SweepMeta(
                algorithm="enumerate",
                max_trials=3,
                evaluated=3,
                feasible=3,
                timed_out=0,
                budget_exhausted=False,
                strict_sla=False,
            ),
            [
                app_module.CapacityOption(
                    option_id="agg-t2-d1-mt2-me1-r2",
                    rank=1,
                    role="minimum",
                    gpus_over_minimum=0,
                    config=config,
                    capacity=capacity,
                )
            ],
        )

        response = client.post(
            "/recommend", json={**VALID_CAPACITY_BODY, "inclusive_tpot": True}
        )

        assert response.status_code == 200
        data = response.json()
        # `_run_capacity_recommendation` already applied the transform to the
        # shared config, so a second pass would report 20.625 instead of 20.0.
        assert data["configs"][0]["tpot"] == pytest.approx(20.0)
        assert data["capacity_options"][0]["config"]["tpot"] == pytest.approx(20.0)

    def test_capacity_rejects_an_explicit_fabric_for_blis(self):
        response = client.post(
            "/recommend",
            json={
                **VALID_CAPACITY_BODY,
                "simulator": "blis",
                "fabric": "ib-400g",
            },
        )
        assert response.status_code == 422
        assert "aggregate-only" in response.text


class TestBackendObjectives:
    def test_aisimulate_advertises_every_implemented_sizing_goal(self, monkeypatch):
        backend = MagicMock()
        backend.get_default_free_gpu_memory_fraction.return_value = 0.9
        backend.memory_fraction_of_free.return_value = True
        monkeypatch.setattr(app_module, "get_supported_databases", lambda: {
            "h200_sxm": {"vllm": ["0.24.0"]},
        })
        monkeypatch.setattr(app_module, "get_backend", lambda _id: backend)
        monkeypatch.setattr(
            app_module, "get_version_slots", lambda _system, _sdk: {"0.24.0": object()}
        )
        data = client.get("/backends").json()
        assert data["objectives"] == [
            "min_gpus",
            "throughput_demand",
            "pareto",
            "concurrency_capacity",
        ]
        assert data["backends"][0]["capacity_options"] == {"disaggregated": True}

    def test_blis_advertises_the_goals_it_implements(self, monkeypatch):
        # The build's own engine report is what makes a backend list exist, so
        # this request path is exercised with the report the deployed build
        # makes; the endpoint test in test_blis_api.py covers the report's
        # shape in detail.
        from tools.api_service.blis.engines import BlisEngine

        monkeypatch.setattr(
            app_module,
            "_blis_engines",
            lambda: (
                BlisEngine(
                    kind="vllm",
                    modeled_version="0.31.0",
                    modeled_commit=None,
                    build_version="0.34.0+0fda86a35419",
                    roles=("colocated", "prefill", "decode"),
                ),
            ),
        )
        data = client.get("/backends?simulator=blis").json()
        assert data["objectives"] == [
            "min_gpus",
            "throughput_demand",
            "pareto",
            "concurrency_capacity",
        ]
        assert data["backends"][0]["capacity_options"] == {"disaggregated": False}
        # P/D runs in BLIS are priced through a named fabric, so a client knows
        # it must collect one before offering a prefill/decode search.
        assert data["backends"][0]["disaggregation_requires_fabric"] is True


# ─── /memory tests ───────────────────────────────────────────────────────────


class TestMemory:

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_success(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        resp = client.post("/memory", json=VALID_MEMORY_BODY)
        assert resp.status_code == 200
        data = resp.json()
        assert data["total_gpu_capacity_bytes"] == 151397597184
        assert data["total_kv_size_bytes"] == 98507266457
        assert data["kv_size_per_token_bytes"] == 131072
        assert data["total_kv_size_tokens"] == 751550
        assert data["source"] == "native"

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_memory_breakdown(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        resp = client.post("/memory", json=VALID_MEMORY_BODY)
        mb = resp.json()["memory_breakdown"]
        assert mb["weights_bytes"] == 32761446400
        assert mb["activations_bytes"] == 532480000
        assert mb["runtime_overhead_bytes"] == 3758096384
        assert mb["comm_overhead_bytes"] == 358612992
        assert mb["kv_cache_bytes"] == 98507266457

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_value_error_returns_422(self, mock_kv):
        mock_kv.side_effect = ValueError("unsupported model/backend/GPU for KV-cache estimation")
        resp = client.post("/memory", json=VALID_MEMORY_BODY)
        assert resp.status_code == 422
        # The client-actionable diagnostic is kept rather than replaced with a
        # generic "no performance data" sentence.
        assert resp.json()["detail"] == "unsupported model/backend/GPU for KV-cache estimation"

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_unexpected_error_returns_500(self, mock_kv):
        mock_kv.side_effect = RuntimeError("crash")
        resp = client.post("/memory", json=VALID_MEMORY_BODY)
        assert resp.status_code == 500

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_an_omitted_moe_pair_is_resolved_before_the_sdk(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        body = {**VALID_MEMORY_BODY, "tp_size": 2, "attention_dp_size": 2}
        body.pop("moe_tp_size", None)
        body.pop("moe_ep_size", None)

        resp = client.post("/memory", json=body)

        assert resp.status_code == 200
        kwargs = mock_kv.call_args.kwargs
        assert (kwargs["moe_tp_size"], kwargs["moe_ep_size"]) == (4, 1)

    @pytest.mark.parametrize("field", ["moe_tp_size", "moe_ep_size"])
    @patch("tools.api_service.app.estimate_kv_cache")
    def test_a_non_positive_moe_width_is_a_validation_error(self, mock_kv, field):
        body = {**VALID_MEMORY_BODY, field: 0}

        resp = client.post("/memory", json=body)

        assert resp.status_code == 422
        mock_kv.assert_not_called()

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_an_explicit_moe_pair_is_passed_through(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        body = {**VALID_MEMORY_BODY, "tp_size": 4, "moe_tp_size": 1, "moe_ep_size": 4}

        resp = client.post("/memory", json=body)

        assert resp.status_code == 200
        kwargs = mock_kv.call_args.kwargs
        assert (kwargs["moe_tp_size"], kwargs["moe_ep_size"]) == (1, 4)

    @pytest.mark.parametrize(
        "message",
        [
            (
                "ModelFileMissingError: offline (AISIM_DATA_OFFLINE=1): example/model's config.json at "
                "revision 'main' has no pinned commit in the AISim data cache"
            ),
            (
                "unsupported model/backend/GPU for KV-cache estimation: model=example/model: offline "
                "(AISIM_DATA_OFFLINE=1): example/model's config.json at revision 'main' has no pinned "
                "commit in the AISim data cache"
            ),
        ],
    )
    @patch("tools.api_service.app.estimate_kv_cache")
    def test_a_model_config_missing_from_the_offline_cache_is_a_client_answer(self, mock_kv, message):
        mock_kv.side_effect = ValueError(message)

        resp = client.post("/memory", json=VALID_MEMORY_BODY)

        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert "Send it as model_config" in detail
        assert "no pinned commit" in detail

    def test_requires_model_path(self):
        body = {**VALID_MEMORY_BODY}
        del body["model_path"]
        resp = client.post("/memory", json=body)
        assert resp.status_code == 422

    def test_requires_system(self):
        body = {**VALID_MEMORY_BODY}
        del body["system"]
        resp = client.post("/memory", json=body)
        assert resp.status_code == 422

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_defaults_applied(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        body = {"model_path": "Qwen/Qwen3-32B", "system": "h200_sxm"}
        resp = client.post("/memory", json=body)
        assert resp.status_code == 200
        call_kwargs = mock_kv.call_args.kwargs
        assert call_kwargs["backend"] == "vllm"
        assert call_kwargs["max_num_tokens"] == 8192
        assert call_kwargs["max_batch_size"] == 128
        assert call_kwargs["tp_size"] == 1
        assert call_kwargs["memory_fraction_kind"] == "of_total"
        assert call_kwargs["memory_fraction_value"] == 1.0


# ─── /models tests ───────────────────────────────────────────────────────────


MOCK_MODEL_CFG_MOE = {
    "architecture": "Qwen3MoeForCausalLM",
    "num_experts": 128,
    "topk": 8,
    "context": 40960,
    "n": 64,
    "n_kv": 4,
}

MOCK_MODEL_CFG_DENSE = {
    "architecture": "Qwen3ForCausalLM",
    "num_experts": 0,
    "topk": 0,
    "context": 40960,
    "n": 64,
    "n_kv": 8,
}


class TestModels:

    @patch("tools.api_service.app.get_default_models")
    def test_returns_sorted_list(self, mock_models):
        mock_models.return_value = {"Zeta/Z-1B", "Alpha/A-7B", "Meta/M-70B"}
        resp = client.get("/models")
        assert resp.status_code == 200
        models = resp.json()["models"]
        assert models == ["Alpha/A-7B", "Meta/M-70B", "Zeta/Z-1B"]

    @patch("tools.api_service.app.get_default_models")
    def test_empty_set(self, mock_models):
        mock_models.return_value = set()
        resp = client.get("/models")
        assert resp.status_code == 200
        assert resp.json()["models"] == []

    @patch("tools.api_service.app.get_model_config_from_model_path")
    @patch("tools.api_service.app.get_default_models")
    def test_include_specs_returns_objects(self, mock_models, mock_cfg):
        mock_models.return_value = {"Qwen/Qwen3-235B-A22B"}
        mock_cfg.return_value = MOCK_MODEL_CFG_MOE
        resp = client.get("/models?include=specs")
        assert resp.status_code == 200
        model = resp.json()["models"][0]
        assert model["id"] == "Qwen/Qwen3-235B-A22B"
        assert model["num_experts"] == 128
        assert model["num_experts_per_tok"] == 8
        assert model["context_length"] == 40960
        assert model["num_attn_heads"] == 64
        assert model["num_kv_heads"] == 4
        assert model["architecture"] == "Qwen3MoeForCausalLM"

    @patch("tools.api_service.app.get_model_config_from_model_path")
    @patch("tools.api_service.app.get_default_models")
    def test_include_specs_dense_model_nulls_moe_fields(self, mock_models, mock_cfg):
        mock_models.return_value = {"Qwen/Qwen3-32B"}
        mock_cfg.return_value = MOCK_MODEL_CFG_DENSE
        resp = client.get("/models?include=specs")
        model = resp.json()["models"][0]
        assert model["num_experts"] is None
        assert model["num_experts_per_tok"] is None
        assert model["architecture"] == "Qwen3ForCausalLM"
        assert model["context_length"] == 40960

    @patch("tools.api_service.app.get_model_config_from_model_path")
    @patch("tools.api_service.app.get_default_models")
    def test_include_specs_cfg_error_returns_nulls(self, mock_models, mock_cfg):
        mock_models.return_value = {"Unknown/Model"}
        mock_cfg.side_effect = Exception("not found")
        resp = client.get("/models?include=specs")
        assert resp.status_code == 200
        model = resp.json()["models"][0]
        assert model["id"] == "Unknown/Model"
        assert model["num_experts"] is None
        assert model["architecture"] is None

    @patch("tools.api_service.app.get_default_models")
    def test_no_include_returns_strings(self, mock_models):
        mock_models.return_value = {"Alpha/A-7B"}
        resp = client.get("/models")
        assert isinstance(resp.json()["models"][0], str)


# ─── /backends tests ─────────────────────────────────────────────────────────


class FakeBackend:
    """Stand-in for an SDK backend: fraction keyed by version, no SDK import."""

    def __init__(self, fractions: dict[str | None, float]):
        self.fractions = fractions

    def get_default_free_gpu_memory_fraction(self, backend_version: str | None = None) -> float:
        return self.fractions[backend_version]

    def memory_fraction_of_free(self) -> bool:
        return False


class TestBackends:

    def _patch_backends(self, monkeypatch, supported, slots, fractions):
        monkeypatch.setattr(app_module, "get_supported_databases", lambda: supported)
        monkeypatch.setattr(
            app_module, "get_version_slots",
            lambda system, backend: slots.get((system, backend)),
        )
        monkeypatch.setattr(app_module, "get_backend", lambda backend_id: FakeBackend(fractions))

    def test_default_version_is_the_resolvable_alias_not_the_newest_declared(self, monkeypatch):
        """A literal default is only ever correct on the systems that declare it."""
        self._patch_backends(
            monkeypatch,
            supported={
                "h200_sxm": {"vllm": ["0.24.0", "0.31.0"]},
                "a100_sxm": {"vllm": ["0.14.0"]},
                "b60": {"vllm": ["0.26.0", "0.28.0"]},
            },
            slots={
                ("h200_sxm", "vllm"): {"current": "0.24.0", "next": "0.31.0"},
                ("a100_sxm", "vllm"): {"current": "0.14.0"},
                ("b60", "vllm"): {"current": "0.28.0", "previous": "0.26.0"},
            },
            fractions={"0.24.0": 0.92, "0.14.0": 0.9, "0.28.0": 0.92, None: 0.92},
        )

        backend = client.get("/backends").json()["backends"][0]

        assert backend["default_version"] == "current"
        # The union still advertises every version; only the default namespace moved.
        assert backend["versions"] == ["0.14.0", "0.24.0", "0.26.0", "0.28.0", "0.31.0"]
        # AISim's P/D search takes no fabric, so it must not ask for one.
        assert backend["disaggregation_requires_fabric"] is False

    def test_system_defaults_follow_each_systems_current_slot(self, monkeypatch):
        """The per-system default and its memory fraction must come from the same version."""
        self._patch_backends(
            monkeypatch,
            supported={"h200_sxm": {"vllm": ["0.24.0", "0.31.0"]}, "a100_sxm": {"vllm": ["0.14.0"]}},
            slots={
                ("h200_sxm", "vllm"): {"current": "0.24.0", "next": "0.31.0"},
                ("a100_sxm", "vllm"): {"current": "0.14.0"},
            },
            fractions={"0.24.0": 0.92, "0.14.0": 0.9, None: 0.92},
        )

        backend = client.get("/backends").json()["backends"][0]

        assert backend["system_defaults"] == {
            "a100_sxm": {"version": "0.14.0", "memory_fraction": 0.9},
            "h200_sxm": {"version": "0.24.0", "memory_fraction": 0.92},
        }
        # Fleet figure follows the majority current version, not the newest declared.
        assert backend["memory_fraction"] == 0.92

    def test_numeric_version_order_is_used_when_slots_are_absent(self, monkeypatch):
        self._patch_backends(
            monkeypatch,
            supported={"h200_sxm": {"vllm": ["0.9.0", "0.10.0"]}},
            slots={},
            fractions={"0.9.0": 0.9, "0.10.0": 0.92, None: 0.92},
        )

        backend = client.get("/backends").json()["backends"][0]

        assert backend["default_version"] == "0.10.0"
        assert backend["system_defaults"]["h200_sxm"] == {
            "version": "0.10.0", "memory_fraction": 0.92,
        }

    def test_without_any_version_gate_default_is_newest_not_majority(self, monkeypatch):
        """The no-gate default is newest declared; fleet fraction remains majority-based."""
        self._patch_backends(
            monkeypatch,
            supported={
                "h200_sxm": {"vllm": ["0.14.0"]},
                "h100_sxm": {"vllm": ["0.14.0"]},
                "b60": {"vllm": ["0.31.0"]},
            },
            slots={},
            fractions={"0.14.0": 0.9, "0.31.0": 0.92, None: 0.92},
        )

        backend = client.get("/backends").json()["backends"][0]

        assert backend["default_version"] == "0.31.0"
        assert backend["memory_fraction"] == 0.9

    def test_current_alias_requires_slots_for_every_system(self, monkeypatch):
        """A mixed gated/ungated fleet must not advertise an alias the latter rejects."""
        self._patch_backends(
            monkeypatch,
            supported={
                "h200_sxm": {"vllm": ["0.24.0", "0.31.0"]},
                "ungated_gpu": {"vllm": ["0.26.0"]},
            },
            slots={("h200_sxm", "vllm"): {"current": "0.24.0", "next": "0.31.0"}},
            fractions={"0.24.0": 0.92, "0.26.0": 0.9, None: 0.92},
        )

        backend = client.get("/backends").json()["backends"][0]

        assert backend["default_version"] == "0.26.0"
        assert backend["system_defaults"]["h200_sxm"]["version"] == "0.24.0"
        assert backend["system_defaults"]["ungated_gpu"]["version"] == "0.26.0"


# ─── /systems tests ──────────────────────────────────────────────────────────


class TestSystems:

    @patch.dict("tools.api_service.app._DEVICE_DISPLAY_NAMES", {"h200_sxm": "NVIDIA H200 SXM", "a100_sxm": "NVIDIA A100-SXM4-80GB"})
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm", "a100_sxm"})
    def test_returns_sorted_objects(self):
        resp = client.get("/systems")
        assert resp.status_code == 200
        systems = resp.json()["systems"]
        assert len(systems) == 2
        assert systems[0]["id"] == "a100_sxm"
        assert systems[1]["id"] == "h200_sxm"
        assert "name" in systems[0]
        assert "vendor" not in systems[0]

    @patch.dict("tools.api_service.app._DEVICE_DISPLAY_NAMES", {"h200_sxm": "NVIDIA H200 SXM"})
    @patch("tools.api_service.app.load_system_spec")
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm"})
    def test_include_specs(self, mock_spec):
        mock_spec.return_value = MOCK_SYSTEM_SPEC
        resp = client.get("/systems?include=specs")
        assert resp.status_code == 200
        sys = resp.json()["systems"][0]
        assert sys["id"] == "h200_sxm"
        assert sys["name"] == "NVIDIA H200 SXM"
        assert sys["vendor"] == "nvidia"
        assert sys["architecture"] == "hopper"
        assert sys["memory_bytes"] == 151397597184
        assert sys["tdp_watts"] == 700.0
        assert sys["gpus_per_node"] == 8

    @patch.dict("tools.api_service.app._DEVICE_DISPLAY_NAMES", {"h200_sxm": "NVIDIA H200 SXM"})
    @patch("tools.api_service.app.load_system_spec")
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm"})
    def test_include_specs_bandwidth_and_tflops(self, mock_spec):
        mock_spec.return_value = MOCK_SYSTEM_SPEC
        resp = client.get("/systems?include=specs")
        sys = resp.json()["systems"][0]
        assert sys["memory_bandwidth_bytes"] == 4800000000000
        assert abs(sys["bf16_tflops"] - 989.0) < 0.1

    @patch.dict("tools.api_service.app._DEVICE_DISPLAY_NAMES", {"h200_sxm": "NVIDIA H200 SXM"})
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm"})
    def test_no_include_omits_specs(self):
        resp = client.get("/systems")
        sys = resp.json()["systems"][0]
        assert "vendor" not in sys
        assert "memory_bytes" not in sys

    @patch.dict("tools.api_service.app._DEVICE_DISPLAY_NAMES", {"h200_sxm": "NVIDIA H200 SXM"})
    @patch("tools.api_service.app.load_system_spec")
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm"})
    def test_spec_failure_still_returns_entry(self, mock_spec):
        mock_spec.side_effect = FileNotFoundError("missing yaml")
        resp = client.get("/systems?include=specs")
        assert resp.status_code == 200
        sys = resp.json()["systems"][0]
        assert sys["id"] == "h200_sxm"
        assert "vendor" not in sys

    @patch.dict(
        "tools.api_service.app._DEVICE_DISPLAY_NAMES",
        {"h200_sxm": "NVIDIA H200 SXM"},
        clear=True,
    )
    @patch("tools.api_service.app.supported_systems", lambda: {"h200_sxm", "l4"})
    def test_hides_systems_without_display_name(self):
        # l4 is supported but has no perf-data display name -> excluded.
        resp = client.get("/systems")
        assert resp.status_code == 200
        ids = [s["id"] for s in resp.json()["systems"]]
        assert ids == ["h200_sxm"]

    def test_startup_fails_without_display_names(self):
        with (
            patch.object(app_module, "load_device_names_from_perf_data", return_value={}),
            pytest.raises(RuntimeError, match="valid performance data"),
        ):
            app_module.startup_event()


# ─── Integration tests (require SDK) ─────────────────────────────────────────


# A 422 from these endpoints has three sources, only one of which is a benign
# "skip in CI" signal:
#   * genuine no-perf-data / no-feasible-config — the fallback perf database has
#     no data for this request. These use endpoint-controlled, stable strings:
#     "No performance data available for model=..." (_common_error_handler) and
#     "No configuration meets the specified requirements." (/recommend fallback),
#     plus NoFeasibleConfigError. Safe to skip.
#   * any other endpoint error — e.g. an unexpected AttributeError (like the
#     plotext-v6 incompatibility now pinned out via plotext<6), or an
#     unsupported/absent model/backend/system. A real failure that MUST fail.
#   * FastAPI request-validation — a list detail; the bodies below are all
#     hardcoded-valid, so this never happens here.
# Match the known no-data messages by text, not "any string detail": a spurious
# 422 (e.g. the next dependency-drift bug) then surfaces as a failure instead of
# a silent skip. Safe against CI flakiness because CI's fallback DB has data for
# these requests (all integration tests return 200), so this predicate is only
# ever reached in an environment that genuinely lacks perf data.
_NO_PERF_DATA_MARKERS = (
    "no performance data available",   # _common_error_handler perf-data path
    "no empirical performance data",   # _PerfDataGap (version/shape coverage)
    "no configuration meets",          # /recommend fallback (no config found)
    "no feasible",                     # NoFeasibleConfigError
)


def _missing_perf_data(resp) -> bool:
    if resp.status_code != 422:
        return False
    detail = resp.json().get("detail")
    if not isinstance(detail, str):
        return False
    lowered = detail.lower()
    return any(marker in lowered for marker in _NO_PERF_DATA_MARKERS)


def _skip_if_missing_perf_data(resp) -> None:
    """Skip (not fail) when the fallback perf database has no data for a request,
    embedding the exact 422 body in the skip reason. Combined with pytest's
    `-ra` summary (see pyproject addopts), this makes CI logs always show the
    precise detail string the SDK returned for a no-data 422 — so if the
    fallback data or its error wording ever changes, we can read the real
    message straight from the CI summary instead of adding a throwaway probe.
    """
    if _missing_perf_data(resp):
        pytest.skip(f"no perf data in fallback database; 422 detail: {resp.text}")


@pytest.mark.skipif(
    not _sdk_available(),
    reason="aisim SDK not installed or missing perf data",
)
class TestIntegration:

    @classmethod
    def setup_class(cls):
        device_names = load_device_names_from_perf_data()
        if not device_names:
            pytest.skip("device display names unavailable")
        # Replicate startup_event(): only genuine loaded names, no id fallbacks.
        # Systems absent from this map are hidden by /systems.
        app_module._DEVICE_DISPLAY_NAMES = device_names

    def test_recommend_real(self):
        resp = client.post("/recommend", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "target_concurrency": 32,
            "ttft": 2000.0,
            "tpot": 30.0,
            "top_n": 1,
        })
        _skip_if_missing_perf_data(resp)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert len(data["configs"]) == 1
        cfg = data["configs"][0]
        assert cfg["total_gpus_needed"] >= 1
        assert cfg["tp"] >= 1
        assert cfg["ttft"] > 0
        assert cfg["tokens_per_second"] > 0

    def test_recommend_with_include(self):
        resp = client.post("/recommend?include=config,memory", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "target_concurrency": 32,
            "ttft": 2000.0,
            "tpot": 30.0,
            "top_n": 1,
        })
        _skip_if_missing_perf_data(resp)
        assert resp.status_code == 200, resp.text
        cfg = resp.json()["configs"][0]
        assert cfg["serving_config"] is not None
        assert cfg["serving_config"]["tensor_parallel_size"] >= 1

    def test_memory_real(self):
        resp = client.post("/memory", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "backend": "vllm",
            # The alias tracks whichever release the SDK declares current; a
            # literal pin here would stop being queryable as the slots move.
            "backend_version": "current",
            "tp_size": 2,
        })
        _skip_if_missing_perf_data(resp)
        assert resp.status_code == 200
        data = resp.json()
        assert data["total_kv_size_bytes"] > 0
        assert data["memory_breakdown"]["weights_bytes"] > 0

    def test_models_real(self):
        resp = client.get("/models")
        assert resp.status_code == 200
        models = resp.json()["models"]
        assert len(models) > 0
        assert all(isinstance(m, str) for m in models)

    def test_systems_real(self):
        resp = client.get("/systems?include=specs")
        assert resp.status_code == 200
        systems = resp.json()["systems"]
        assert len(systems) > 0
        assert all(s["memory_bytes"] > 0 for s in systems)

    def test_systems_hides_systems_without_perf_data(self):
        """Regression guard for the GPU dropdown culling.

        /systems must return exactly the systems that have a genuine perf-data
        display name, and never a system whose only "name" is its raw id (e.g.
        a30, l4, a100_pcie, h100_pcie — SDK dirs with no parquet). A prior
        "startup fallback dict" change (58466b6) reintroduced id-fallbacks and
        dropped the cull, surfacing those raw ids in the UI.

        Ground truth is recomputed here from configiq.systems rather than read
        from the app's module state, so this cannot be defeated by adjusting
        startup_event() or the test setup to build a fallback dict.
        """
        named = set(load_device_names_from_perf_data())
        supported = supported_systems()

        resp = client.get("/systems")
        assert resp.status_code == 200
        systems = resp.json()["systems"]
        returned = {s["id"] for s in systems}

        # Exactly the genuinely-named systems appear — no id fallbacks.
        assert returned == named & supported
        # Supported-but-unnamed systems (no parquet) must be excluded.
        assert returned.isdisjoint(supported - named)
        # The visible symptom of the bug: a system shown with no real name.
        for s in systems:
            assert s["name"] != s["id"], f"{s['id']} surfaced without a display name"

    def test_estimate_real(self):
        resp = client.post("/estimate", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "backend": "vllm",
            "tp_size": 2,
            "batch_size": 48,
        })
        _skip_if_missing_perf_data(resp)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["ttft"] > 0
        assert data["tpot"] > 0
        assert data["tokens_per_second"] > 0

    def test_estimate_with_include_real(self):
        resp = client.post("/estimate?include=config,memory", json={
            "model_path": "Qwen/Qwen3-32B",
            "system": "h200_sxm",
            "backend": "vllm",
            # Same alias as /memory: the resolved literal is what the response
            # reports, so this stays queryable as the slots move.
            "backend_version": "current",
            "tp_size": 2,
            "batch_size": 48,
        })
        _skip_if_missing_perf_data(resp)
        assert resp.status_code == 200, resp.text
        cfg = resp.json()
        assert cfg["serving_config"] is not None
        assert cfg["serving_config"]["tensor_parallel_size"] == 2


# ─── /recommend disagg tests ──────────────────────────────────────────────────


class TestRecommendDisagg:

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_disagg_result_has_prefill_decode_configs(self, mock_recommend):
        candidate = MockCandidate(
            used_gpus=6,
            metrics={"ttft_ms": 180.157, "tpot_ms": 24.675},
            prediction_config={"engine": {
                "model": "Qwen/Qwen3-32B", "hardware": "h200_sxm",
                "backend": "vllm", "backend_version": "0.24.0", "mode": "disaggregated",
                "workers": {
                    "prefill": {"parallelism": {"tensor": 1, "pipeline": 1,
                        "attention_data": 1, "replicas": 1},
                        "scheduler": {"max_sequences": 1}},
                    "decode": {"parallelism": {"tensor": 4, "pipeline": 1,
                        "attention_data": 1, "replicas": 1},
                        "scheduler": {"max_sequences": 36}},
                },
            }},
        )
        mock_recommend.return_value = make_mock_recommendation_result([candidate])

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 200
        data = resp.json()
        assert "disagg" in data["chosen_mode"]
        cfg = data["configs"][0]
        assert cfg["tp"] is None
        assert cfg["prefill_config"] is not None
        assert cfg["decode_config"] is not None
        assert cfg["prefill_config"]["tp"] == 1
        assert cfg["decode_config"]["tp"] == 4
        # Batch size and context parallel are surfaced per worker role.
        assert cfg["prefill_config"]["batch_size"] == 1
        assert cfg["decode_config"]["batch_size"] == 36
        assert cfg["prefill_config"]["cp"] == 1
        assert cfg["total_gpus_needed"] == 6
        # Per-GPU peak memory is the worst-case across pools, NOT the sum
        # (each (x)memory is checked against a single GPU's capacity).
        assert cfg["memory"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_agg_result_has_no_prefill_decode(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()
        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)
        assert resp.status_code == 200
        cfg = resp.json()["configs"][0]
        assert cfg["tp"] == 2
        assert cfg["prefill_config"] is None
        assert cfg["decode_config"] is None


# ─── /estimate tests ──────────────────────────────────────────────────────────

VALID_ESTIMATE_BODY = {
    "model_path": "Qwen/Qwen3-32B",
    "system": "h200_sxm",
    "backend": "vllm",
    "isl": 4000,
    "osl": 1000,
    "tp_size": 2,
    "batch_size": 128,
}


def make_mock_estimate_result():
    return MockPredictionResult(summary={
        "ttft_ms": 471.378, "tpot_ms": 28.118,
        "output_throughput_tok_s": 1678.925,
        "output_throughput_tok_s_per_gpu": 839.462,
    })


class TestEstimate:

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_predict_endpoint(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        resp = client.post("/predict", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        assert resp.json()["ttft"] == pytest.approx(471.378)
        # VALID_ESTIMATE_BODY uses TP=2 with no widths: the API reports the
        # resolved default layout it sent.
        assert resp.json()["moe_tp"] == 2
        assert resp.json()["moe_ep"] == 1
        assert resp.json()["provenance"]["simulator"] == "aisim"
        assert resp.json()["provenance"]["requested_model"] == VALID_ESTIMATE_BODY["model_path"]

    @patch("tools.api_service.app._blis_estimate")
    def test_predict_provenance_fallback_matches_requested_simulator(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        body = {**VALID_ESTIMATE_BODY, "simulator": "blis"}

        resp = client.post("/predict", json=body)

        assert resp.status_code == 200
        assert resp.json()["simulator"] == "blis"
        assert resp.json()["provenance"]["simulator"] == "blis"
        assert resp.json()["provenance"]["requested_model"] == body["model_path"]

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_predict_derives_per_gpu_throughput_from_requested_topology(self, mock_estimate):
        mock_estimate.return_value = MockPredictionResult(summary={
            "ttft_ms": 471.378,
            "tpot_ms": 28.118,
            "output_throughput_tok_s": 1678.925,
        })
        resp = client.post("/predict", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        assert resp.json()["tokens_per_second_per_gpu"] == pytest.approx(839.462)

    def test_estimate_is_marked_deprecated(self):
        schema = client.get("/openapi.json").json()
        assert schema["paths"]["/estimate"]["post"]["deprecated"] is True

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_unqueryable_version_is_a_client_error(self, mock_estimate):
        """A version the system does not offer is the caller's to fix, not a 500."""
        mock_estimate.side_effect = RuntimeError(
            "ValueError: no timing data for vllm 0.31.0 on a100_sxm; "
            "available: 0.14.0 (current)"
        )

        resp = client.post("/predict", json={**VALID_ESTIMATE_BODY, "backend_version": "0.31.0"})

        assert resp.status_code == 422
        assert resp.json()["detail"] == (
            "no timing data for vllm 0.31.0 on a100_sxm; available: 0.14.0 (current)"
        )

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_unqueryable_version_keeps_the_sdk_guidance(self, mock_estimate):
        mock_estimate.side_effect = ValueError(
            "vllm version '0.31.0' is not a queryable version on a100_sxm. "
            "Accepted versions for a100_sxm/vllm: current = 0.14.0."
        )

        resp = client.post("/predict", json={**VALID_ESTIMATE_BODY, "backend_version": "0.31.0"})

        assert resp.status_code == 422
        assert "Accepted versions for a100_sxm/vllm" in resp.json()["detail"]

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_resource_refusal_is_a_client_answer_with_a_code(self, mock_estimate):
        # A workload that cannot fit the hardware is the caller's answer, not a
        # bare 500 that reads as a service outage.
        mock_estimate.side_effect = InsufficientMemoryError(
            "The model does not fit in GPU memory for any parallel config."
        )

        resp = client.post("/predict", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 422
        body = resp.json()
        assert body["code"] == "INSUFFICIENT_MEMORY"
        assert body["gpu_retriable"] is True
        assert "does not fit in GPU memory" in body["detail"]

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_unexpected_failure_is_still_a_server_error(self, mock_estimate):
        mock_estimate.side_effect = RuntimeError("disk on fire")

        resp = client.post("/predict", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 500
        assert resp.json()["detail"] == "disk on fire"

    def test_gpu_memory_default_matches_backend(self):
        assert app_module._backend_memory_fraction("vllm") == pytest.approx(0.92)
        assert app_module._backend_memory_fraction("sglang") == pytest.approx(0.88)

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_success(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 200
        data = resp.json()
        assert data["ttft"] == pytest.approx(471.378)
        assert data["tpot"] == pytest.approx(28.118)
        assert data["tokens_per_second"] == pytest.approx(1678.925)
        assert data["tp"] == 2
        assert data["serving_config"] is None
        assert data["memory_breakdown"] is None

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_include_config(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        resp = client.post("/estimate?include=config", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 200
        sc = resp.json()["serving_config"]
        assert sc is not None
        assert sc["tensor_parallel_size"] == 2

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_include_config_preserves_serving_controls(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        body = {
            **VALID_ESTIMATE_BODY,
            "prefix": 512,
            "max_num_seqs": 64,
            "enable_chunked_prefill": True,
            "gpu_memory_utilization": 0.97,
        }
        resp = client.post("/estimate?include=config", json=body)

        assert resp.status_code == 200
        assert resp.json()["serving_config"] == {
            "backend": "vllm",
            "tensor_parallel_size": 2,
            "max_model_len": 5000,
            "max_model_len_policy": None,
            "max_num_seqs": 64,
            "max_num_batched_tokens": None,
            "gpu_memory_utilization": 0.97,
            "enable_chunked_prefill": True,
            "enable_prefix_caching": True,
            "quantization": "auto",
            "memory_fraction": 0.97,
            "memory_fraction_kind": "of_total",
            "runtime_memory_field": "gpu_memory_utilization",
        }

    @patch("tools.api_service.app.estimate_kv_cache")
    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_include_memory(self, mock_estimate, mock_kv):
        mock_estimate.return_value = make_mock_estimate_result()
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        resp = client.post("/estimate?include=memory", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 200
        mb = resp.json()["memory_breakdown"]
        assert mb is not None
        assert mb["weights_bytes"] == 32761446400

    @patch("tools.api_service.app.estimate_kv_cache")
    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_include_config_and_memory(self, mock_estimate, mock_kv):
        mock_estimate.return_value = make_mock_estimate_result()
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        resp = client.post("/estimate?include=config,memory", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 200
        assert resp.json()["serving_config"] is not None
        assert resp.json()["memory_breakdown"] is not None

    def test_zero_moe_width_is_rejected(self):
        for name in ("moe_tp_size", "moe_ep_size"):
            resp = client.post("/estimate", json={**VALID_ESTIMATE_BODY, name: 0})
            assert resp.status_code == 422

    def test_zero_pool_moe_width_is_rejected(self):
        for name in (
            "prefill_moe_tp_size",
            "prefill_moe_ep_size",
            "decode_moe_tp_size",
            "decode_moe_ep_size",
        ):
            resp = client.post("/estimate", json={**VALID_ESTIMATE_BODY, name: 0})
            assert resp.status_code == 422

    @patch("tools.api_service.app.estimate_kv_cache")
    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_include_memory_uses_resolved_attention_width(self, mock_estimate, mock_kv):
        mock_estimate.return_value = make_mock_estimate_result()
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        resp = client.post(
            "/estimate?include=memory",
            json={**VALID_ESTIMATE_BODY, "tp_size": 2, "attention_dp_size": 2},
        )
        assert resp.status_code == 200
        kwargs = mock_kv.call_args.kwargs
        assert kwargs["tp_size"] == 2
        assert kwargs["attention_dp_size"] == 2
        assert kwargs["moe_tp_size"] == 4
        assert kwargs["moe_ep_size"] == 1

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_calls_sdk_with_correct_params(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        client.post("/estimate", json=VALID_ESTIMATE_BODY)
        request, include = mock_estimate.call_args.args
        assert request.system == "h200_sxm"
        assert request.backend == "vllm"
        assert request.tp_size == 2
        assert request.batch_size == 128
        assert include == set()

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_passes_gpu_memory_utilization_to_sdk(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        body = {**VALID_ESTIMATE_BODY, "gpu_memory_utilization": 0.97}
        client.post("/estimate", json=body)
        request, _ = mock_estimate.call_args.args
        assert request.gpu_memory_utilization == pytest.approx(0.97)

    def test_prediction_config_uses_gpu_memory_utilization(self):
        body = {**VALID_ESTIMATE_BODY, "gpu_memory_utilization": 0.97}
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)

        assert config.engine.workers.aggregated.kv_cache.capacity.memory_fraction == pytest.approx(0.97)

    def test_prediction_config_uses_serving_controls(self):
        body = {
            **VALID_ESTIMATE_BODY,
            "prefix": 512,
            "max_num_seqs": 64,
            "enable_chunked_prefill": True,
            "gemm_quant_mode": "fp8",
            "kvcache_quant_mode": "fp8",
        }
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)

        assert config.traffic.source.cached_prefix_tokens == 512
        assert config.engine.workers.aggregated.scheduler.max_sequences == 64
        assert config.engine.enable_chunked_prefill is True
        assert config.engine.gemm_quant_mode == "fp8"
        assert config.engine.kvcache_quant_mode == "fp8"

    def test_prediction_config_defaults_moe_widths_to_attention_group(self):
        body = {**VALID_ESTIMATE_BODY, "tp_size": 4}
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)
        parallel = config.engine.workers.aggregated.parallelism

        assert parallel.moe_tensor == 4
        assert parallel.moe_expert == 1

    def test_prediction_config_preserves_explicit_moe_widths(self):
        body = {
            **VALID_ESTIMATE_BODY,
            "tp_size": 4,
            "moe_tp_size": 2,
            "moe_ep_size": 2,
        }
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)
        parallel = config.engine.workers.aggregated.parallelism

        assert parallel.moe_tensor == 2
        assert parallel.moe_expert == 2

    def test_prediction_config_infers_the_missing_moe_width(self):
        body = {**VALID_ESTIMATE_BODY, "tp_size": 4, "moe_ep_size": 4}
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)
        parallel = config.engine.workers.aggregated.parallelism

        assert parallel.moe_tensor == 1
        assert parallel.moe_expert == 4

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("gemm_quant_mode", "mxfp4"),
            ("moe_quant_mode", "mxfp4"),
            ("kvcache_quant_mode", "int4"),
        ],
    )
    def test_prediction_config_refuses_a_quant_mode_the_sdk_does_not_name(self, field, value):
        body = {**VALID_ESTIMATE_BODY, field: value}
        request = app_module.EstimateRequest.model_validate(body)

        with pytest.raises(HTTPException) as raised:
            app_module._aisimulate_prediction_config(request)

        assert raised.value.status_code == 422
        detail = raised.value.detail
        # The setting is named, with the values the SDK takes, rather than the
        # shared KeyError branch blaming the model_config.
        assert field in detail
        assert "model_config" not in detail

    def test_prediction_config_resolves_each_disagg_pool_width(self):
        body = {
            **VALID_ESTIMATE_BODY,
            "mode": "disagg",
            "prefill_tp_size": 8,
            "decode_tp_size": 2,
        }
        request = app_module.EstimateRequest.model_validate(body)
        config = app_module._aisimulate_prediction_config(request)

        prefill = config.engine.workers.prefill.parallelism
        decode = config.engine.workers.decode.parallelism
        assert prefill.moe_tensor == 8
        assert prefill.moe_expert == 1
        assert decode.moe_tensor == 2
        assert decode.moe_expert == 1

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_disagg_mode(self, mock_estimate):
        mock_estimate.return_value = MockPredictionResult(
            summary={"ttft_ms": 500.0, "tpot_ms": 30.0,
                     "output_throughput_tok_s": 1000.0}
        )
        body = {
            **VALID_ESTIMATE_BODY,
            "mode": "disagg",
            "prefill_tp_size": 1, "prefill_pp_size": 1,
            "prefill_num_workers": 4, "prefill_batch_size": 1,
            "decode_tp_size": 4, "decode_pp_size": 1,
            "decode_num_workers": 1, "decode_batch_size": 64,
        }
        resp = client.post("/estimate", json=body)
        assert resp.status_code == 200
        data = resp.json()
        assert data["mode"] == "disagg"
        # Top-level parallelism is None for disagg; see prefill/decode_config.
        assert data["tp"] is None
        assert data["prefill_config"]["tp"] == 1
        assert data["prefill_config"]["moe_tp"] == 1
        assert data["prefill_config"]["moe_ep"] == 1
        assert data["prefill_config"]["num_workers"] == 4
        assert data["prefill_config"]["batch_size"] == 1
        assert data["decode_config"]["tp"] == 4
        assert data["decode_config"]["moe_tp"] == 4
        assert data["decode_config"]["moe_ep"] == 1
        assert data["decode_config"]["batch_size"] == 64
        assert data["tokens_per_second_per_gpu"] == pytest.approx(125.0)
        # Per-GPU peak is the worst case across pools, not summed.
        assert data["memory"] is None
        # SDK invoked in disagg mode with the per-role params.
        request, include = mock_estimate.call_args.args
        assert request.mode == "disagg"
        assert request.prefill_num_workers == 4
        assert request.decode_tp_size == 4
        assert include == set()

    def test_invalid_mode_rejected(self):
        body = {**VALID_ESTIMATE_BODY, "mode": "bogus"}
        resp = client.post("/estimate", json=body)
        assert resp.status_code == 422

    def test_requires_model_path(self):
        body = {**VALID_ESTIMATE_BODY}
        del body["model_path"]
        resp = client.post("/estimate", json=body)
        assert resp.status_code == 422

    def test_requires_system(self):
        body = {**VALID_ESTIMATE_BODY}
        del body["system"]
        resp = client.post("/estimate", json=body)
        assert resp.status_code == 422

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_value_error_returns_422(self, mock_estimate):
        mock_estimate.side_effect = ValueError("unsupported model/backend/GPU for estimation")
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 422

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_unexpected_error_returns_500(self, mock_estimate):
        mock_estimate.side_effect = RuntimeError("crash")
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert resp.status_code == 500

    @patch("tools.api_service.app._aisimulate_runner_factory")
    @patch("aisim.compiler.prediction_to_replay_spec")
    def test_model_config_is_forwarded_to_prediction(self, mock_compile, mock_factory):
        mock_report = MagicMock()
        mock_report.metrics = {
            "ttft_ms": 471.378, "tpot_ms": 28.118,
            "e2e_latency_ms": 28589.5, "output_throughput_tok_s": 4479.8,
            "num_total_gpus": 1.0, "power_w": None,
        }
        mock_report.metadata = {}
        mock_runner = MagicMock()
        mock_runner.run.return_value = mock_report
        mock_factory.return_value.create.return_value = mock_runner

        def check_config(config):
            assert Path(config.engine.model, "config.json").is_file()
            return MagicMock()

        mock_compile.side_effect = check_config
        body = {**VALID_ESTIMATE_BODY, "model_config": {"hidden_size": 8192, "architectures": ["LlamaForCausalLM"]}}
        request = app_module.EstimateRequest.model_validate(body)
        app_module._run_aisimulate_prediction(request, set())

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_inclusive_tpot(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        body = {**VALID_ESTIMATE_BODY, "inclusive_tpot": True}
        resp = client.post("/estimate", json=body)
        assert resp.status_code == 200
        data = resp.json()
        # inclusive = (ttft + tpot * (osl - 1)) / osl
        expected = (471.378 + 28.118 * (1000 - 1)) / 1000
        assert data["tpot"] == pytest.approx(expected)
        assert data["ttft"] == pytest.approx(471.378)

    @patch("tools.api_service.app._run_aisimulate_prediction")
    def test_inclusive_tpot_default_false(self, mock_estimate):
        mock_estimate.return_value = make_mock_estimate_result()
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert resp.json()["tpot"] == pytest.approx(28.118)


# ─── model-aware backend_version resolution ──────────────────────────────────

# The real replay error for a model the selected data never measured. The runner
# wraps it, so the service has to classify it by text, not by exception type.
EMPIRICAL_GAP = (
    "AISim replay failed: engine error: generalized engine worker 0 is now poisoned "
    "because a rank may have been partially mutated: executing attention-DP rank 0: external "
    "prefill prediction failed: AIC static_ctx evidence prediction failed: "
    "EmpiricalNotImplementedError: empirical estimation not implemented: No empirical "
    "utilisation data to estimate this op at query=[32.0, 2048.0, 1.0]: no own-shape, "
    "cross-shape, or sibling transfer reference available."
)


class TestVersionFallback:
    """A blank backend_version must find a version that can serve the model."""

    @pytest.fixture(autouse=True)
    def _reset_cache(self):
        app_module._clear_version_fallback_cache()
        yield
        app_module._clear_version_fallback_cache()

    def _patch_versions(self, monkeypatch, supported, slots):
        monkeypatch.setattr(app_module, "get_supported_databases", lambda: supported)
        monkeypatch.setattr(
            app_module, "get_version_slots",
            lambda system, backend: slots.get((system, backend)),
        )

    def _patch_versions_h200(self, monkeypatch):
        self._patch_versions(
            monkeypatch,
            supported={"h200_sxm": {"vllm": ["0.24.0", "0.31.0"]}},
            slots={("h200_sxm", "vllm"): {"current": "0.24.0", "next": "0.31.0"}},
        )

    def test_system_default_follows_the_current_slot(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        assert app_module._system_default_version("h200_sxm", "vllm") == "0.24.0"

    def test_system_default_is_newest_without_a_version_gate(self, monkeypatch):
        self._patch_versions(
            monkeypatch,
            supported={"h200_sxm": {"vllm": ["0.9.0", "0.10.0"]}},
            slots={},
        )
        assert app_module._system_default_version("h200_sxm", "vllm") == "0.10.0"

    def test_blank_version_uses_a_version_that_can_serve_the_model(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        data = resp.json()
        # Report the version that produced the numbers, not the caller's blank.
        assert data["backend_version"] == "0.31.0"
        assert calls == ["0.24.0", "0.31.0"]
        assert data["provenance"]["engine_version"] == "0.31.0"
        assert "used 0.31.0" in data["warnings"][0]

    def test_the_fallback_is_cached_per_model_system_and_backend(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)
        client.post("/estimate", json=VALID_ESTIMATE_BODY)

        calls.clear()
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        # The failed default is not retried on every request.
        assert calls == ["0.31.0"]

    def test_explicit_version_is_never_swapped_and_names_the_alternatives(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            raise RuntimeError(EMPIRICAL_GAP)

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post("/estimate", json={**VALID_ESTIMATE_BODY, "backend_version": "0.24.0"})

        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert "No empirical performance data" in detail
        assert "0.24.0" in detail
        # The client is told which versions the SDK ships so it can retry.
        assert "0.31.0" in detail
        assert calls == ["0.24.0"]

    def test_blank_version_reports_every_version_it_tried(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)

        def fake_prediction(req, include):
            raise RuntimeError(EMPIRICAL_GAP)

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert "Tried 0.24.0, 0.31.0" in detail
        assert "compute shape [32, 2048, 1]" in detail

    def test_a_passed_deadline_stops_a_second_attempt(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str] = []

        def run():
            calls.append("attempt")
            raise RuntimeError(EMPIRICAL_GAP)

        with pytest.raises(app_module._PerfDataGap):
            app_module._run_with_version_fallback(
                app_module.RecommendRequest.model_validate(VALID_RECOMMEND_BODY),
                run,
                deadline=time.monotonic() - 1,
            )

        # The first attempt always runs; the retry must not restart the budget.
        assert calls == ["attempt"]

    def test_other_failures_are_not_retried(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            raise RuntimeError("crash")

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 500
        assert calls == ["0.24.0"]

    def test_recommend_resolves_a_blank_version_the_same_way(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_recommendation(req, *, window=None, **kwargs):
            calls.append(req.backend_version)
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            # Report the version the SDK would have used for this attempt.
            candidate = MockCandidate()
            # Return a candidate at the window floor so the service ladder
            # stops after one call per version attempt.
            if window is not None:
                candidate.used_gpus = window[0]
            candidate.prediction_config["engine"]["backend_version"] = req.backend_version
            return make_mock_recommendation_result([candidate])

        monkeypatch.setattr(
            app_module, "_run_aisimulate_recommendation", fake_recommendation
        )

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        # The recommendation searched the version that has the model's data.
        assert calls == ["0.24.0", "0.31.0"]
        # Every returned config reports the version that served the request and
        # says the default could not.
        configs = resp.json()["configs"]
        assert configs
        assert all(cfg["backend_version"] == "0.31.0" for cfg in configs)
        assert all("used 0.31.0" in cfg["warnings"][0] for cfg in configs)

    def test_the_current_alias_falls_back_like_a_blank_version(self, monkeypatch):
        """``current`` means "the system default", not a pin on a literal version."""
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post(
            "/estimate", json={**VALID_ESTIMATE_BODY, "backend_version": "current"}
        )

        assert resp.status_code == 200
        assert calls == ["0.24.0", "0.31.0"]
        assert resp.json()["backend_version"] == "0.31.0"

    def test_other_slot_aliases_are_pins(self, monkeypatch):
        """``previous`` and ``next`` name a slot; never swap them silently."""
        self._patch_versions_h200(monkeypatch)
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            raise RuntimeError(EMPIRICAL_GAP)

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post(
            "/estimate", json={**VALID_ESTIMATE_BODY, "backend_version": "previous"}
        )

        assert resp.status_code == 422
        assert calls == ["previous"]

    def test_the_fallback_cache_is_scoped_to_the_request_shape(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        calls: list[tuple[int, str | None]] = []

        def fake_prediction(req, include):
            calls.append((req.isl, req.backend_version))
            if req.isl == 8192 and req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        long_context = client.post("/estimate", json={**VALID_ESTIMATE_BODY, "isl": 8192})
        assert long_context.status_code == 200
        assert calls == [(8192, "0.24.0"), (8192, "0.31.0")]

        calls.clear()
        # A different shape still gets the default, which covers it.
        short_context = client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert short_context.status_code == 200
        assert calls == [(4000, "0.24.0")]

    def test_the_fallback_cache_evicts_least_recently_used_shapes(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        monkeypatch.setattr(app_module, "_VERSION_FALLBACK_CACHE_MAX", 2)

        def fake_prediction(req, include):
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)
        for isl in (1024, 2048, 4096):
            response = client.post("/estimate", json={**VALID_ESTIMATE_BODY, "isl": isl})
            assert response.status_code == 200

        assert len(app_module._VERSION_FALLBACK_CACHE) == 2

    def test_the_cache_is_invalidated_when_the_system_default_changes(self, monkeypatch):
        versions = {"h200_sxm": {"vllm": ["0.24.0", "0.28.0", "0.31.0"]}}
        self._patch_versions(
            monkeypatch,
            supported=versions,
            slots={("h200_sxm", "vllm"): {"current": "0.24.0", "next": "0.31.0"}},
        )
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            if req.backend_version == "0.24.0":
                raise RuntimeError(EMPIRICAL_GAP)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)
        client.post("/estimate", json=VALID_ESTIMATE_BODY)
        assert calls == ["0.24.0", "0.31.0"]

        # The SDK moves `current` to 0.28.0; the cached 0.31.0 must not bypass it.
        self._patch_versions(
            monkeypatch,
            supported=versions,
            slots={("h200_sxm", "vllm"): {"current": "0.28.0", "next": "0.31.0"}},
        )
        calls.clear()
        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        assert calls == ["0.28.0"]

    def test_a_cached_fallback_that_is_no_longer_declared_is_ignored(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        request = app_module.EstimateRequest.model_validate(VALID_ESTIMATE_BODY)
        key = app_module._fallback_cache_key(
            request, app_module._system_default_version("h200_sxm", "vllm")
        )
        app_module._VERSION_FALLBACK_CACHE[key] = "0.99.0"
        calls: list[str | None] = []

        def fake_prediction(req, include):
            calls.append(req.backend_version)
            return make_mock_estimate_result()

        monkeypatch.setattr(app_module, "_run_aisimulate_prediction", fake_prediction)

        resp = client.post("/estimate", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        # A data update can retire a version; the stale entry is not replayed.
        assert calls == ["0.24.0"]

    def test_unwrapped_coverage_error_is_mapped_to_422(self, monkeypatch):
        self._patch_versions_h200(monkeypatch)
        error = RuntimeError(EMPIRICAL_GAP)
        with pytest.raises(app_module.HTTPException) as raised:
            app_module._common_error_handler(error, "memory", "org/model", "vllm", "h200_sxm")
        assert raised.value.status_code == 422
        assert "No empirical performance data" in raised.value.detail
        # /memory does not pick a version, so it names the ones the SDK ships.
        assert "Versions the SDK ships for h200_sxm: 0.24.0, 0.31.0" in raised.value.detail


# ─── model_config passthrough tests ──────────────────────────────────────────

class TestModelConfigPassthrough:

    @patch("aisim.recommend.run_recommendation")
    @patch("tools.api_service.app._aisimulate_runner_factory")
    def test_recommend_model_config_is_forwarded(self, mock_factory, mock_run):
        def check(config, **_kwargs):
            assert Path(config.engine.model, "config.json").is_file()
            return make_mock_recommendation_result()

        mock_run.side_effect = check
        body = {**VALID_RECOMMEND_BODY, "model_config": {"hidden_size": 8192, "architectures": ["LlamaForCausalLM"]}}
        request = app_module.RecommendRequest.model_validate(body)
        app_module._run_aisimulate_recommendation(request)

    @patch("tools.api_service.app.estimate_kv_cache")
    def test_memory_accepts_model_config(self, mock_kv):
        mock_kv.return_value = MOCK_KV_CACHE_RESULT
        body = {**VALID_MEMORY_BODY, "model_config": {"hidden_size": 8192, "architectures": ["LlamaForCausalLM"]}}
        resp = client.post("/memory", json=body)
        assert resp.status_code == 200

    @patch("aisim.recommend.run_recommendation")
    @patch("tools.api_service.app._aisimulate_runner_factory")
    def test_empty_model_config_is_ignored(self, mock_factory, mock_run):
        def check(config, **_kwargs):
            assert config.engine.model == "Qwen/Qwen3-32B"
            return make_mock_recommendation_result()

        mock_run.side_effect = check
        body = {**VALID_RECOMMEND_BODY, "model_config": {}}
        request = app_module.RecommendRequest.model_validate(body)
        app_module._run_aisimulate_recommendation(request)

    def test_invalid_model_config_reaches_aisimulate(self):
        body = {**VALID_RECOMMEND_BODY, "model_config": {"additionalProp1": {}}}
        request = app_module.RecommendRequest.model_validate(body)
        with patch("aisim.recommend.run_recommendation", side_effect=ValueError("invalid model config")), pytest.raises(
            ValueError, match="invalid model config"
        ):
            app_module._run_aisimulate_recommendation(request)


class TestOpenTelemetry:
    """Tests for OpenTelemetry instrumentation integration."""

    def test_otel_gracefully_degrades_when_unavailable(self):
        """Service starts successfully even if OpenTelemetry deps aren't installed."""
        # The app already initialized; verify it responds
        resp = client.get("/systems")
        assert resp.status_code == 200

    def test_obs_flag_set_correctly(self):
        """Verify the _OBS flag is set based on configiq[otel] import success."""
        # The flag should be True if the otel extra is installed, False otherwise
        assert isinstance(app_module._OBS, bool)

        # If available, the shared observability module should have been imported
        if app_module._OBS:
            assert hasattr(app_module, "observability")


class TestMCPServer:
    """Tests for Model Context Protocol (MCP) server integration."""

    def test_mcp_gracefully_degrades_when_unavailable(self):
        """Service starts successfully even if fastapi-mcp isn't installed."""
        resp = client.get("/systems")
        assert resp.status_code == 200

    # Every REST operation the README promises as an MCP tool, by the name
    # fastapi-mcp gives it (the FastAPI operation id).
    EXPECTED_MCP_TOOLS = frozenset({
        "post_recommend_recommend_post",
        "post_predict_predict_post",
        "post_memory_memory_post",
        "get_models_models_get",
        "get_systems_systems_get",
        "get_backends_backends_get",
    })

    def test_mcp_exposes_every_api_route(self):
        """MCP is mounted after the last route, so every endpoint is a tool.

        fastapi-mcp snapshots the routes when the server is built; mounting
        earlier silently exposed only /backends.
        """
        if not app_module._MCP:
            pytest.skip("fastapi-mcp not installed")
        tools = {t.name for t in app_module._MCP_SERVER.tools}
        missing = self.EXPECTED_MCP_TOOLS - tools
        assert not missing, f"not exposed as MCP tools: {sorted(missing)}"

    def test_mcp_serves_sse_and_streamable_http(self):
        """SSE stays at /mcp; streamable HTTP is served at /mcp/http."""
        if not app_module._MCP:
            pytest.skip("fastapi-mcp not installed")
        routes = {(getattr(r, "path", ""), m) for r in app.routes for m in (getattr(r, "methods", None) or ())}
        assert ("/mcp", "GET") in routes
        assert ("/mcp/messages/", "POST") in routes
        assert any(getattr(r, "path", "") == "/mcp/http" for r in app.routes)

    def test_streamable_http_lists_the_tools(self):
        """An MCP client speaking streamable HTTP sees the API's tools."""
        if not app_module._MCP:
            pytest.skip("fastapi-mcp not installed")
        with TestClient(app, follow_redirects=False) as c:
            names = _mcp_http_tool_names(c, "/mcp/http")
        assert self.EXPECTED_MCP_TOOLS <= names


def _mcp_http_tool_names(c: TestClient, path: str) -> set[str]:
    """initialize -> notifications/initialized -> tools/list over streamable HTTP."""
    import json as _json

    headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}

    def rpc(body: dict, session: str | None = None):
        h = dict(headers)
        if session:
            h["mcp-session-id"] = session
        resp = c.post(path, json=body, headers=h)
        assert resp.status_code in (200, 202), resp.text
        return resp

    def payload(resp) -> dict:
        if resp.headers.get("content-type", "").startswith("text/event-stream"):
            data = [ln[5:].strip() for ln in resp.text.splitlines() if ln.startswith("data:")]
            return _json.loads(data[-1])
        return resp.json()

    init = rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-03-26", "capabilities": {},
        "clientInfo": {"name": "test", "version": "0"}}})
    session = init.headers.get("mcp-session-id")
    assert payload(init)["result"]["serverInfo"]["name"]
    rpc({"jsonrpc": "2.0", "method": "notifications/initialized"}, session)
    listed = payload(rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, session))
    return {t["name"] for t in listed["result"]["tools"]}


class TestMetrics:
    """Tests for /metrics endpoint with content negotiation."""

    def test_metrics_unavailable_without_otel(self):
        """Metrics endpoint returns 503 when OpenTelemetry not installed."""
        if app_module._OBS:
            pytest.skip("the otel extra is installed")

        resp = client.get("/metrics")
        assert resp.status_code == 503
        assert "unavailable" in resp.json()["detail"].lower()

    def test_metrics_prometheus_format_default(self):
        """Metrics endpoint returns Prometheus text format by default."""
        if not app_module._OBS:
            pytest.skip("the otel extra is not installed")

        resp = client.get("/metrics")
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("text/plain")
        # Prometheus format should contain metric names and HELP/TYPE comments
        assert b"# HELP" in resp.content or b"# TYPE" in resp.content

    def test_metrics_prometheus_format_explicit(self):
        """Metrics endpoint returns Prometheus format with text/plain Accept header."""
        if not app_module._OBS:
            pytest.skip("the otel extra is not installed")

        resp = client.get("/metrics", headers={"Accept": "text/plain"})
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("text/plain")

    def test_metrics_otlp_json_format(self):
        """Metrics endpoint returns OTLP JSON format with worker identification."""
        if not app_module._OBS:
            pytest.skip("the otel extra is not installed")

        # Make a request to generate some metrics
        client.get("/systems")

        resp = client.get("/metrics", headers={"Accept": "application/json"})
        assert resp.status_code == 200

        # Verify it's valid JSON
        data = resp.json()
        assert "resourceMetrics" in data

        # Verify resource attributes include worker identification
        resource_attrs = data["resourceMetrics"][0]["resource"]["attributes"]
        attr_keys = {attr["key"] for attr in resource_attrs}
        assert "service.instance.id" in attr_keys
        assert "process.pid" in attr_keys

        # Verify metrics are present
        scope_metrics = data["resourceMetrics"][0]["scopeMetrics"]
        assert len(scope_metrics) > 0
        assert len(scope_metrics[0]["metrics"]) > 0


class TestSimulatorRevision:
    """Each simulator reports the commit of the artifact this image runs."""

    def test_sdk_commit_comes_from_the_direct_url_release_tag(self, monkeypatch):
        import json
        from importlib import metadata

        payload = json.dumps({
            "url": (
                "https://github.com/redhat-performance/aisim/releases/download/"
                "deploy-api-v0.14.0%2Ba14e97a8/"
                "aisim-0.14.0-cp311-abi3-manylinux_2_28_x86_64.whl"
            )
        })

        class Dist:
            def read_text(self, name: str) -> str:
                assert name == "direct_url.json"
                return payload

        def distribution(name: str):
            if name == "aisim":
                return Dist()
            raise metadata.PackageNotFoundError(name)

        monkeypatch.setattr(metadata, "distribution", distribution)

        assert app_module._installed_aisimulate_commit() == "a14e97a8"

    def test_sdk_commit_is_absent_without_a_direct_url(self, monkeypatch):
        from importlib import metadata

        def distribution(name: str):
            raise metadata.PackageNotFoundError(name)

        monkeypatch.setattr(metadata, "distribution", distribution)

        assert app_module._installed_aisimulate_commit() is None

    def test_blis_commit_follows_its_release_and_never_drifts(self, monkeypatch):
        monkeypatch.delenv("BLIS_COMMIT", raising=False)
        monkeypatch.delenv("BLIS_VERSION", raising=False)
        assert app_module.blis_commit() == blis_runtime.DEFAULT_BLIS_COMMIT

        # An overridden version without its commit must report no revision
        # rather than the default build's commit.
        monkeypatch.setenv("BLIS_VERSION", "0.20.0")
        assert app_module.blis_commit() is None

        # The default build resolves its commit even when the image sets only
        # BLIS_VERSION, as the Containerfile does.
        monkeypatch.setenv("BLIS_VERSION", blis_runtime.DEFAULT_BLIS_VERSION)
        assert app_module.blis_commit() == blis_runtime.DEFAULT_BLIS_COMMIT

        monkeypatch.setenv("BLIS_COMMIT", "abc1234")
        assert app_module.blis_commit() == "abc1234"

    def test_blis_release_reports_the_upstream_release_with_a_v_prefix(self, monkeypatch):
        monkeypatch.delenv("BLIS_VERSION", raising=False)

        assert app_module.blis_release() == blis_runtime.DEFAULT_BLIS_RELEASE

        # The image states the release it was published from.
        monkeypatch.setenv("BLIS_VERSION", blis_runtime.DEFAULT_BLIS_VERSION)
        assert app_module.blis_release() == blis_runtime.DEFAULT_BLIS_RELEASE

        # Another image's release is reported as that image states it.
        monkeypatch.setenv("BLIS_VERSION", "0.21.0")
        assert app_module.blis_release() == "v0.21.0"

    def test_aisim_release_reports_the_sdk_version_with_a_v_prefix(self, monkeypatch):
        import aisim

        monkeypatch.setattr(aisim, "__version__", "0.15.0")
        assert app_module._installed_aisimulate_version() == "v0.15.0"

        monkeypatch.setattr(aisim, "__version__", "v0.15.0")
        assert app_module._installed_aisimulate_version() == "v0.15.0"


# ─── engine limits (include=engine) ──────────────────────────────────────────


def _evaluated_prediction(request):
    """A prediction that carries the spec it compiled, as a real run does.

    ``_run_aisimulate_prediction`` attaches ``spec``/``spec_config`` only when
    the caller asked for engine limits, so this double mirrors that and lets a
    test tell the requested branch from the omitted one.
    """
    from aisim.compiler import prediction_to_replay_spec

    config = app_module._aisimulate_prediction_config(request)
    result = app_module._PredictionResult({"ttft_ms": 471.378, "tpot_ms": 28.118})
    result.spec = prediction_to_replay_spec(config)
    result.spec_config = config
    return result


class TestEngineLimits:
    def test_predict_reports_the_limits_the_run_compiled(self, monkeypatch):
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_prediction",
            lambda req, include: (
                _evaluated_prediction(req)
                if "engine" in include
                else make_mock_estimate_result()
            ),
        )

        resp = client.post("/predict?include=engine", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        engine = resp.json()["engine"]
        assert engine["mode"] == "agg"
        assert engine["backend"] == "vllm"
        # Read back from the compiled spec: TP from the request, the scheduler
        # limits and block size from what the simulator resolved.
        assert engine["agg"]["tensor_parallel_size"] == {"value": 2, "source": "evaluated"}
        assert engine["agg"]["replicas"] == {"value": 1, "source": "evaluated"}
        assert engine["agg"]["max_model_len"]["value"] == 5000
        assert engine["agg"]["max_num_seqs"]["value"] == 128
        assert engine["agg"]["max_num_batched_tokens"]["value"] == 8192
        assert engine["agg"]["block_size"]["value"] == 64
        assert engine["agg"]["enable_prefix_caching"]["value"] is True
        assert engine["prefill"] is None
        assert engine["decode"] is None

    def test_predict_omits_the_section_unless_asked(self, monkeypatch):
        monkeypatch.setattr(
            app_module, "_run_aisimulate_prediction", lambda req, include: make_mock_estimate_result()
        )

        resp = client.post("/predict", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        assert resp.json()["engine"] is None

    def test_a_stand_in_prediction_never_invents_limits(self, monkeypatch):
        # No compiled spec means no evaluated limits: an unavailable run or a
        # double must report nothing rather than a reconstructed default.
        monkeypatch.setattr(
            app_module, "_run_aisimulate_prediction", lambda req, include: make_mock_estimate_result()
        )

        resp = client.post("/predict?include=engine", json=VALID_ESTIMATE_BODY)

        assert resp.status_code == 200
        assert resp.json()["engine"] is None

    def test_a_disaggregated_run_reports_both_pools(self, monkeypatch):
        monkeypatch.setattr(
            app_module,
            "_run_aisimulate_prediction",
            lambda req, include: (
                _evaluated_prediction(req) if "engine" in include else make_mock_estimate_result()
            ),
        )
        body = {
            **VALID_ESTIMATE_BODY,
            "mode": "disagg",
            "prefill_tp_size": 1,
            "prefill_num_workers": 2,
            "decode_tp_size": 2,
            "decode_num_workers": 3,
        }

        resp = client.post("/predict?include=engine", json=body)

        assert resp.status_code == 200, resp.text
        engine = resp.json()["engine"]
        assert engine["mode"] == "disagg"
        assert engine["agg"] is None
        assert engine["prefill"]["tensor_parallel_size"]["value"] == 1
        assert engine["prefill"]["replicas"]["value"] == 2
        assert engine["decode"]["tensor_parallel_size"]["value"] == 2
        assert engine["decode"]["replicas"]["value"] == 3


class TestEngineFromConfig:
    def test_a_saved_config_is_compiled_for_its_limits(self):
        request = app_module.EstimateRequest(**{**VALID_ESTIMATE_BODY, "backend_version": "0.24.0"})
        config = app_module._aisimulate_prediction_config(request)

        engine = app_module._engine_section_from_config(
            config.model_dump(), model=VALID_ESTIMATE_BODY["model_path"]
        )

        assert engine is not None
        assert engine.mode == "agg"
        assert engine.backend_version == "0.24.0"
        assert engine.model == VALID_ESTIMATE_BODY["model_path"]
        assert engine.agg.max_model_len.value == 5000

    def test_a_config_the_sdk_cannot_compile_yields_no_section(self):
        assert app_module._engine_section_from_config({"engine": "not-a-mapping"}, model="m") is None
        assert app_module._engine_section_from_config({}, model="m") is None
        assert app_module._engine_section_from_config(None, model="m") is None

    def test_a_prediction_without_a_compiled_spec_reports_nothing(self):
        assert app_module._prediction_engine(make_mock_estimate_result(), model="m") is None

    def test_a_prediction_with_a_compiled_spec_reports_it(self):
        request = app_module.EstimateRequest(**VALID_ESTIMATE_BODY)
        prediction = _evaluated_prediction(request)

        engine = app_module._prediction_engine(prediction, model=VALID_ESTIMATE_BODY["model_path"])

        assert engine is not None
        assert engine.agg.tensor_parallel_size.value == 2


class TestRecordEngineLimits:
    def _record(self, *, prediction_config):
        return MockLedgerCandidate(
            used_gpus=4,
            metrics=_demand_metrics(12.0),
            provenance=MockLedgerProvenance(
                topology={
                    "deployment_mode": "agg",
                    "tp": 4,
                    "pp": 1,
                    "attention_dp": 1,
                    "replicas": 1,
                }
            ),
            prediction_config=prediction_config,
        )

    def test_include_engine_reads_the_limits_the_record_was_measured_with(self):
        saved = app_module._aisimulate_prediction_config(
            app_module.EstimateRequest(**VALID_ESTIMATE_BODY)
        )
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        config = app_module._demand_config_from_record(
            self._record(prediction_config=saved.model_dump()), request, include={"engine"}
        )

        assert config.engine is not None
        assert config.engine.agg.tensor_parallel_size.value == 2
        assert config.engine.agg.max_num_seqs.value == 128

    def test_a_record_without_a_prediction_config_reports_no_engine(self):
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        config = app_module._demand_config_from_record(
            self._record(prediction_config=None), request, include={"engine"}
        )

        assert config.engine is None

    def test_the_section_is_absent_when_engine_was_not_requested(self):
        saved = app_module._aisimulate_prediction_config(
            app_module.EstimateRequest(**VALID_ESTIMATE_BODY)
        )
        request = app_module.RecommendRequest.model_validate(VALID_DEMAND_BODY)

        config = app_module._demand_config_from_record(
            self._record(prediction_config=saved.model_dump()), request, include=set()
        )

        assert config.engine is None


class TestRecommendEngineIncludeEndpoints:
    """`include=engine` reaches every objective, not only the capacity path."""

    def _saved_config(self):
        return app_module._aisimulate_prediction_config(
            app_module.EstimateRequest(**VALID_ESTIMATE_BODY)
        ).model_dump()

    def _record(self, *, used_gpus: int, prediction_config):
        """One ledger record with the attributes the Pareto row reads."""
        return types.SimpleNamespace(
            candidate_id=f"candidate-{used_gpus:06d}",
            status="feasible",
            reason_category=None,
            used_gpus=used_gpus,
            metrics={},
            objectives=None,
            provenance=types.SimpleNamespace(
                topology={"deployment_mode": "agg"}, performance_data=[]
            ),
            prediction_config=prediction_config,
        )

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_min_gpus_reports_the_candidate_limits(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result(
            [MockCandidate(prediction_config=self._saved_config())]
        )

        resp = client.post("/recommend?include=engine", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200, resp.text
        engine = resp.json()["configs"][0]["engine"]
        assert engine is not None
        assert engine["model"] == VALID_RECOMMEND_BODY["model_path"]
        assert engine["mode"] == "agg"
        assert engine["agg"]["tensor_parallel_size"]["value"] == 2

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_min_gpus_omits_engine_without_the_flag(self, mock_recommend):
        mock_recommend.return_value = make_mock_recommendation_result()

        resp = client.post("/recommend", json=VALID_RECOMMEND_BODY)

        assert resp.status_code == 200
        assert resp.json()["configs"][0]["engine"] is None

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_demand_winner_reports_the_limits_it_was_measured_with(self, mock_recommend):
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(
                    used_gpus=2,
                    metrics=_demand_metrics(12.0),
                    prediction_config=self._saved_config(),
                )
            ],
            counts=MockRecommendationCounts(evaluated=1),
        )

        resp = client.post("/recommend?include=engine", json=VALID_DEMAND_BODY)

        assert resp.status_code == 200, resp.text
        config = resp.json()["configs"][0]
        assert config["bs"] == config["engine"]["agg"]["max_num_seqs"]["value"] == 128

    @patch("tools.api_service.app._run_aisimulate_recommendation")
    def test_demand_winner_without_a_config_reports_no_engine(self, mock_recommend):
        mock_recommend.return_value = MockLedgerRecommendationResult(
            candidates=[
                MockLedgerCandidate(
                    used_gpus=2,
                    metrics=_demand_metrics(12.0),
                    prediction_config=None,
                )
            ],
            counts=MockRecommendationCounts(evaluated=1),
        )

        resp = client.post("/recommend?include=config,memory,engine", json=VALID_DEMAND_BODY)

        assert resp.status_code == 200
        config = resp.json()["configs"][0]
        assert config["engine"] is None
        assert config["serving_config"] is None
        assert config["memory_breakdown"] is None
        assert config["bs"] is None

    @patch("tools.api_service.app._run_pareto_recommendation")
    def test_pareto_candidates_each_report_their_own_limits(self, mock_run):
        first = self._record(used_gpus=2, prediction_config=self._saved_config())
        second = self._record(
            used_gpus=4,
            prediction_config=app_module._aisimulate_prediction_config(
                app_module.EstimateRequest(**{**VALID_ESTIMATE_BODY, "tp_size": 4})
            ).model_dump(),
        )
        mock_run.return_value = (
            MockParetoResult(candidates=[first, second], selected_candidates=[first]),
            (1, 16),
        )

        resp = client.post("/recommend?include=engine", json=VALID_PARETO_BODY)

        assert resp.status_code == 200, resp.text
        engines = [candidate["engine"] for candidate in resp.json()["candidates"]]
        assert engines[0] is not None and engines[1] is not None
        assert engines[0]["agg"]["tensor_parallel_size"]["value"] == 2
        assert engines[1]["agg"]["tensor_parallel_size"]["value"] == 4

    @patch("tools.api_service.app._run_pareto_recommendation")
    def test_pareto_omits_engine_without_the_flag(self, mock_run):
        mock_run.return_value = (
            MockParetoResult(candidates=[self._record(used_gpus=2, prediction_config=None)]),
            (1, 16),
        )

        resp = client.post("/recommend", json=VALID_PARETO_BODY)

        assert resp.status_code == 200
        assert all(
            candidate["engine"] is None for candidate in resp.json()["candidates"]
        )
