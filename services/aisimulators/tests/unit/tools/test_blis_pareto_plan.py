"""The planned BLIS Pareto sweep, driven through ``recommend`` with a fake ``blis run``."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
import yaml

from tests.unit.tools.test_blis import _capacity_input, _result, catalog  # noqa: F401
from tools.api_service import host_limits
from tools.api_service.blis import service as blis_service
from tools.api_service.blis.runner import BlisExecutionError, BlisTimeoutError
from tools.api_service.blis.runtime import BlisRuntime

GRID = json.loads((Path(__file__).parent / "data" / "blis_pareto_grid.json").read_text())
LEVELS = [1, 2, 4, 8, 16, 32, 64]


def _topology(run_request) -> tuple[str, int]:
    """Which grid point a run request is: a topology id and its concurrency."""
    scenario = Path(run_request.scenario_directory) / run_request.scenario
    documents = list(yaml.safe_load_all(scenario.read_text()))
    pools = {pool["role"]: pool for pool in documents[1]["pools"]}
    if "colocated" in pools:
        return f"agg-tp{pools['colocated']['parallel']['tp']}", run_request.concurrency
    prefill = f"p{pools['prefill']['parallel']['tp']}x{run_request.prefill_instances}"
    decode = f"d{pools['decode']['parallel']['tp']}x{run_request.decode_instances}"
    return f"pd-{prefill}-{decode}", run_request.concurrency


@pytest.fixture
def node(monkeypatch, catalog):  # noqa: F811
    """An eight-GPU node with a P/D-capable engine, and a deterministic load ladder."""
    monkeypatch.setattr(blis_service, "load_catalog", lambda *_a, **_k: catalog)
    monkeypatch.setattr(blis_service, "resolve_runtime", lambda: BlisRuntime("/opt/blis"))
    monkeypatch.setattr(
        blis_service, "load_system_spec", lambda _system: {"node": {"num_gpus_per_node": 8}}
    )
    monkeypatch.setattr(blis_service, "_pareto_concurrency_levels", lambda: list(LEVELS))
    # The sweep reads the container's own CPU and memory limits; a test host with
    # a quota must not change how many runs go at once.
    monkeypatch.setattr(host_limits, "cpu_quota_cores", lambda *_a: None)
    monkeypatch.setattr(host_limits, "memory_limit_bytes", lambda *_a: None)
    for name in (
        "BLIS_PARETO_PARALLELISM",
        "BLIS_PARETO_MAX_RUNS",
        "BLIS_PARETO_BUDGET_SECONDS",
        "BLIS_PARETO_SCREENING",
        "BLIS_PARETO_SCREEN_TOLERANCE",
        "BLIS_RUN_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)


def _sweep(**overrides):
    values = {
        "capacity": False,
        "concurrency": None,
        "max_candidate_gpus": 16,
        "pareto": True,
        "ttft": 2000.0,
        "tpot": 50.0,
        "strict_sla": True,
        "fabric": "ib-400g",
        "isl": 2048,
        "osl": 256,
    }
    values.update(overrides)
    return blis_service.recommend(_capacity_input(**values))


def _replay_recorded_grid(monkeypatch, calls: list[tuple[str, int]] | None = None):
    """Answer each run from the recorded BLIS grid."""

    def run(_runtime, run_request, *, timeout_seconds):
        topology, concurrency = _topology(run_request)
        if calls is not None:
            calls.append((topology, concurrency))
        tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
        return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

    monkeypatch.setattr(blis_service, "run_blis", run)


def _workers(topology: str) -> tuple[int, ...]:
    if topology.startswith("agg"):
        return (1,)
    prefill, decode = topology.removeprefix("pd-p").split("-d")
    return int(prefill.split("x")[1]), int(decode.split("x")[1])


#: The request each sizing goal sends to a Pareto sweep. A latency goal bounds
#: TTFT and TPOT or the end-to-end latency; demand sends no latency bound; a
#: capacity goal does not offer a sweep at all.
GOAL_REQUESTS = {
    "latency, TTFT and TPOT": {"strict_sla": True, "ttft": 2000.0, "tpot": 50.0},
    "latency, tight TTFT and TPOT": {"strict_sla": True, "ttft": 400.0, "tpot": 15.0},
    "latency, end to end": {"strict_sla": True, "ttft": None, "tpot": None, "request_latency": 12000.0},
    "latency, tight end to end": {"strict_sla": True, "ttft": None, "tpot": None, "request_latency": 3000.0},
    "throughput demand, no SLA": {"strict_sla": False, "ttft": None, "tpot": None},
}


class TestAgainstTheRecordedGrid:
    @pytest.mark.parametrize("goal", list(GOAL_REQUESTS))
    def test_the_plan_recovers_the_whole_frontier_with_fewer_runs(self, node, monkeypatch, goal):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)
        monkeypatch.setenv("BLIS_PARETO_SCREENING", "off")
        monkeypatch.setenv("BLIS_PARETO_MAX_RUNS", "1000")
        exhaustive = _sweep(**GOAL_REQUESTS[goal])
        exhaustive_calls = len(calls)
        calls.clear()
        monkeypatch.delenv("BLIS_PARETO_SCREENING")

        planned = _sweep(**GOAL_REQUESTS[goal])

        # Same frontier as running every point that can be busy, in fewer runs.
        assert exhaustive.views["pareto_front"]
        assert planned.views["pareto_front"] == exhaustive.views["pareto_front"]
        assert len(calls) < exhaustive_calls
        assert planned.search_summary["evaluated_configurations"] == len(calls)
        assert planned.search_summary["candidate_configurations"] == 104 * 7

    def test_a_sweep_with_no_sla_runs_about_half_of_the_exhaustive_plan(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)

        _sweep(**GOAL_REQUESTS["throughput demand, no SLA"])

        assert len(calls) < 574 * 0.6

    def test_the_frontier_spans_the_load_range_and_includes_pd(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)

        result = _sweep()

        front = [row for row in result.candidates if row["candidate_id"] in set(result.views["pareto_front"])]
        loads = {int(row["metrics"]["concurrency"]) for row in front}
        assert max(loads) >= 32
        assert min(loads) <= 2
        assert {row["mode"] for row in front} == {"agg", "disagg"}

    def test_no_run_has_more_workers_in_a_pool_than_requests_in_flight(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)

        result = _sweep()

        assert calls
        assert all(max(_workers(topology)) <= concurrency for topology, concurrency in calls)
        summary = result.search_summary
        assert summary["skipped_idle_workers"] == 154
        accounted = (
            summary["evaluated_configurations"]
            + summary["skipped_idle_workers"]
            + summary["skipped_sla_ladder"]
            + summary["skipped_screened"]
            + summary["skipped_unrun"]
        )
        assert accounted == summary["candidate_configurations"]

    def test_the_same_request_returns_the_same_ledger_at_any_parallelism(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "1")
        serial = _sweep()
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "8")
        parallel = _sweep()

        assert [row["candidate_id"] for row in serial.candidates] == [
            row["candidate_id"] for row in parallel.candidates
        ]
        assert serial.candidates == parallel.candidates
        assert serial.views == parallel.views

    def test_the_ledger_keeps_the_grids_order_whatever_order_the_runs_finish_in(self, node, monkeypatch):
        def slow_unevenly(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            time.sleep(0.002 * (hash(topology) % 5))
            tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
            return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

        monkeypatch.setattr(blis_service, "run_blis", slow_unevenly)
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "8")

        result = _sweep()

        loads = [int(row["metrics"]["concurrency"]) for row in result.candidates]
        assert loads == sorted(loads)

    def test_a_deployment_can_ask_for_the_exhaustive_plan(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)
        monkeypatch.setenv("BLIS_PARETO_SCREENING", "off")
        monkeypatch.setenv("BLIS_PARETO_MAX_RUNS", "1000")

        result = _sweep()

        summary = result.search_summary
        # Only the exact rules skip anything: idle workers, and runs above a missed SLA.
        assert summary["skipped_screened"] == 0
        assert summary["skipped_unrun"] == 0
        assert len(calls) == 574 - summary["skipped_sla_ladder"]


class TestStrictSlaLadder:
    def test_a_topology_is_not_run_above_a_load_that_clearly_missed_the_sla(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            # TPOT grows with load and passes the 50 ms SLA only up to concurrency 4.
            return _result(
                completed=concurrency,
                tok_s=100.0 * concurrency,
                ttft=100.0,
                itl=10.0 * concurrency,
                e2e=500.0,
            )

        monkeypatch.setattr(blis_service, "run_blis", run)

        result = _sweep(max_candidate_gpus=2, fabric=None)

        by_topology: dict[str, list[int]] = {}
        for topology, concurrency in calls:
            by_topology.setdefault(topology, []).append(concurrency)
        for loads in by_topology.values():
            # 8 misses by 60%, so the ladder stops there: 16 and 64 never run, and
            # 32 ran only because it is an anchor.
            assert 16 not in loads
            assert 64 not in loads
            assert 32 in loads
        assert result.search_summary["skipped_sla_ladder"] == 4
        missed = [row for row in result.candidates if row["reason_category"] == "latency_sla"]
        assert missed
        assert all(int(row["metrics"]["concurrency"]) >= 8 for row in missed)

    def test_a_point_just_over_the_bound_does_not_end_the_ladder(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            # 52 ms against a 50 ms bound at concurrency 8 is 4% over, inside the
            # margin; 16 is 12% over.
            itl = {1: 10.0, 2: 20.0, 4: 40.0, 8: 52.0, 16: 56.0}.get(concurrency, 90.0)
            return _result(completed=concurrency, tok_s=100.0 * concurrency, ttft=100.0, itl=itl)

        monkeypatch.setattr(blis_service, "run_blis", run)

        _sweep(max_candidate_gpus=1, fabric=None)

        loads = sorted(concurrency for _, concurrency in calls)
        assert 8 in loads
        assert 16 in loads
        assert 64 not in loads

    def test_an_end_to_end_bound_ends_the_ladder_too(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            return _result(completed=concurrency, tok_s=100.0 * concurrency, e2e=400.0 * concurrency)

        monkeypatch.setattr(blis_service, "run_blis", run)

        result = _sweep(max_candidate_gpus=1, fabric=None, ttft=None, tpot=None, request_latency=2000.0)

        loads = sorted(concurrency for _, concurrency in calls)
        # Concurrency 8 is 60% over 2000 ms, so 16 and 64 do not run.
        assert 16 not in loads and 64 not in loads
        assert result.search_summary["skipped_sla_ladder"] == 2

    def test_without_a_strict_sla_every_load_runs(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            return _result(completed=concurrency, tok_s=100.0 * concurrency, ttft=100.0, itl=10.0 * concurrency)

        monkeypatch.setattr(blis_service, "run_blis", run)
        monkeypatch.setenv("BLIS_PARETO_SCREENING", "off")

        result = _sweep(max_candidate_gpus=1, fabric=None, strict_sla=False, ttft=None, tpot=None)

        assert sorted(concurrency for _, concurrency in calls) == LEVELS
        assert result.search_summary["skipped_sla_ladder"] == 0


class TestScreening:
    def test_a_dominated_topology_runs_only_its_anchor_loads(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            # TP2 has half the throughput of TP1 at every load: worse per user and per GPU.
            rate = 100.0 if topology == "agg-tp1" else 50.0
            return _result(completed=concurrency, tok_s=rate * concurrency, ttft=100.0, itl=10.0)

        monkeypatch.setattr(blis_service, "run_blis", run)

        result = _sweep(max_candidate_gpus=2, fabric=None)

        loads = {topology: sorted(c for t, c in calls if t == topology) for topology in ("agg-tp1", "agg-tp2")}
        assert loads["agg-tp1"] == LEVELS
        assert loads["agg-tp2"] == [4, 32]
        assert result.search_summary["skipped_screened"] == 5
        assert result.search_summary["anchor_concurrency"] == [4, 32]
        assert result.search_summary["strategy"] == "anchored_screening"

    def test_a_topology_within_the_tolerance_still_runs_every_load(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []

        def run(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            calls.append((topology, concurrency))
            rate = 100.0 if topology == "agg-tp1" else 96.0
            return _result(completed=concurrency, tok_s=rate * concurrency, ttft=100.0, itl=10.0)

        monkeypatch.setattr(blis_service, "run_blis", run)

        _sweep(max_candidate_gpus=2, fabric=None)

        assert sorted(c for t, c in calls if t == "agg-tp2") == LEVELS


class TestBounds:
    def test_the_run_cap_bounds_the_plan(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)
        monkeypatch.setenv("BLIS_PARETO_MAX_RUNS", "50")

        result = _sweep()

        assert len(calls) == 50
        assert result.search_summary["evaluated_configurations"] == 50
        # A cap is a planned bound, not the time budget.
        assert result.search_summary["budget_exhausted"] is False
        assert result.search_summary["skipped_unrun"] > 0

    def test_a_run_cap_that_cuts_refinement_is_unrun_not_screened_when_screening_is_off(self, node, monkeypatch):
        calls: list[tuple[str, int]] = []
        _replay_recorded_grid(monkeypatch, calls)
        monkeypatch.setenv("BLIS_PARETO_SCREENING", "off")
        # The anchors (189 points) fit; the refinement of the other loads does not.
        monkeypatch.setenv("BLIS_PARETO_MAX_RUNS", "300")

        result = _sweep(**GOAL_REQUESTS["throughput demand, no SLA"])

        summary = result.search_summary
        assert len(calls) < 574
        assert summary["skipped_screened"] == 0
        assert summary["skipped_unrun"] == 574 - len(calls)
        assert summary["budget_exhausted"] is False
        accounted = (
            summary["evaluated_configurations"]
            + summary["skipped_idle_workers"]
            + summary["skipped_sla_ladder"]
            + summary["skipped_screened"]
            + summary["skipped_unrun"]
        )
        assert accounted == summary["candidate_configurations"]

    def test_a_run_cut_short_by_the_search_budget_says_the_budget_stopped_the_sweep(self, node, monkeypatch):
        def cut(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            if (topology, concurrency) == ("agg-tp1", 4):
                raise BlisTimeoutError("cut off by the remaining search time")
            tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
            return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

        monkeypatch.setattr(blis_service, "run_blis", cut)
        monkeypatch.setenv("BLIS_PARETO_BUDGET_SECONDS", "20")
        # The run's own limit is longer than the search budget, so it is the
        # budget that supplies the shorter timeout.
        monkeypatch.setenv("BLIS_RUN_TIMEOUT_SECONDS", "60")

        result = _sweep()

        assert result.search_summary["budget_exhausted"] is True
        row = next(row for row in result.candidates if row["candidate_id"] == "agg-tp1-r1-c4")
        assert row["status"] == "timed_out"

    def test_a_run_that_reaches_its_own_limit_is_not_a_budget_stop(self, node, monkeypatch):
        def slow_one(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            if (topology, concurrency) == ("agg-tp1", 4):
                raise BlisTimeoutError("the run's own limit")
            tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
            return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

        monkeypatch.setattr(blis_service, "run_blis", slow_one)
        # The run limit is below the time left, so the run was cut by its own limit.
        monkeypatch.setenv("BLIS_RUN_TIMEOUT_SECONDS", "5")

        result = _sweep()

        assert result.search_summary["budget_exhausted"] is False
        row = next(row for row in result.candidates if row["candidate_id"] == "agg-tp1-r1-c4")
        assert row["status"] == "timed_out"

    def test_the_time_budget_stops_new_runs_and_says_so(self, node, monkeypatch):
        def slow(_runtime, run_request, *, timeout_seconds):
            time.sleep(0.4)
            topology, concurrency = _topology(run_request)
            tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
            return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

        monkeypatch.setattr(blis_service, "run_blis", slow)
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "2")
        monkeypatch.setenv("BLIS_PARETO_BUDGET_SECONDS", "2")

        started = time.monotonic()
        result = _sweep(search_budget_seconds=60)
        elapsed = time.monotonic() - started

        assert result.search_summary["budget_exhausted"] is True
        assert result.search_summary["time_budget_seconds"] == 2
        assert result.search_summary["skipped_unrun"] > 0
        assert result.candidates
        assert elapsed < 4.0

    def test_a_request_can_ask_for_less_than_the_deployments_budget(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)

        result = _sweep(search_budget_seconds=5)

        assert result.search_summary["time_budget_seconds"] == 5

    def test_the_decision_stage_is_given_the_budget_that_is_left(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)
        seen: dict = {}

        def front(_runtime, results, *, isl, osl, timeout_seconds):
            seen["names"] = [name for name, _ in results]
            seen["timeout"] = timeout_seconds
            return {"available": False, "reason": "not covered"}

        monkeypatch.setattr(blis_service, "build_front", front)

        result = _sweep()

        assert seen["timeout"] > 0
        assert seen["names"] == [row["candidate_id"] for row in result.candidates]

    def test_parallelism_follows_the_deployment_setting(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "3")

        result = _sweep()

        assert result.search_summary["parallelism"] == 3


class TestReplayArtifacts:
    def test_each_run_is_recorded_in_the_grids_order(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)
        recorded: list[str] = []
        monkeypatch.setattr(blis_service, "active_recorder", lambda: object())
        monkeypatch.setattr(
            blis_service, "capture_blis_run", lambda **artifact: recorded.append(artifact["label"])
        )
        monkeypatch.setenv("BLIS_PARETO_PARALLELISM", "8")

        result = _sweep()

        assert recorded == [row["candidate_id"] for row in result.candidates]
        assert all(label for label in recorded)

    def test_a_failed_or_timed_out_run_is_still_recorded(self, node, monkeypatch):
        def fail(_runtime, run_request, *, timeout_seconds):
            topology, concurrency = _topology(run_request)
            if (topology, concurrency) == ("agg-tp1", 4):
                raise BlisExecutionError("the run failed")
            if (topology, concurrency) == ("agg-tp2", 4):
                raise BlisTimeoutError("the run timed out")
            tokens, ttft, itl, e2e = GRID["rows"][topology][str(concurrency)]
            return _result(completed=concurrency, tok_s=tokens, ttft=ttft, itl=itl, e2e=e2e)

        monkeypatch.setattr(blis_service, "run_blis", fail)
        recorded: list[str] = []
        monkeypatch.setattr(blis_service, "active_recorder", lambda: object())
        monkeypatch.setattr(
            blis_service, "capture_blis_run", lambda **artifact: recorded.append(artifact["label"])
        )

        result = _sweep()

        by_id = {row["candidate_id"]: row["status"] for row in result.candidates}
        assert by_id["agg-tp1-r1-c4"] == "failed"
        assert by_id["agg-tp2-r1-c4"] == "timed_out"
        # A debug request keeps the command of the runs that need diagnosing.
        assert "agg-tp1-r1-c4" in recorded
        assert "agg-tp2-r1-c4" in recorded
        assert recorded == [row["candidate_id"] for row in result.candidates]

    def test_nothing_is_collected_when_nothing_is_recording(self, node, monkeypatch):
        _replay_recorded_grid(monkeypatch)
        monkeypatch.setattr(
            blis_service,
            "capture_blis_run",
            lambda **_artifact: pytest.fail("a run was recorded with no recorder"),
        )

        assert _sweep().candidates
