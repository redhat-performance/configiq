"""Planning rules of a BLIS Pareto sweep."""

from __future__ import annotations

import pytest

from tools.api_service.blis.sweep import (
    anchor_indices,
    is_idle,
    screen_topologies,
)


class TestIdleWorkers:
    @pytest.mark.parametrize(
        ("workers", "concurrency", "idle"),
        [
            ((1,), 1, False),
            ((2,), 1, True),
            ((1, 1), 1, False),
            ((1, 2), 1, True),
            ((4, 2), 4, False),
            ((4, 2), 2, True),
            ((8, 8), 64, False),
            # Loads that are not powers of two: halving the pool must still hold
            # every request, so four workers are kept for three requests.
            ((4,), 3, False),
            ((4,), 2, True),
            ((8,), 5, False),
            ((8,), 4, True),
            ((2,), 3, False),
        ],
    )
    def test_a_pool_that_could_lose_half_its_workers_and_hold_every_request_is_idle(
        self, workers, concurrency, idle
    ):
        assert is_idle(workers, concurrency) is idle

    @pytest.mark.parametrize("concurrency", [1, 2, 4, 8, 16, 32, 64])
    @pytest.mark.parametrize("count", [1, 2, 4, 8])
    def test_it_is_more_workers_than_requests_for_the_default_ladder(self, count, concurrency):
        assert is_idle((count,), concurrency) is (count > concurrency)


class TestAnchors:
    def test_the_default_ladder_is_screened_at_its_third_and_sixth_levels(self):
        assert anchor_indices(7) == (2, 5)

    @pytest.mark.parametrize("count", [0, 1, 2, 3])
    def test_a_short_ladder_has_nothing_to_refine(self, count):
        assert anchor_indices(count) == tuple(range(count))

    @pytest.mark.parametrize("count", range(4, 13))
    def test_anchors_are_distinct_levels_inside_the_ladder(self, count):
        anchors = anchor_indices(count)
        assert len(anchors) == 2
        assert all(0 <= index < count for index in anchors)
        assert anchors == tuple(sorted(anchors))


class TestScreening:
    def test_a_topology_beaten_in_both_objectives_by_more_than_the_tolerance_is_screened_out(self):
        points = {
            0: [(100.0, 100.0)],
            1: [(50.0, 50.0)],
        }

        assert screen_topologies(points, tolerance=0.1) == [0]

    def test_a_topology_within_the_tolerance_of_the_frontier_is_kept(self):
        points = {
            0: [(100.0, 100.0)],
            1: [(95.0, 95.0)],
        }

        assert screen_topologies(points, tolerance=0.1) == [0, 1]

    def test_a_topology_that_wins_one_objective_is_kept(self):
        points = {
            0: [(200.0, 10.0)],
            1: [(10.0, 200.0)],
        }

        assert sorted(screen_topologies(points, tolerance=0.0)) == [0, 1]

    def test_one_good_anchor_keeps_the_topology(self):
        points = {
            0: [(100.0, 100.0), (10.0, 10.0)],
            1: [(50.0, 50.0), (20.0, 300.0)],
        }

        assert sorted(screen_topologies(points, tolerance=0.1)) == [0, 1]

    def test_a_topology_with_no_feasible_anchor_cannot_be_judged_and_is_kept(self):
        points = {
            0: [(100.0, 100.0)],
            1: [],
        }

        assert 1 in screen_topologies(points, tolerance=0.1)

    def test_the_order_is_closest_to_the_frontier_first_then_by_index(self):
        points = {
            0: [(100.0, 100.0)],
            1: [(95.0, 95.0)],
            2: [(97.0, 97.0)],
            3: [(100.0, 100.0)],
        }

        # 0 and 3 tie and are on the frontier; 2 then 1 are progressively behind.
        assert screen_topologies(points, tolerance=0.1) == [0, 3, 2, 1]

    def test_the_same_points_give_the_same_order_whatever_the_insertion_order(self):
        forward = {0: [(100.0, 90.0)], 1: [(90.0, 100.0)], 2: [(60.0, 60.0)]}
        backward = dict(reversed(list(forward.items())))

        assert screen_topologies(forward, tolerance=0.1) == screen_topologies(backward, tolerance=0.1)

    def test_nothing_is_screened_out_of_a_single_topology(self):
        assert screen_topologies({0: [(1.0, 1.0)]}, tolerance=0.0) == [0]
