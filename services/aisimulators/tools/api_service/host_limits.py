# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""How much parallel simulator work this container may do.

A sweep runs many short simulator processes at once. How many is a property of
the deployment, not of the moment: it is the configured default, lowered to the
container's CPU quota and to what its memory limit can hold. Nothing here reads
the machine's current load or its core count, so the same request plans and
runs the same way whenever it arrives.

The limits are read from the container's own cgroup, which is what a
Kubernetes ``resources.limits`` entry or a ``--cpus`` / ``--memory`` flag sets.
A container with no limit reports none, and the configured default applies.
"""

from __future__ import annotations

import math
import os
import threading
from pathlib import Path

CGROUP_ROOT = Path("/sys/fs/cgroup")

#: A cgroup v1 memory limit this large means "no limit".
_UNLIMITED_BYTES = 1 << 60

#: The share of the memory limit simulator processes may fill. The service
#: itself, the SDK, and the page cache need the rest.
MEMORY_SHARE = 0.5


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None


def cpu_quota_cores(root: Path = CGROUP_ROOT) -> float | None:
    """The container's CPU quota in cores, or None when it has none."""
    # cgroup v2: "<quota> <period>", or "max <period>" when unlimited.
    v2 = _read(root / "cpu.max")
    if v2 is not None:
        parts = v2.split()
        if len(parts) == 2 and parts[0] != "max":
            try:
                quota, period = int(parts[0]), int(parts[1])
            except ValueError:
                return None
            return quota / period if quota > 0 and period > 0 else None
        return None
    # cgroup v1: a quota of -1 means unlimited.
    quota_text = _read(root / "cpu" / "cpu.cfs_quota_us")
    period_text = _read(root / "cpu" / "cpu.cfs_period_us")
    if quota_text is None or period_text is None:
        return None
    try:
        quota, period = int(quota_text), int(period_text)
    except ValueError:
        return None
    return quota / period if quota > 0 and period > 0 else None


def memory_limit_bytes(root: Path = CGROUP_ROOT) -> int | None:
    """The container's memory limit in bytes, or None when it has none."""
    v2 = _read(root / "memory.max")
    if v2 is not None:
        if v2 == "max":
            return None
        try:
            value = int(v2)
        except ValueError:
            return None
        return value if 0 < value < _UNLIMITED_BYTES else None
    v1 = _read(root / "memory" / "memory.limit_in_bytes")
    if v1 is None:
        return None
    try:
        value = int(v1)
    except ValueError:
        return None
    return value if 0 < value < _UNLIMITED_BYTES else None


def bounded_parallelism(
    configured: int,
    *,
    bytes_per_run: int | None = None,
    root: Path = CGROUP_ROOT,
) -> int:
    """How many simulator processes may run at once.

    The configured value, lowered to the CPU quota (rounded up, so a half-core
    quota still runs one) and, when ``bytes_per_run`` is given, to the number of
    runs :data:`MEMORY_SHARE` of the memory limit holds. Never below one.
    """
    limit = max(1, configured)
    quota = cpu_quota_cores(root)
    if quota is not None:
        limit = min(limit, max(1, math.ceil(quota)))
    memory = memory_limit_bytes(root)
    if memory is not None and bytes_per_run:
        limit = min(limit, max(1, int(memory * MEMORY_SHARE) // bytes_per_run))
    return limit


def positive_int_env(name: str, default: int) -> int:
    """A positive integer from the environment, else ``default``."""
    raw = os.environ.get(name, "").strip()
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


_SLOT_LOCK = threading.Lock()
_SLOTS: threading.BoundedSemaphore | None = None
_SLOTS_SIZE = 0


def run_slots(size: int) -> threading.BoundedSemaphore:
    """The process-wide limiter every sweep's simulator runs take a slot from.

    One limiter per worker process, so two sweeps running at once share the
    same slots rather than each taking a full set.
    """
    global _SLOTS, _SLOTS_SIZE
    with _SLOT_LOCK:
        if _SLOTS is None or _SLOTS_SIZE != size:
            _SLOTS = threading.BoundedSemaphore(size)
            _SLOTS_SIZE = size
        return _SLOTS
