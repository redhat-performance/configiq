"""The decision-stage report folds BLIS's front prediction into a Pareto sweep."""

from __future__ import annotations

import json
import math
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from tools.api_service.blis import front as front_module
from tools.api_service.blis.front import build_front, parse_front_report
from tools.api_service.blis.runner import BlisExecutionError, BlisTimeoutError
from tools.api_service.blis.runtime import BlisRuntime

RUNTIME = BlisRuntime("/opt/blis")


def _result(metric: float = 1.0) -> dict[str, Any]:
    return {
        "kind": "Result",
        "schema_version": 4,
        "name": "the Result's own name",
        "metrics": {
            "total_tokens_per_second_per_gpu": {"value": metric},
            "tpot_p90_ms": {"value": 4.0},
            "ttft_p90_ms": {"value": 50.0},
        },
    }


def _report(**overrides: Any) -> dict[str, Any]:
    report: dict[str, Any] = {
        "kind": "FrontReport",
        "schema_version": 2,
        "artifact": {
            "dir": "the shipped artifact",
            "training_data_hash": "sha256:abc",
            "role_counts": {"fit": 10, "select": 2},
            "writer_commit": "519a9d96",
            "features": 28,
        },
        "epsilon": 0.05,
        "points": [
            {
                "name": "agg-tp8-c1",
                "basis": "simulated",
                "log_throughput_per_gpu": 5.4,
                "fronts": {
                    "XI": {
                        "answered": True,
                        "on_front": True,
                        "front_score": 0.8,
                    },
                },
            },
        ],
        "certification": {
            "available": True,
            "alpha": 0.1,
            "fronts": {
                "XI": {
                    "bound": 0.9,
                    "training_pairs": 195,
                    "pairs": 2,
                    "certified": 1,
                    "coverage": 0.5,
                    "dominance_pairs": 1,
                    "certified_dominance": 1,
                },
            },
        },
    }
    report.update(overrides)
    return report


def test_the_front_reads_the_sweeps_results_under_their_candidate_ids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}

    def fake_run(command: list[str], *, operation: str, timeout_seconds: float) -> str:
        captured["command"] = command
        captured["operation"] = operation
        captured["timeout"] = timeout_seconds
        context_path = Path(command[3])
        captured["context"] = json.loads(context_path.read_text())
        paths = [Path(part) for part in command if part.endswith(".json") and "context" not in Path(part).name]
        captured["documents"] = [json.loads(path.read_text()) for path in paths]
        return json.dumps(_report())

    monkeypatch.setattr(front_module, "run_blis_command", fake_run)

    report = build_front(
        RUNTIME,
        [("agg-tp8-c1", _result())],
        isl=2048,
        osl=128,
    )

    command = captured["command"]
    assert command[:3] == ["/opt/blis", "front", "--context"]
    assert captured["operation"] == "front"
    assert captured["context"] == {"*": {"lisl": math.log(2048), "losl": math.log(128)}}
    # The sweep's row label is the point's name; the Result's own name is not
    # necessarily unique across a sweep.
    assert captured["documents"][0]["name"] == "agg-tp8-c1"
    assert captured["documents"][0]["metrics"] == _result()["metrics"]
    assert report["available"] is True
    assert report["points"][0]["name"] == "agg-tp8-c1"


#: The diagnostic `blis front` prints for a model or chip its artifact does not
#: hold, as read from the pinned binary.
_NOT_COVERED_STDERR = (
    "BLIS exited with status 1: Error: front: /tmp/results/result-0.json: "
    'the case figures m_tot, m_act cannot be filled for point "agg-tp8-c1" '
    '(model "meta-llama/Llama-3.1-70B" is not in the artifact\'s case context); '
    "the stage was fitted with them, so give them with --context "
    '({"<name or *>": {"m_tot": ..., "c_hbm": ...}}: logs of billions of parameters '
    "for the model, GB, TB/s and PFLOP/s for the chip, logs of tokens for the lengths)"
)


def _raising(exc: Exception):
    def fail(*_args: Any, **_kwargs: Any) -> str:
        raise exc

    return fail


@pytest.mark.parametrize(
    "diagnostic",
    [
        _NOT_COVERED_STDERR,
        _NOT_COVERED_STDERR.replace('model "meta-llama/Llama-3.1-70B"', 'chip "a100-sxm"'),
        _NOT_COVERED_STDERR.replace(
            'model "meta-llama/Llama-3.1-70B" is',
            'model "m" is not in the artifact\'s case context; chip "c" is',
        ),
    ],
)
def test_a_case_the_artifact_does_not_cover_is_classified_with_a_plain_reason(
    monkeypatch: pytest.MonkeyPatch,
    diagnostic: str,
) -> None:
    monkeypatch.setattr(front_module, "run_blis_command", _raising(BlisExecutionError(diagnostic)))

    report = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert report["available"] is False
    assert report["reason_code"] == "case_not_covered"
    assert report["points"] == []
    assert report["reason"] == "The predicted frontier does not cover this model on this GPU."
    # Nothing of the command's own diagnostic is repeated to the caller.
    for leaked in ("--context", "/tmp/results", "cannot be filled", "m_tot", "case context", "Llama"):
        assert leaked not in report["reason"]


