"""Static container limits that bound a sweep's parallelism."""

from __future__ import annotations

import threading
from pathlib import Path

import pytest

from tools.api_service import host_limits


def _cgroup(tmp_path: Path, **files: str) -> Path:
    for name, text in files.items():
        path = tmp_path / name.replace("__", "/")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return tmp_path


class TestCpuQuota:
    def test_v2_quota_is_cores(self, tmp_path):
        root = _cgroup(tmp_path, **{"cpu.max": "150000 100000\n"})

        assert host_limits.cpu_quota_cores(root) == 1.5

    def test_v2_without_a_limit_has_no_quota(self, tmp_path):
        root = _cgroup(tmp_path, **{"cpu.max": "max 100000\n"})

        assert host_limits.cpu_quota_cores(root) is None

    def test_v1_quota_is_cores(self, tmp_path):
        root = tmp_path
        (root / "cpu").mkdir()
        (root / "cpu" / "cpu.cfs_quota_us").write_text("400000")
        (root / "cpu" / "cpu.cfs_period_us").write_text("100000")

        assert host_limits.cpu_quota_cores(root) == 4.0

    def test_v1_unlimited_is_no_quota(self, tmp_path):
        root = tmp_path
        (root / "cpu").mkdir()
        (root / "cpu" / "cpu.cfs_quota_us").write_text("-1")
        (root / "cpu" / "cpu.cfs_period_us").write_text("100000")

        assert host_limits.cpu_quota_cores(root) is None

    def test_a_missing_or_garbled_file_is_no_quota(self, tmp_path):
        assert host_limits.cpu_quota_cores(tmp_path) is None
        root = _cgroup(tmp_path, **{"cpu.max": "lots 100000"})
        assert host_limits.cpu_quota_cores(root) is None


class TestMemoryLimit:
    def test_v2_limit_is_bytes(self, tmp_path):
        root = _cgroup(tmp_path, **{"memory.max": "8589934592\n"})

        assert host_limits.memory_limit_bytes(root) == 8 * 1024**3

    def test_v2_without_a_limit_has_none(self, tmp_path):
        root = _cgroup(tmp_path, **{"memory.max": "max\n"})

        assert host_limits.memory_limit_bytes(root) is None

    def test_v1_unlimited_sentinel_is_no_limit(self, tmp_path):
        (tmp_path / "memory").mkdir()
        (tmp_path / "memory" / "memory.limit_in_bytes").write_text(str(2**63 - 4096))

        assert host_limits.memory_limit_bytes(tmp_path) is None

    def test_v1_limit_is_bytes(self, tmp_path):
        (tmp_path / "memory").mkdir()
        (tmp_path / "memory" / "memory.limit_in_bytes").write_text(str(4 * 1024**3))

        assert host_limits.memory_limit_bytes(tmp_path) == 4 * 1024**3


class TestBoundedParallelism:
    def test_an_unlimited_container_gets_the_configured_value(self, tmp_path):
        assert host_limits.bounded_parallelism(8, root=tmp_path) == 8

    def test_a_cpu_quota_lowers_it_rounded_up(self, tmp_path):
        root = _cgroup(tmp_path, **{"cpu.max": "250000 100000"})

        assert host_limits.bounded_parallelism(8, root=root) == 3

    def test_a_fraction_of_a_core_still_runs_one(self, tmp_path):
        root = _cgroup(tmp_path, **{"cpu.max": "20000 100000"})

        assert host_limits.bounded_parallelism(8, root=root) == 1

    def test_a_quota_above_the_configured_value_does_not_raise_it(self, tmp_path):
        root = _cgroup(tmp_path, **{"cpu.max": "3200000 100000"})

        assert host_limits.bounded_parallelism(8, root=root) == 8

    def test_the_memory_limit_lowers_it_to_what_half_of_it_holds(self, tmp_path):
        root = _cgroup(tmp_path, **{"memory.max": str(2 * 1024**3)})

        # Half of 2 GiB holds four 256 MiB runs.
        assert host_limits.bounded_parallelism(8, bytes_per_run=256 * 1024**2, root=root) == 4

    def test_the_memory_limit_is_ignored_without_a_per_run_size(self, tmp_path):
        root = _cgroup(tmp_path, **{"memory.max": str(1024**2)})

        assert host_limits.bounded_parallelism(8, root=root) == 8

    def test_it_is_never_below_one(self, tmp_path):
        root = _cgroup(tmp_path, **{"memory.max": str(1024**2)})

        assert host_limits.bounded_parallelism(8, bytes_per_run=256 * 1024**2, root=root) == 1
        assert host_limits.bounded_parallelism(0, root=tmp_path) == 1


def test_it_reads_no_load_or_core_count(monkeypatch, tmp_path):
    import os

    monkeypatch.setattr(os, "getloadavg", lambda: (99.0, 99.0, 99.0), raising=False)
    monkeypatch.setattr(os, "cpu_count", lambda: 1)

    assert host_limits.bounded_parallelism(8, root=tmp_path) == 8


class TestEnvironment:
    def test_a_positive_integer_is_used(self, monkeypatch):
        monkeypatch.setenv("X_LIMIT", "12")

        assert host_limits.positive_int_env("X_LIMIT", 3) == 12

    @pytest.mark.parametrize("value", ["", "0", "-4", "many", "2.5"])
    def test_anything_else_is_the_default(self, monkeypatch, value):
        monkeypatch.setenv("X_LIMIT", value)

        assert host_limits.positive_int_env("X_LIMIT", 3) == 3


class TestRunSlots:
    def test_sweeps_in_one_process_share_the_same_slots(self):
        assert host_limits.run_slots(3) is host_limits.run_slots(3)

    def test_a_changed_size_makes_a_new_limiter(self):
        first = host_limits.run_slots(2)
        second = host_limits.run_slots(5)

        assert first is not second
        assert host_limits.run_slots(5) is second

    def test_the_limiter_admits_no_more_than_its_size_at_once(self):
        slots = host_limits.run_slots(2)
        inside = 0
        peak = 0
        guard = threading.Lock()
        release = threading.Event()

        def work():
            nonlocal inside, peak
            with slots:
                with guard:
                    inside += 1
                    peak = max(peak, inside)
                release.wait(0.05)
                with guard:
                    inside -= 1

        threads = [threading.Thread(target=work) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        assert peak == 2
