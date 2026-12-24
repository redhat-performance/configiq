"""Candidate ids for Pareto sweeps, shared by every simulator.

A sweep's rows are identified by what they measured, not by the order the
simulator recorded them in: the deployment shape and the load it ran at. The
same grammar names an aggregate row ``agg-tp2-r8-sstep-c268`` (tensor shards,
pipeline stages, attention data-parallel width, expert widths, replicas,
strategy, concurrent requests) and a prefill/decode row
``pd-p2x1-d4x1-c16`` (each pool's tensor shards and replica count, then the
load). Segments that a topology does not carry, or that hold their default
value, are omitted, so a row is named by what makes it distinct.

A dimension a simulator does not model is simply absent from its topology, so
the grammar never invents a value for it. The load segment is omitted when the
row never ran far enough to record one; such a row is a failure, not a point at
an unknown load. Two rows that still read the same get a short numeric suffix,
assigned in ledger order so the naming is deterministic.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


def _positive(value: Any, default: int = 1) -> int:
    """Coerce a topology width to a positive integer, defaulting to one."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    number = int(value)
    return number if number >= 1 else default


def _optional_segment(prefix: str, value: Any, *, default: int = 1) -> list[str]:
    """Name a width only when it was reported and is not the default."""
    if value is None:
        return []
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return []
    if int(value) == default:
        return []
    return [f"{prefix}{int(value)}"]


def candidate_id_segments(
    topology: Mapping[str, Any] | None,
    concurrency: int | None,
) -> list[str]:
    """The id segments of one candidate row, before the uniqueness suffix.

    ``topology`` uses the shared keys (``deployment_mode``, ``tp``, ``pp``,
    ``attention_dp``, ``moe_tp``, ``moe_ep``, ``replicas``, ``strategy``, and
    the ``prefill_*`` / ``decode_*`` equivalents). Unknown shapes fall back to
    the aggregate reading: every width defaults to one.
    """
    topology = topology or {}
    segments: list[str]
    if topology.get("deployment_mode") == "disagg":
        segments = ["pd"]
        for role, label in (("prefill", "p"), ("decode", "d")):
            tp = _positive(topology.get(f"{role}_tp"))
            replicas = _positive(
                topology.get(f"{role}_replicas", topology.get(f"{role}_workers"))
            )
            segments.append(f"{label}{tp}x{replicas}")
            for key, prefix in (
                (f"{role}_pp", "pp"),
                (f"{role}_attention_dp", "dp"),
                (f"{role}_moe_tp", "mtp"),
                (f"{role}_moe_ep", "mep"),
            ):
                segments.extend(_optional_segment(prefix, topology.get(key)))
    else:
        segments = ["agg", f"tp{_positive(topology.get('tp'))}"]
        for key, prefix in (
            ("pp", "pp"),
            ("attention_dp", "dp"),
            ("moe_tp", "mtp"),
            ("moe_ep", "mep"),
        ):
            segments.extend(_optional_segment(prefix, topology.get(key)))
        segments.append(f"r{_positive(topology.get('replicas'))}")
        strategy = topology.get("strategy")
        if isinstance(strategy, str) and strategy:
            segments.append(f"s{strategy}")
    if concurrency is not None and concurrency >= 1:
        segments.append(f"c{int(concurrency)}")
    return segments


def candidate_id(
    topology: Mapping[str, Any] | None,
    concurrency: int | None,
) -> str:
    """The id of a candidate row that is known to be unique in its sweep."""
    return "-".join(candidate_id_segments(topology, concurrency))


class CandidateIdAssigner:
    """Name each row of one sweep, keeping the ids unique and deterministic.

    Rows are named in the order the sweep reports them, so the same ledger
    always produces the same ids. A repeated shape keeps its name and the later
    copy gets a numeric suffix.
    """

    def __init__(self) -> None:
        self._seen: dict[str, int] = {}

    def assign(
        self,
        topology: Mapping[str, Any] | None,
        concurrency: int | None,
    ) -> str:
        base = candidate_id(topology, concurrency)
        seen = self._seen.get(base, 0)
        self._seen[base] = seen + 1
        if seen == 0:
            return base
        return f"{base}-{seen + 1}"
