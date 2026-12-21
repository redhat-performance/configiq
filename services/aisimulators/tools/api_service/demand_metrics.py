"""Metrics over the measured replay window for demand recommendations."""

import math
from dataclasses import dataclass
from typing import Literal

ConcurrencyBasis = Literal["engine_in_flight", "estimated_in_flight"]


@dataclass(frozen=True)
class DemandReplayMetrics:
    window_seconds: float | None
    completion_rps: float | None
    concurrency: float | None
    concurrency_basis: ConcurrencyBasis | None


def demand_replay_metrics(
    *,
    duration_s: float | None,
    completed: float | None,
    mean_latency_ms: float | None,
    engine_in_flight: float | None = None,
) -> DemandReplayMetrics:
    """Keep throughput and derived concurrency on the full replay window."""
    window = None
    if duration_s is not None and math.isfinite(duration_s) and duration_s > 0:
        window = duration_s
    if completed is None or not math.isfinite(completed) or completed <= 0:
        return DemandReplayMetrics(window, None, None, None)
    rate = completed / window if window is not None else None
    if engine_in_flight is not None and math.isfinite(engine_in_flight) and engine_in_flight >= 0:
        return DemandReplayMetrics(window, rate, engine_in_flight, "engine_in_flight")
    if (
        rate is not None
        and mean_latency_ms is not None
        and math.isfinite(mean_latency_ms)
        and mean_latency_ms >= 0
    ):
        average = min(completed, rate * (mean_latency_ms / 1000.0))
        return DemandReplayMetrics(window, rate, average, "estimated_in_flight")
    return DemandReplayMetrics(window, rate, None, None)
