"""The measured client's protocol, as BLIS receives it and as the gateway answers it.

Each test reads what the gateway hands BLIS (the workload specification file it
writes beside the scenario), what it refuses, or what it reports back. None reads
the source text of the adapter.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import yaml
from fastapi.testclient import TestClient

from tests.unit.tools.test_blis import _resolving, _result, catalog  # noqa: F401 (fixture)
from tools.api_service.app import app
from tools.api_service.blis import service as blis_service
from tools.api_service.blis.errors import BlisUnsupportedRequest

client = TestClient(app)


def _estimate(**overrides):
    values = {
        "model_path": "Qwen/Qwen3-32B", "system": "h100_sxm", "backend": "vllm", "backend_version": None,
        "isl": 1000, "osl": 200, "concurrency": 16, "tp": 2, "pp": 1, "dp": 1,
    }
    values.update(overrides)
    return blis_service.EstimateInput(**values)


def _with_protocol(result: dict, *, name="guidellm-concurrent", window_requests=40, duration_s=60.0,
                   generated=48, completed=44, in_flight=4) -> dict:
    """The parts of a Result v4 document a protocol run adds."""
    result["frame"] = {
        "protocol": {
            "name": name,
            "source": "GuideLLM 0.8.1",
            "ramp_up_s": 10,
            "duration_s": duration_s,
            "in_flight_at_end": "cancelled",
            "unmodelled": ["warm-up primer"],
        },
        "phases": {"warmup": {"rule": "none"}},
    }
    result["window"] = {"start_us": 0, "end_us": int(duration_s * 1e6), "duration_s": duration_s, "requests": window_requests}
    result["requests"] = {
        "generated": generated,
        "completed": completed,
        "dropped": {"unservable": 0},
        "in_flight_at_horizon": in_flight,
        "not_started": 0,
    }
    return result


class _Run:
    """A stand-in for `blis run` that keeps what the gateway handed it."""

    def __init__(self, result: dict | None = None):
        self.result = result if result is not None else _with_protocol(_result(completed=44))
        self.requests: list = []
        self.workload: dict | None = None
        self.files: list[str] = []

    def __call__(self, _runtime, run_request, *, timeout_seconds):
        self.requests.append(run_request)
        directory = Path(run_request.scenario_directory)
        self.files = sorted(path.name for path in directory.iterdir())
        if run_request.workload_spec:
            self.workload = yaml.safe_load((directory / run_request.workload_spec).read_text())
        return self.result


def _run(monkeypatch, catalog, protocol, **estimate):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    run = _Run()
    monkeypatch.setattr(blis_service, "run_blis", run)
    prediction = blis_service.estimate(_estimate(workload=protocol, **estimate))
    return run, prediction


def test_blis_receives_the_preset_and_the_runs_open_fields(monkeypatch, catalog):  # noqa: F811
    run, _ = _run(
        monkeypatch, catalog,
        {"name": "guidellm-concurrent", "ramp_up_seconds": 35, "duration_seconds": 275.5, "warmup_seconds": 25},
    )

    spec = run.workload
    assert spec["protocol"] == "guidellm-concurrent"
    assert (spec["duration_us"], spec["warmup_us"]) == (275_500_000, 25_000_000)
    (client_spec,) = spec["clients"]
    assert client_spec["concurrency"] == 16
    assert client_spec["ramp_up_us"] == 35_000_000
    assert client_spec["input_distribution"]["params"]["value"] == 1000
    assert client_spec["output_distribution"]["params"]["value"] == 200


def test_the_gateway_never_sets_a_field_the_preset_fixes(monkeypatch, catalog):  # noqa: F811
    run, _ = _run(monkeypatch, catalog, {"name": "inferencex-serving", "num_requests": 160})

    # The preset owns the length draw and how the clients start: the specification
    # states neither a range ratio, a ramp-up, a duration nor a warm-up.
    assert run.workload["num_requests"] == 160
    for fixed in ("random_range_ratio", "duration_us", "warmup_us", "warmup_requests"):
        assert fixed not in run.workload
    assert "ramp_up_us" not in run.workload["clients"][0]


def test_a_protocol_run_is_one_specification_not_length_and_count_flags(monkeypatch, catalog):  # noqa: F811
    run, _ = _run(monkeypatch, catalog, {"name": "guidellm-concurrent", "duration_seconds": 60})

    request = run.requests[0]
    assert request.workload_spec == "workload.yaml"
    assert "workload.yaml" in run.files


def test_the_prediction_reports_what_the_run_followed(monkeypatch, catalog):  # noqa: F811
    _, prediction = _run(monkeypatch, catalog, {"name": "guidellm-concurrent", "duration_seconds": 60})

    report = prediction.protocol
    assert report["name"] == "guidellm-concurrent"
    assert report["window"]["requests"] == 40
    assert report["requests"]["in_flight_at_horizon"] == 4
    assert report["unmodelled"] == ["warm-up primer"]


def test_a_run_without_a_protocol_reports_none(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(blis_service, "run_blis", lambda *_a, **_k: _result())

    assert blis_service.estimate(_estimate()).protocol is None


@pytest.mark.parametrize(
    ("protocol", "field"),
    [
        ({"name": "guidellm-concurrent"}, "duration_seconds"),
        ({"name": "guidellm-concurrent", "ramp_up_seconds": 35}, "duration_seconds"),
        ({"name": "inferencex-serving"}, "num_requests"),
        ({"name": "vllm-bench-serve"}, "num_requests"),
        ({"name": "inferencex-serving", "num_requests": 10, "ramp_up_seconds": 5}, "ramp_up_seconds"),
        ({"name": "inferencex-serving", "num_requests": 10, "duration_seconds": 5}, "duration_seconds"),
        ({"name": "guidellm-concurrent", "duration_seconds": 60, "warmup_seconds": 1, "warmup_requests": 2}, "warmup_requests"),
        ({"name": "guidellm-concurrent", "duration_seconds": 60, "num_requests": 5}, "num_requests"),
        ({"name": "guidellm-concurrent", "duration_seconds": 60, "warmup_seconds": 60}, "warmup_seconds"),
    ],
)
def test_a_missing_or_foreign_field_is_refused_by_name_before_blis_runs(monkeypatch, catalog, protocol, field):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    run = _Run()
    monkeypatch.setattr(blis_service, "run_blis", run)

    with pytest.raises(BlisUnsupportedRequest, match=f"workload_protocol.*{field}"):
        blis_service.estimate(_estimate(workload=protocol))

    assert run.requests == []


def test_a_protocol_and_a_request_count_are_not_mixed(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(blis_service, "run_blis", _Run())

    with pytest.raises(BlisUnsupportedRequest, match="requests_per_load_unit"):
        blis_service.estimate(_estimate(
            workload={"name": "guidellm-concurrent", "duration_seconds": 60}, requests_per_load_unit=10,
        ))


def test_a_disaggregated_prediction_refuses_a_protocol(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    monkeypatch.setattr(blis_service, "run_blis", _Run())

    with pytest.raises(BlisUnsupportedRequest, match="disaggregated"):
        blis_service.estimate(_estimate(
            mode="disagg", fabric="roce-200g",
            workload={"name": "guidellm-concurrent", "duration_seconds": 60},
        ))


def test_a_run_that_ends_before_any_request_completes_says_so_and_not_context(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    nothing = _with_protocol(
        _result(completed=0), window_requests=0, duration_s=0.1, generated=16, completed=0, in_flight=1,
    )
    monkeypatch.setattr(blis_service, "run_blis", _Run(nothing))

    with pytest.raises(BlisUnsupportedRequest) as refusal:
        blis_service.estimate(_estimate(workload={"name": "guidellm-concurrent", "duration_seconds": 0.1}))

    message = str(refusal.value)
    assert "no request completed inside the measured window" in message
    assert "0.1 s run" in message and "0 of 16" in message and "1 cancelled in flight" in message
    assert "served context window" not in message


def test_a_run_whose_requests_all_time_out_says_so(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    timed_out = _with_protocol(_result(completed=0), window_requests=0, generated=300, completed=0, in_flight=0)
    timed_out["requests"]["timed_out"] = 300
    monkeypatch.setattr(blis_service, "run_blis", _Run(timed_out))

    with pytest.raises(BlisUnsupportedRequest, match=r"0 of 300 generated request\(s\) completed, 300 timed out"):
        blis_service.estimate(_estimate(workload={"name": "guidellm-concurrent", "duration_seconds": 1800}))


def test_a_run_that_measures_nothing_after_its_warm_up_says_so(monkeypatch, catalog):  # noqa: F811
    _resolving(monkeypatch, catalog, "/opt/blis", ())
    nothing = _with_protocol(_result(completed=3), window_requests=0, generated=16, completed=3)
    monkeypatch.setattr(blis_service, "run_blis", _Run(nothing))

    with pytest.raises(BlisUnsupportedRequest, match=r"warm-up 20 s excluded"):
        blis_service.estimate(_estimate(
            workload={"name": "guidellm-concurrent", "duration_seconds": 60, "warmup_seconds": 20},
        ))


@pytest.mark.parametrize("window", [30.0, 99.5, 250.733, 600.0])
def test_doubling_the_recorded_window_never_shortens_the_simulated_run(monkeypatch, catalog, window):  # noqa: F811
    durations = []
    for seconds in (window, 2 * window):
        run, _ = _run(monkeypatch, catalog, {"name": "guidellm-concurrent", "duration_seconds": seconds})
        durations.append(run.workload["duration_us"])

    assert durations[1] >= durations[0]
    assert durations[1] == pytest.approx(2 * durations[0], abs=1)


def test_the_ramp_up_of_the_run_is_the_ramp_up_blis_is_asked_for(monkeypatch, catalog):  # noqa: F811
    asked = []
    for ramp in (0, 17.5, 35):
        run, _ = _run(
            monkeypatch, catalog, {"name": "guidellm-concurrent", "duration_seconds": 100, "ramp_up_seconds": ramp},
        )
        asked.append(run.workload["clients"][0].get("ramp_up_us", 0))

    assert asked == [0, 17_500_000, 35_000_000]


# --- the endpoint -----------------------------------------------------------------------------

BODY = {
    "model_path": "Qwen/Qwen3-32B", "system": "h200_sxm", "backend": "vllm",
    "isl": 2048, "osl": 128, "tp_size": 2, "batch_size": 8, "simulator": "blis",
    "workload_protocol": {"name": "guidellm-concurrent", "duration_seconds": 60},
}


def _prediction(protocol=None):
    return SimpleNamespace(
        summary={"ttft_ms": 80.0, "tpot_ms": 20.0, "ttft_p50_ms": 62.0, "tpot_p50_ms": 19.0, "e2e_p50_ms": 2500.0,
                 "e2e_latency_ms": 2640.0, "output_throughput_tok_s": 500.0, "num_total_gpus": 2.0, "power_w": None},
        provenance={"simulator": "blis", "simulator_version": "0.22.0", "requested_model": "Qwen/Qwen3-32B",
                    "resolved_model": "qwen3-32b", "model_source": "blis-catalog", "system": "h200_sxm",
                    "hardware": "h200", "engine_version": "0.31.0"},
        serving_config=None, warnings=[], memory_pools=(), protocol=protocol,
    )


def test_the_endpoint_hands_the_protocol_to_blis_and_returns_what_ran():
    followed = {"name": "guidellm-concurrent", "window": {"requests": 40}}
    with patch("tools.api_service.app.run_blis_estimate", return_value=_prediction(followed)) as run:
        response = client.post("/predict", json=BODY)

    assert response.status_code == 200
    assert run.call_args.args[0].workload == {
        "name": "guidellm-concurrent", "ramp_up_seconds": None, "duration_seconds": 60.0,
        "warmup_seconds": None, "warmup_requests": None, "num_requests": None,
    }
    assert response.json()["workload_protocol"] == followed


def test_another_simulator_refuses_a_protocol_by_name():
    response = client.post("/predict", json={**BODY, "simulator": "aisim"})

    assert response.status_code == 422
    assert "workload_protocol" in response.json()["detail"]


def test_a_field_the_preset_fixes_cannot_be_sent():
    protocol = {**BODY["workload_protocol"], "random_range_ratio": 0.5}
    response = client.post("/predict", json={**BODY, "workload_protocol": protocol})

    assert response.status_code == 422
    assert "random_range_ratio" in str(response.json())