def test_a_case_the_artifact_does_not_cover_is_given_no_invented_figures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contexts: list[dict[str, Any]] = []

    def fail(command: list[str], **_kwargs: Any) -> str:
        contexts.append(json.loads(Path(command[3]).read_text()))
        raise BlisExecutionError(_NOT_COVERED_STDERR)

    monkeypatch.setattr(front_module, "run_blis_command", fail)

    build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=2048, osl=128)

    # Only the workload lengths the request states are supplied; the model and
    # chip figures stay the artifact's to give or decline.
    assert contexts == [{"*": {"lisl": math.log(2048), "losl": math.log(128)}}]


def test_the_commands_diagnostic_is_logged_not_returned(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(front_module, "run_blis_command", _raising(BlisExecutionError(_NOT_COVERED_STDERR)))

    with caplog.at_level("WARNING", logger=front_module.logger.name):
        build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert "is not in the artifact's case context" in caplog.text


def test_a_failure_that_is_not_a_coverage_gap_is_a_generic_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        front_module,
        "run_blis_command",
        _raising(BlisExecutionError("BLIS exited with status 2: Error: front: --epsilon 0.1 disagrees with the artifact")),
    )

    report = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert report["available"] is False
    assert report["reason_code"] == "failed"
    assert report["reason"] == "The predicted frontier could not be computed for this sweep."
    assert "--epsilon" not in report["reason"]


def test_a_front_that_runs_out_of_time_is_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        front_module,
        "run_blis_command",
        _raising(BlisTimeoutError("BLIS front timed out after 60s")),
    )

    report = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert report["reason_code"] == "timeout"
    assert "60s" not in report["reason"]


def test_a_report_that_is_not_json_is_a_generic_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(front_module, "run_blis_command", lambda *_a, **_k: "not json")

    report = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert report["reason_code"] == "failed"
    assert "BLIS" not in report["reason"]


def test_an_available_front_carries_no_reason_code() -> None:
    report = parse_front_report(_report())

    assert report is not None
    assert report["reason_code"] is None
    assert report["reason"] is None


def test_a_sweep_with_no_simulated_result_reports_why_it_has_no_prediction() -> None:
    report = build_front(RUNTIME, [], isl=128, osl=8)

    assert report["available"] is False
    assert report["reason_code"] == "no_candidates"
    assert report["reason"] == "BLIS did not simulate any candidate to predict a front from."


def test_a_malformed_or_newer_report_is_not_read_as_a_prediction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        front_module,
        "run_blis_command",
        lambda *_args, **_kwargs: json.dumps(_report(schema_version=3)),
    )

    report = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    assert report["available"] is False
    assert report["reason_code"] == "failed"


@pytest.mark.parametrize(
    "overrides",
    [
        {"epsilon": float("inf")},
        {"epsilon": float("nan")},
        {"epsilon": 10**400},
        {
            "points": [
                {
                    "name": "point",
                    "basis": "simulated",
                    "fronts": {
                        "XI": {
                            "answered": True,
                            "on_front": True,
                            "front_score": float("inf"),
                        },
                    },
                },
            ],
        },
    ],
)
def test_parse_front_report_refuses_non_finite_numbers(
    overrides: dict[str, Any],
) -> None:
    # json.loads turns an out-of-range literal into infinity; a report that
    # states one is not a prediction this adapter can carry.
    assert parse_front_report(_report(**overrides)) is None


def test_parse_front_report_refuses_non_finite_certification_coverage() -> None:
    report = parse_front_report(
        _report(
            certification={
                "available": True,
                "alpha": 0.1,
                "fronts": {
                    "XI": {
                        "bound": 0.9,
                        "training_pairs": 10,
                        "pairs": 2,
                        "certified": 1,
                        "coverage": float("nan"),
                        "dominance_pairs": 1,
                        "certified_dominance": 1,
                    },
                },
            }
        )
    )

    # The prediction stays usable; the coverage that states a non-finite value
    # is not presented as a certification.
    assert report is not None
    assert report["available"] is True
    assert report["certification"] is None


@pytest.mark.parametrize("basis", [[], {}, 3, None])
def test_parse_front_report_refuses_a_non_string_basis_without_raising(
    basis: Any,
) -> None:
    report = _report(points=[{"name": "point", "basis": basis, "fronts": {}}])

    assert parse_front_report(report) is None


