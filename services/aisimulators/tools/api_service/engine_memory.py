# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Read one role's memory inputs from an evaluated engine section.

``POST /memory`` can be asked about a configuration a previous run evaluated
instead of a hand-written one: the caller sends the engine section it was given
(``include=engine``) and names the role. The limits that decide a pool's memory
are read from that section here, so a client forwards what it saved and never
translates a limit into a memory-request field itself.

A limit the section does not state is never filled in with a guess. The two the
estimate cannot do without (tensor width and batch limit) refuse the request;
the others fall back only to what the caller's own workload or the pool's
widths imply, and the response says which role it answered.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .engine_models import EngineField, EngineRole, EngineSection

Role = Literal["agg", "prefill", "decode"]

#: Dtype names that mean "no override": the engine prices the checkpoint's own
#: format. The estimate takes no mode for them.
_NO_OVERRIDE = frozenset({"", "auto", "half"})


class EngineMemoryError(ValueError):
    """The engine section cannot be turned into a memory request."""


@dataclass(frozen=True)
class EngineMemoryInputs:
    """The pool-shaped inputs one role of an engine section decides."""

    role: Role
    backend: str
    backend_version: str | None
    tp_size: int
    pp_size: int
    attention_dp_size: int
    moe_tp_size: int | None
    moe_ep_size: int | None
    gemm_quant_mode: str | None
    kvcache_quant_mode: str | None
    max_num_seqs: int
    #: The engine's served context window, or None when it states none.
    max_model_len: int | None
    #: The memory fraction the engine evaluated, or None when it states none.
    memory_fraction: float | None


def roles_of(engine: EngineSection) -> tuple[Role, ...]:
    """The roles an engine section carries, in display order."""
    if engine.mode == "disagg":
        roles: list[Role] = []
        if engine.prefill is not None:
            roles.append("prefill")
        if engine.decode is not None:
            roles.append("decode")
        return tuple(roles)
    return ("agg",) if engine.agg is not None else ()


def resolve_role(engine: EngineSection, role: Role | None) -> Role:
    """The role a request answers, refusing an ambiguous or absent one."""
    available = roles_of(engine)
    if role is None:
        # A disaggregated section is sized one pool per request, so the pool is
        # always named, even when the section happens to report only one.
        if engine.mode != "disagg" and len(available) == 1:
            return available[0]
        raise EngineMemoryError(
            "The engine section describes more than one role; name which one to size with "
            f"`role` ({', '.join(available) or 'none reported'})."
        )
    if role not in available:
        raise EngineMemoryError(
            f"The engine section reports no {role!r} role "
            f"(it reports: {', '.join(available) or 'none'})."
        )
    return role


def _value(field: EngineField) -> bool | int | float | str | None:
    return None if field.source == "not-modeled" else field.value


def _positive_int(field: EngineField) -> int | None:
    value = _value(field)
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return int(value) if value >= 1 and float(value).is_integer() else None


def _mode(field: EngineField) -> str | None:
    value = _value(field)
    if not isinstance(value, str):
        return None
    return None if value.strip().lower() in _NO_OVERRIDE else value


def _fraction(field: EngineField) -> float | None:
    value = _value(field)
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if 0 < value <= 1 else None


def read_role(engine: EngineSection, role: Role) -> EngineMemoryInputs:
    """Read the memory inputs of ``role`` from the section.

    Raises :class:`EngineMemoryError` naming the limit when one the estimate
    needs is not stated.
    """
    limits: EngineRole | None = getattr(engine, role)
    if limits is None:
        raise EngineMemoryError(f"The engine section reports no {role!r} role.")

    tp = _positive_int(limits.tensor_parallel_size)
    if tp is None:
        raise EngineMemoryError(
            f"The {role} role does not state tensor_parallel_size, so its memory cannot be sized."
        )
    batch = _positive_int(limits.max_num_seqs)
    if batch is None:
        raise EngineMemoryError(
            f"The {role} role does not state max_num_seqs, so its memory cannot be sized."
        )

    # A width the section leaves unmodeled is a pool with no such axis.
    moe_tp = _positive_int(limits.moe_tensor_parallel_size)
    moe_ep = _positive_int(limits.moe_expert_parallel_size)
    paired = moe_tp is not None and moe_ep is not None

    return EngineMemoryInputs(
        role=role,
        backend=engine.backend,
        backend_version=engine.backend_version,
        tp_size=tp,
        pp_size=_positive_int(limits.pipeline_parallel_size) or 1,
        attention_dp_size=_positive_int(limits.data_parallel_size) or 1,
        # The pair is forwarded together or left for the service to resolve:
        # one reported width beside a guessed partner could break the
        # relationship the two must hold.
        moe_tp_size=moe_tp if paired else None,
        moe_ep_size=moe_ep if paired else None,
        gemm_quant_mode=_mode(limits.quantization),
        kvcache_quant_mode=_mode(limits.kv_cache_dtype),
        max_num_seqs=batch,
        max_model_len=_positive_int(limits.max_model_len),
        memory_fraction=_fraction(limits.gpu_memory_utilization),
    )
