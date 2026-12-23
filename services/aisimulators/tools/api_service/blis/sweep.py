"""Planning for a BLIS Pareto sweep.

A sweep covers topologies (aggregated TP, or a prefill pool plus a decode pool)
at several closed-loop loads. The full grid is large and most of it cannot
reach the frontier, so the sweep is planned rather than enumerated blindly:

1. **Idle workers (exact).** A pool cannot be busier than the requests in
   flight, so a point whose pool could lose half its workers and still hold
   every request measures the same throughput as that smaller topology, on more
   GPUs. It is strictly dominated and is not run. Worker counts in the grid are
   powers of two, so halving is the next smaller shape; at a load that is not a
   power of two, a pool that would need the larger shape (four workers for three
   requests) is kept.
2. **Anchors, then refinement.** Every remaining topology runs at two anchor
   loads. A topology that another topology beats by more than the tolerance in
   both objectives, at every anchor, is screened out; the rest run the other
   loads. This step is a heuristic, and the sweep reports what it skipped.
3. **SLA ladder.** With a strict SLA, latency does not improve with load, so a
   topology that clearly misses the SLA at one load misses it at every higher
   one, and its higher loads are not run. TPOT and end-to-end latency never
   improve with load in BLIS's output. TTFT can dip by up to about 2%, so a
   miss only ends the ladder when it overshoots the bound by
   :data:`LADDER_STOP_MARGIN`; a point just over the bound still lets the next
   load run.

Everything here is a pure function of the grid and of measured results, so the
same request plans the same points whatever machine runs it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence

#: How far a topology must be beaten, in both objectives, to be screened out.
#: A topology within this margin of the anchor frontier still runs every load.
DEFAULT_SCREEN_TOLERANCE = 0.10

#: How far over its bound a latency must be before a topology's higher loads
#: are skipped. Measured TTFT dips with load by at most about 2%, so 5% means a
#: skipped point is never one that would have passed.
LADDER_STOP_MARGIN = 1.05

#: The share of the search budget kept back for the decision-stage prediction.
RESERVE_FRACTION = 0.10


def is_idle(workers: Sequence[int], concurrency: int) -> bool:
    """True when a pool could lose half its workers and still hold every request.

    Such a point is strictly dominated by the same topology with the halved pool.
    For the power-of-two loads of the default ladder this is the same as having
    more workers than requests; for other loads it keeps a pool the next smaller
    shape would not hold.
    """
    return any(count // 2 >= concurrency for count in workers)


def anchor_indices(level_count: int) -> tuple[int, ...]:
    """Which load levels every topology is screened at.

    One lower-middle and one upper-middle level (the third and sixth of the
    default seven), so a topology is judged at a load where it is not starved
    and one where it is saturated. A ladder of three or fewer levels has
    nothing left to refine, so every level is an anchor.
    """
    if level_count <= 3:
        return tuple(range(level_count))
    return tuple(sorted({(level_count - 1) // 3, (5 * (level_count - 1)) // 6}))


def _slack(point: tuple[float, float], others: Sequence[tuple[float, float]]) -> float:
    """How far the best other point beats ``point`` in both objectives.

    The factor ``f`` such that some other point has at least ``f`` times the
    throughput per user and ``f`` times the throughput per GPU. 1.0 or less
    means nothing beats it in both.
    """
    user, gpu = point
    best = 0.0
    for other_user, other_gpu in others:
        if user <= 0 or gpu <= 0:
            return float("inf")
        best = max(best, min(other_user / user, other_gpu / gpu))
    return best


def screen_topologies(
    anchor_points: Mapping[int, Sequence[tuple[float, float]]],
    *,
    tolerance: float = DEFAULT_SCREEN_TOLERANCE,
) -> list[int]:
    """The topologies that run every load, closest to the frontier first.

    ``anchor_points`` maps a topology index to its measured
    ``(throughput_per_user, throughput_per_gpu)`` at each feasible anchor. A
    topology with no feasible anchor point cannot be judged and is kept.
    A topology is screened out when every one of its anchor points is beaten by
    more than ``tolerance`` in both objectives by a point of another topology.

    The order is by how close the topology's best anchor point is to the
    frontier, then by index, so it is the same for every run.
    """
    pooled = [
        (index, point)
        for index, points in anchor_points.items()
        for point in points
    ]
    kept: list[tuple[float, int]] = []
    for index in sorted(anchor_points):
        points = anchor_points[index]
        if not points:
            kept.append((0.0, index))
            continue
        others = [point for owner, point in pooled if owner != index]
        slack = min(_slack(point, others) for point in points) if others else 0.0
        if slack < 1.0 + tolerance:
            kept.append((slack, index))
    kept.sort()
    return [index for _, index in kept]