def test_build_front_spends_no_time_when_the_budget_is_gone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def must_not_run(*_args: Any, **_kwargs: Any) -> str:
        raise AssertionError("front must not run when no budget remains")

    monkeypatch.setattr(front_module, "run_blis_command", must_not_run)

    report = build_front(
        RUNTIME,
        [("agg-tp8-c1", _result())],
        isl=128,
        osl=8,
        timeout_seconds=0,
    )

    assert report["available"] is False
    assert report["reason_code"] == "out_of_budget"
    assert "No time remained in the Pareto budget" in report["reason"]


def test_build_front_spends_no_time_preparing_when_the_budget_runs_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The deadline is set, then serializing the Results consumes what was left.
    timeline = iter([100.0, 101.0])
    monkeypatch.setattr(
        front_module,
        "time",
        SimpleNamespace(monotonic=lambda: next(timeline)),
    )

    def must_not_run(*_args: Any, **_kwargs: Any) -> str:
        raise AssertionError("front must not run once preparation used the budget")

    monkeypatch.setattr(front_module, "run_blis_command", must_not_run)

    report = build_front(
        RUNTIME,
        [("agg-tp8-c1", _result())],
        isl=128,
        osl=8,
        timeout_seconds=0.05,
    )

    assert report["available"] is False
    assert report["reason_code"] == "out_of_budget"
    assert "No time remained in the Pareto budget" in report["reason"]


def test_parse_front_report_reads_the_training_support_caveats() -> None:
    report = parse_front_report(
        _report(
            extrapolated=True,
            dimensions=[
                {"name": "instances", "class": "c", "note": "not varied in training", "values": {"a": "1"}},
                {"name": "router", "class": "b"},
            ],
            front_basis="simulator",
        )
    )

    assert report is not None
    assert report["extrapolated"] is True
    assert report["dimensions"] == [
        {"name": "instances", "class": "c", "note": "not varied in training"},
        {"name": "router", "class": "b", "note": None},
    ]
    assert report["front_basis"] == "simulator"


def test_parse_front_report_reports_no_caveat_when_the_case_is_trained() -> None:
    report = parse_front_report(_report())

    assert report is not None
    assert report["extrapolated"] is False
    assert report["dimensions"] == []
    assert report["front_basis"] is None


def test_parse_front_report_keeps_the_stated_basis_and_certification() -> None:
    report = parse_front_report(_report())

    assert report is not None
    assert report["available"] is True
    assert report["epsilon"] == 0.05
    assert report["points"][0]["basis"] == "simulated"
    assert report["points"][0]["fronts"]["XI"] == {
        "answered": True,
        "estimated": False,
        "on_front": True,
        "front_score": 0.8,
    }
    coverage = report["certification"]["fronts"]["XI"]
    assert coverage["pairs"] == 2
    assert coverage["certified"] == 1
    assert coverage["coverage"] == 0.5
    assert report["artifact"]["writer_commit"] == "519a9d96"


@pytest.mark.parametrize(
    "overrides",
    [
        {"kind": "SomethingElse"},
        {"schema_version": 1},
        {"epsilon": "0.05"},
        {"points": [{"name": "", "basis": "simulated", "fronts": {}}]},
        {"points": [{"name": "point", "basis": "guessed", "fronts": {}}]},
        {"points": [{"name": "point", "basis": "simulated", "fronts": {"XI": {"answered": True}}}]},
        {"dimensions": [{"name": "instances", "class": "d"}]},
        {"dimensions": [{"name": "", "class": "c"}]},
        {"extrapolated": "yes"},
    ],
)
def test_parse_front_report_refuses_a_report_outside_its_contract(
    overrides: dict[str, Any],
) -> None:
    assert parse_front_report(_report(**overrides)) is None


def test_the_response_model_carries_the_reason_code_and_matches_the_documented_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import yaml
    from tools.api_service.app import DecisionFrontReport

    monkeypatch.setattr(front_module, "run_blis_command", _raising(BlisExecutionError(_NOT_COVERED_STDERR)))
    unavailable = build_front(RUNTIME, [("agg-tp8-c1", _result())], isl=128, osl=8)

    payload = DecisionFrontReport.model_validate(unavailable).model_dump(mode="json", by_alias=True)
    assert payload["available"] is False
    assert payload["reason_code"] == "case_not_covered"
    assert payload["reason"] == "The predicted frontier does not cover this model on this GPU."

    # An older report without the field, or a covered one, still validates.
    assert DecisionFrontReport.model_validate({"available": False, "reason": "x"}).reason_code is None

    spec = yaml.safe_load(
        (Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8")
    )
    documented = spec["components"]["schemas"]["DecisionFrontReport"]["properties"]["reason_code"]["enum"]
    assert {code for code in documented if code is not None} == front_module.REASON_CODES
    assert set(DecisionFrontReport.model_json_schema()["properties"]["reason_code"]["anyOf"][0]["enum"]) == (
        front_module.REASON_CODES
    )
