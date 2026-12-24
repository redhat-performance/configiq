"""BLIS request orchestration, support gating, and bounded recommendation search."""

from __future__ import annotations

import logging
import math
import os
import tempfile
import time
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from aisim_core.sdk.perf_database import load_system_spec

from ..demand_metrics import ConcurrencyBasis, demand_replay_metrics
from ..host_limits import bounded_parallelism, positive_int_env, run_slots
from ..pareto_ids import candidate_id
from ..replay.capture import active_recorder, capture_blis_run
from .catalog import (
    BlisCatalog,
    ModelResolution,
    load_catalog,
)
from .engines import BlisEngine, cached_engines
from .errors import BlisUnsupportedRequest
from .front import build_front
from .memory import PoolMemory, pool_memory_from_result
from .router import router_config
from .runner import (
    BlisExecutionError,
    BlisTimeoutError,
    RunRequest,
    build_run_command,
    normalize_result,
    run_blis,
)
from .runtime import BlisRuntime, blis_release, resolve_runtime
from .scenario import (
    ScenarioPoolRequest,
    ScenarioRequest,
    build_documents,
    scenario_layout,
    write_scenario,
)
from .sweep import (
    DEFAULT_SCREEN_TOLERANCE,
    LADDER_STOP_MARGIN,
    RESERVE_FRACTION,
    anchor_indices,
    is_idle,
    screen_topologies,
)

logger = logging.getLogger(__name__)

_MAX_RECOMMEND_BUDGET_SECONDS = 60.0

#: A Pareto sweep's own defaults. A deployment with more CPU to spare raises
#: them through the environment; the image's values suit a host shared by many
#: callers.
_DEFAULT_PARETO_BUDGET_SECONDS = 30
_DEFAULT_PARETO_PARALLELISM = 8
#: The most simulator runs one sweep may start. The plan is normally smaller;
#: this bounds it for a grid or tolerance that is not.
_DEFAULT_PARETO_MAX_RUNS = 400
#: Memory one simulator process may use, for limiting parallelism to what a
#: container's memory limit holds. Measured peaks are about 125 MiB.
_DEFAULT_RUN_PEAK_BYTES = 256 * 1024 * 1024
_DEFAULT_RUN_TIMEOUT_SECONDS = 60.0
#: The workload lengths a memory-only scenario states. BLIS validates them, but
#: the memory kernel's occupancy is request-independent, so these change nothing.
_MEMORY_PLACEHOLDER_TOKENS = 1
#: Length of the open-loop slice replayed for a throughput-demand candidate.
#: The request count scales with the offered rate so the measured window is the
#: same at every target instead of shrinking as the rate rises.
_DEMAND_WINDOW_SECONDS = 5.0
#: Safety bound on the generated slice. A very high target still measures over
#: the actual run window; this only keeps one candidate from ballooning.
_DEFAULT_DEMAND_MAX_REQUESTS = 5000
#: Safety bound on one prediction's simulated traffic. `requests_per_load_unit`
#: is any finite positive float, so an extreme value can overflow the product
#: with concurrency; rejecting it is clearer than an `OverflowError`.
_DEFAULT_PREDICTION_MAX_REQUESTS = 5000


def _positive_float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _demand_slice(rate: float) -> tuple[float, int]:
    """Return `(window_seconds, num_requests)` for an open-loop demand run."""
    window = _positive_float_env("BLIS_DEMAND_WINDOW_SECONDS", _DEMAND_WINDOW_SECONDS)
    cap = int(_positive_float_env("BLIS_DEMAND_MAX_REQUESTS", _DEFAULT_DEMAND_MAX_REQUESTS))
    return window, min(max(4, round(rate * window)), cap)


def _prediction_requests(concurrency: int, requests_per_load_unit: float | None) -> int:
    """Total requests to simulate for one prediction load point.

    Mirrors AISimulate's contract: `requests_per_load_unit × concurrency`,
    rounded to at least one request. Omitting the field stops after one total
    request, matching `/predict`'s documented default.
    """
    if requests_per_load_unit is None:
        return 1
    requested = concurrency * requests_per_load_unit
    cap = int(_positive_float_env(
        "BLIS_PREDICTION_MAX_REQUESTS", _DEFAULT_PREDICTION_MAX_REQUESTS
    ))
    if not math.isfinite(requested) or requested > cap:
        raise BlisUnsupportedRequest(
            "requests_per_load_unit × concurrency exceeds the supported limit of "
            f"{cap} simulated requests (concurrency={concurrency}, "
            f"requests_per_load_unit={requests_per_load_unit})."
        )
    return max(1, round(requested))


@dataclass(frozen=True)
class EstimateInput:
    model_path: str
    system: str
    backend: str
    backend_version: str | None
    isl: int
    osl: int
    concurrency: int
    tp: int
    pp: int
    dp: int
    requests_per_load_unit: float | None = None
    moe_tp_size: int | None = None
    moe_ep_size: int | None = None
    max_seq_len: int | None = None
    max_num_seqs: int | None = None
    gpu_memory_utilization: float | None = None
    gemm_quant_mode: str | None = None
    moe_quant_mode: str | None = None
    kvcache_quant_mode: str | None = None
    fmha_quant_mode: str | None = None
    prefix: int = 0
    prefix_caching: bool | None = None
    enable_chunked_prefill: bool | None = None
    mode: str = "agg"
    decode_system: str | None = None
    fabric: str | None = None
    prefill_max_seq_len: int | None = None
    decode_max_seq_len: int | None = None
    prefill_gpu_memory_utilization: float | None = None
    decode_gpu_memory_utilization: float | None = None
    prefill_tp_size: int | None = None
    prefill_pp_size: int | None = None
    prefill_moe_tp_size: int | None = None
    prefill_moe_ep_size: int | None = None
    prefill_batch_size: int | None = None
    prefill_num_workers: int | None = None
    decode_tp_size: int | None = None
    decode_pp_size: int | None = None
    decode_moe_tp_size: int | None = None
    decode_moe_ep_size: int | None = None
    decode_batch_size: int | None = None
    decode_num_workers: int | None = None
    model_config_provided: bool = False
    unsupported_options: tuple[str, ...] = ()


@dataclass(frozen=True)
class MemoryInput:
    """One pool's memory request, in the service's own terms."""

    model_path: str
    system: str
    backend: str
    backend_version: str | None
    #: The served context window, in tokens.
    max_num_tokens: int
    #: The largest batch the pool admits at once.
    max_batch_size: int
    #: How `memory_fraction_value` is interpreted. BLIS sizes its pool from the
    #: device's total memory, so only `of_total` has an equivalent.
    memory_fraction_kind: str
    #: The fraction the caller chose, or None to keep the engine's own default.
    memory_fraction_value: float | None
    tp: int
    pp: int
    dp: int
    moe_tp_size: int | None
    moe_ep_size: int | None
    gemm_quant_mode: str | None
    moe_quant_mode: str | None
    kvcache_quant_mode: str | None
    model_config_provided: bool = False
    unsupported_options: tuple[str, ...] = ()


@dataclass(frozen=True)
class BlisMemory:
    """One pool's memory, as the build's own kernel sized it."""

    pool: PoolMemory
    provenance: dict[str, str | None]
    warnings: list[str]


@dataclass(frozen=True)
class RecommendInput:
    model_path: str
    system: str
    backend: str
    backend_version: str | None
    isl: int
    osl: int
    concurrency: int | None
    request_rate: float | None
    ttft: float | None
    tpot: float | None
    request_latency: float | None
    prefix: int
    min_candidate_gpus: int | None
    max_candidate_gpus: int | None
    top_n: int
    search_budget_seconds: int
    # Open-loop demand sizing: replay `request_rate`, ignore latency targets.
    demand: bool = False
    # Memory-residency sizing: hold `concurrency` full-context sequences.
    capacity: bool = False
    # Enumerate topology/load combinations and return the efficiency frontier.
    pareto: bool = False
    # Whether latency bounds gate feasibility (pareto only).
    strict_sla: bool = False
    max_seq_len: int | None = None
    prefill_max_seq_len: int | None = None
    decode_max_seq_len: int | None = None
    fabric: str | None = None
    # 'agg' searches aggregate candidates only. None and 'disagg' keep the
    # fabric-gated search. Pareto does not read this field, and the request
    # contract rejects a mode with it.
    mode: Literal["agg", "disagg"] | None = None
    database_mode: str = "HYBRID"
    inclusive_tpot: bool = False
    model_config_provided: bool = False
    #: Read each candidate run's own pool memory into the returned configs.
    include_memory: bool = False
    #: Report the engine limits each result was evaluated with, so the result
    #: can be rendered as a deployment. Omitted from the payload when false.
    include_engine: bool = False


@dataclass(frozen=True)
class BlisPrediction:
    summary: dict[str, float | None]
    provenance: dict[str, str | None]
    serving_config: dict[str, Any] | None
    warnings: list[str]
    prefill_config: dict[str, Any] | None = None
    decode_config: dict[str, Any] | None = None
    #: The memory the run's own pools hold, one record per pool. Empty when the
    #: build reported none.
    memory_pools: tuple[PoolMemory, ...] = ()


@dataclass(frozen=True)
class BlisDemandOutcome:
    target_rps: float
    achieved_rps: float | None
    met: bool
    observed_concurrency: float | None
    window_seconds: float | None
    completed_requests: int | None
    evaluated_configurations: int | None
    best_observed_rps: float | None
    concurrency_basis: ConcurrencyBasis | None = None
    replay_window_seconds: float | None = None
    replay_completion_rps: float | None = None
    decode_tokens_per_second_per_request: float | None = None
    simulator: str = "blis"


@dataclass(frozen=True)
class BlisCapacityOutcome:
    """Memory-residency outcome reported by the BLIS capacity search.

    Capacity is read from the KV pool BLIS reports for the run
    (``engine.cluster.kv_capacity_tokens_per_replica``). Because sequences
    cannot span replicas, the search counts whole sequences per replica and
    adds replicas until the target is held. No KV bytes are re-derived from
    weights or a memory fraction, and no performance value is invented: the
    search does not simulate the target concurrency.
    """

    target_concurrency: int
    context_per_sequence_tokens: int
    #: Prefix tokens each replica caches. Zero means no credit was applied.
    shared_prefix_tokens: int
    capacity_tokens: int
    capacity_sequences: int
    fits: bool
    shortfall_sequences: int | None
    shortfall_tokens: int | None
    minimum_gpus: int | None
    per_rank_tokens: int
    replicas: int
    attention_dp: int
    evaluated_shapes: int
    feasible_shapes: int
    exhaustive: bool = True
    performance_available: bool = False
    performance_unavailable_reason: str | None = None
    mode: str = "agg"
    simulator: str = "blis"


@dataclass(frozen=True)
class BlisRecommendation:
    configs: list[dict[str, Any]]
    search_summary: dict[str, Any]
    provenance: dict[str, str | None]
    demand: BlisDemandOutcome | None = None
    capacity: BlisCapacityOutcome | None = None
    #: Pareto ledger entries shaped like the API's CandidateResponse.
    candidates: list[dict[str, Any]] = field(default_factory=list)
    #: Candidate-ID lists for the simulator-computed Pareto views.
    views: dict[str, list[str]] | None = None
    #: The decision stage's prediction over the same Pareto Results, when the
    #: build carries it. It is separate from the measured frontier above and
    #: never replaces it.
    front: dict[str, Any] | None = None


@dataclass(frozen=True)
class _RecommendCandidate:
    mode: str
    total_gpus: int
    tp: int | None = None
    prefill_tp: int | None = None
    prefill_workers: int = 1
    decode_tp: int | None = None
    decode_workers: int = 1


@dataclass(frozen=True)
class _ResolvedRequest:
    catalog: BlisCatalog
    runtime: BlisRuntime
    model: ModelResolution
    hardware: str
    gpus_per_node: int
    #: The engine kind the request selected, named as BLIS names it.
    engine_kind: str
    #: That kind's entry from the build's own engine report. None when the build
    #: cannot report its engines, in which case no role or version can be checked
    #: and none is refused.
    engine: BlisEngine | None

    def supports_roles(self, roles: Iterable[str]) -> bool:
        """Whether the selected engine models every role, or reports no roles at all."""
        if self.engine is None or not self.engine.roles:
            return True
        return all(role in self.engine.roles for role in roles)


def _require_roles(
    resolved: _ResolvedRequest,
    roles: Iterable[str],
    *,
    topology: str,
) -> None:
    """Refuse a topology the selected engine does not model.

    A build that reports no engine report has no roles to check, so the request
    proceeds and the run itself decides.
    """
    if resolved.supports_roles(roles):
        return
    assert resolved.engine is not None
    modelled = ", ".join(resolved.engine.roles) or "no reported roles"
    missing = ", ".join(role for role in roles if role not in resolved.engine.roles)
    raise BlisUnsupportedRequest(
        f"BLIS {blis_release()} models {resolved.engine.kind} for {modelled} serving; "
        f"a {topology} request needs {missing}. Select an engine that reports it."
    )


def _resolve_request(model_path: str, system: str, backend: str, backend_version: str | None) -> _ResolvedRequest:
    runtime = resolve_runtime()
    engines = cached_engines(runtime.binary)
    engine = next((candidate for candidate in engines if candidate.kind == backend), None)
    if engines and engine is None:
        kinds = ", ".join(sorted(candidate.kind for candidate in engines))
        raise BlisUnsupportedRequest(
            f"BLIS {blis_release()} models {kinds}; it has no engine kind {backend!r}. "
            "Select one of the reported engines."
        )
    # The build fixes which engine release it prices, so `backend_version` selects
    # nothing. A request that names a release the build does not model is refused
    # with the release it does, rather than answered with a different one. An
    # unreadable build cannot verify a pin, so it refuses one rather than
    # substituting whatever release it happens to price.
    requested = _requested_engine_version(backend_version)
    if requested is not None:
        if engine is None or not engine.modeled_version:
            raise BlisUnsupportedRequest(
                f"BLIS {blis_release()} did not report which {backend} release it models, "
                f"so backend_version {backend_version!r} cannot be checked against it. "
                "Leave backend_version blank to run the release the build models."
            )
        if requested != engine.modeled_version:
            raise BlisUnsupportedRequest(
                f"BLIS {blis_release()} models {backend} {engine.modeled_version}; "
                f"requested backend_version {backend_version!r}. Leave backend_version "
                "blank to use the release the build models."
            )
    catalog = load_catalog(runtime.binary)
    model = catalog.resolve_model(model_path)
    hardware = catalog.resolve_hardware(system)
    # Sparse-attention kernels refuse a block that is not a multiple of their
    # kernel block. The catalog reports the model's architecture and the part's
    # compute capability, so the emitted size is resolved here, once, for every
    # topology that uses this request.
    model = replace(model, block_size=catalog.block_size_for(model, hardware))
    try:
        system_spec = load_system_spec(system)
    except Exception as exc:
        raise BlisUnsupportedRequest(f"BLIS cannot load the GPU node layout for {system!r}: {exc}") from exc
    node = system_spec.get("node", {}) if isinstance(system_spec, dict) else {}
    gpus_per_node = int(node.get("num_gpus_per_node", 0)) if isinstance(node, dict) else 0
    if gpus_per_node < 1:
        raise BlisUnsupportedRequest(f"BLIS has no single-node GPU layout for {system!r}")
    return _ResolvedRequest(
        catalog=catalog,
        runtime=runtime,
        model=model,
        hardware=hardware,
        gpus_per_node=gpus_per_node,
        engine_kind=backend,
        engine=engine,
    )


#: The slot alias the shared ``backend_version`` field documents as "the
#: simulator's default". For BLIS the default is the release its build pins.
_DEFAULT_VERSION_ALIAS = "current"

#: The other AISim slot aliases. They name data slots the SDK ships; a BLIS build
#: has one pinned release and no equivalents, so they are refused by name.
_AISIM_SLOT_ALIASES = frozenset({"previous", "next"})


def _requested_engine_version(raw: str | None) -> str | None:
    """The literal engine release a request pins, or None when it takes the default.

    ``current`` is the documented spelling of "the default" and is accepted here
    rather than refused, because BLIS's default — the release the build pins — is
    exactly what the shared field description promises it means.
    """
    requested = (raw or "").strip()
    if not requested or requested == _DEFAULT_VERSION_ALIAS:
        return None
    if requested in _AISIM_SLOT_ALIASES:
        raise BlisUnsupportedRequest(
            f"BLIS prices the one engine release its build pins, so backend_version "
            f"{requested!r} has no meaning: {', '.join(sorted(_AISIM_SLOT_ALIASES))} name "
            "AISim data slots. Leave backend_version blank to use the release the build "
            "models."
        )
    return requested


def _provenance(
    resolved: _ResolvedRequest,
    model_path: str,
    system: str,
    *,
    engine_version: str | None,
) -> dict[str, str | None]:
    return {
        "simulator": "blis",
        "simulator_version": blis_release(),
        "requested_model": model_path,
        "resolved_model": resolved.model.catalog_name,
        "model_source": resolved.model.origin,
        "system": system,
        "hardware": resolved.hardware,
        "model_config_relation": None,
        "engine_version": engine_version,
    }


def _modeled_engine_release(resolved: _ResolvedRequest) -> str | None:
    """The upstream tree the build models for the selected engine kind, when it says.

    The report identifies the tree and commit the build's kernel behaviour was
    recorded from, which can be ahead of the last tagged release and is not
    necessarily a released version a client could select. A build that cannot
    report its engines names no release, and nothing here invents one.
    """
    if resolved.engine is not None and resolved.engine.modeled_version:
        return resolved.engine.modeled_version
    return None


def _reported_engine_version(result: dict[str, Any], resolved: _ResolvedRequest) -> str | None:
    """The engine tree whose serving behaviour a run of the selected kind priced.

    The build's own engine report is the answer: its ``modeled_version`` is by
    definition the tree the kernel's behaviour encodes for that kind, and it is
    per kind. That identifier can be a build of the tree rather than a tagged
    release, so it is reported as provenance; a client must not read it as the
    tag of a released version that can be selected independently. A run's kernel
    assumptions can also disclose an identifier, but that
    disclosure names the latency kernel's shared behaviour and not this kind's
    tree, so it is used only for a build that cannot report its engines. The
    build's engine snapshot is neither: it is provenance, not the tree its
    benchmarked behaviour was recorded from.
    """
    modeled = _modeled_engine_release(resolved)
    if modeled is not None:
        return modeled
    return _modeled_engine_version(result)


def _modeled_engine_version(result: dict[str, Any]) -> str | None:
    """The engine release whose behaviour the run priced, as BLIS discloses it.

    The build's own engine snapshot is not a release a user can benchmark
    against, so it is never reported. When the kernel prices a release other than
    the one the scenario declares, it records ``engine_version`` among the
    assumptions it reports for each pool; the disclosure is ``<version>: <why>``.
    A build that discloses no difference priced the release the scenario
    declares, and that release is then the modelled one.
    """
    reports = result.get("reports") if isinstance(result.get("reports"), dict) else {}
    kernel = reports.get("kernel") if isinstance(reports.get("kernel"), dict) else {}
    for pool in kernel.values():
        if not isinstance(pool, dict):
            continue
        assumptions = pool.get("assumptions")
        if not isinstance(assumptions, list):
            continue
        for assumption in assumptions:
            if not isinstance(assumption, dict) or assumption.get("Name") != "engine_version":
                continue
            scope = assumption.get("Scope")
            if not isinstance(scope, str):
                continue
            version = scope.split(":", 1)[0].strip()
            if version:
                return version
    return None


def supported_model_ids(catalog: BlisCatalog | None = None) -> list[str]:
    """Model identifiers the BLIS catalog can price, for the catalog endpoints."""
    catalog = catalog or load_catalog()
    return catalog.model_ids()


def _model_warnings(resolved: _ResolvedRequest, *, model_config_provided: bool = False) -> list[str]:
    warnings: list[str] = []
    if model_config_provided:
        warnings.append("The selected simulator used its resolved catalog model; the supplied model_config was not applied.")
    return warnings


#: AISim's spellings of weight formats BLIS names differently. The API takes one
#: vocabulary for every simulator, so these are read as the BLIS names.
_WEIGHT_FORMAT_ALIASES = {"int8_wo": "int8", "int4_wo": "int4"}


def _weight_quantization(
    gemm: str | None,
    moe: str | None,
    native: str | None = None,
) -> tuple[str | None, str | None]:
    """The weight quantization a scenario states, or None where the request states none.

    ``native`` is the format the model's checkpoint is stored in. A request for
    that format is not an override: the engine already prices the checkpoint in
    it when the setting is left out, so it is left out, rather than asking the
    engine to quantize a model that is already in that format.
    """
    normalized_gemm = gemm.strip().lower() if gemm else None
    normalized_moe = moe.strip().lower() if moe else None
    normalized_gemm = _WEIGHT_FORMAT_ALIASES.get(normalized_gemm, normalized_gemm)
    normalized_moe = _WEIGHT_FORMAT_ALIASES.get(normalized_moe, normalized_moe)
    # The UI's W4A16 option names the MXFP4 weight format; scenario engines
    # accept the weight format, not the serving kernel implementation.
    if normalized_moe == "w4a16_mxfp4":
        normalized_moe = "mxfp4"
    elif (
        normalized_moe
        # The checkpoint's own format is no override, so it needs no kernel to run it.
        and not (native and normalized_moe == native)
        and normalized_moe not in {"fp16", "bf16", "half", "mxfp4", "nvfp4", "fp8"}
    ):
        raise BlisUnsupportedRequest(
            f"BLIS cannot represent the requested MoE kernel quantization {moe!r}"
        )
    if normalized_moe and normalized_gemm != normalized_moe:
        raise BlisUnsupportedRequest("BLIS cannot represent separate GEMM and MoE quantization settings")
    if native and normalized_gemm == native:
        normalized_gemm = None
    if native and normalized_moe == native:
        normalized_moe = None
    return normalized_gemm, normalized_moe


def _scenario_request(
    resolved: _ResolvedRequest,
    *,
    system: str,
    isl: int,
    osl: int,
    concurrency: int,
    tp: int,
    pp: int,
    dp: int,
    moe_tp_size: int | None,
    moe_ep_size: int | None,
    max_seq_len: int | None,
    max_num_seqs: int | None,
    gpu_memory_utilization: float | None,
    gemm_quant_mode: str | None = None,
    moe_quant_mode: str | None = None,
    kvcache_quant_mode: str | None = None,
    fmha_quant_mode: str | None = None,
    prefix_caching: bool | None = None,
    enable_chunked_prefill: bool | None = None,
) -> ScenarioRequest:
    gemm_quant_mode, moe_quant_mode = _weight_quantization(
        gemm_quant_mode, moe_quant_mode, resolved.model.weight_dtype,
    )
    _require_roles(resolved, ("colocated",), topology="aggregated")
    return ScenarioRequest(
        engine_kind=resolved.engine_kind,
        model=resolved.model,
        hardware=resolved.hardware,
        system=system,
        gpus_per_node=resolved.gpus_per_node,
        tp=tp,
        pp=pp,
        dp=dp,
        moe_tp_size=moe_tp_size,
        moe_ep_size=moe_ep_size,
        enable_expert_parallel=moe_ep_size is not None and moe_ep_size > 1,
        isl=isl,
        osl=osl,
        concurrency=concurrency,
        max_num_seqs=max_num_seqs,
        max_model_len=max_seq_len,
        max_num_batched_tokens=max(8192, isl),
        gpu_memory_utilization=gpu_memory_utilization,
        weight_quantization=gemm_quant_mode,
        moe_quantization=moe_quant_mode,
        cache_dtype=kvcache_quant_mode,
        prefix_caching=prefix_caching,
        enable_chunked_prefill=enable_chunked_prefill,
        fmha_quantization=fmha_quant_mode,
    )


def _context_limit(scenario: ScenarioRequest) -> int:
    """The served context window BLIS enforces for this scenario."""
    if scenario.prefill_pool is not None and scenario.decode_pool is not None:
        return min(scenario.prefill_pool.max_model_len, scenario.decode_pool.max_model_len)
    if scenario.max_model_len is not None:
        return scenario.max_model_len
    if scenario.model.context_length is not None:
        return scenario.model.context_length
    return scenario.isl + scenario.osl


def _context_controls(scenario: ScenarioRequest, required: int) -> str:
    """The request fields that raise this scenario's served context window.

    A disaggregated scenario prefers its pool overrides over `max_seq_len`, so
    naming `max_seq_len` alone would leave the shortfall in place after a retry.
    Every pool whose own limit is below what the workload needs must be raised,
    not only the one that happens to be the smallest.
    """
    if scenario.prefill_pool is None or scenario.decode_pool is None:
        return "max_seq_len"
    controls = [
        field
        for field, pool in (
            ("prefill_max_seq_len", scenario.prefill_pool),
            ("decode_max_seq_len", scenario.decode_pool),
        )
        if pool.max_model_len < required
    ]
    return " and ".join(controls) or "max_seq_len"


def _unservable_detail(
    scenario: ScenarioRequest,
    *,
    prefix: int,
) -> str:
    """Name the constraint that made BLIS refuse the generated requests."""
    limit = _context_limit(scenario)
    required = scenario.isl + scenario.osl
    if prefix > 0:
        fresh = max(scenario.isl - prefix, 0)
        workload = (
            f"{scenario.isl} prompt tokens ({prefix} shared prefix + {fresh} fresh)"
        )
    else:
        workload = f"{scenario.isl} prompt tokens"
    detail = (
        f"{workload} plus {scenario.osl} output tokens need {required} tokens of "
        f"context, but the served context window is {limit} tokens."
    )
    if required > limit:
        return (
            f"{detail} Raise {_context_controls(scenario, required)} to at least "
            f"{required} or shorten isl/osl."
        )
    return (
        f"{detail} The request may not fit this deployment's KV cache; raise "
        "max_seq_len, use more GPUs, or shorten the workload."
    )


def _metrics_summary(
    metrics: dict[str, Any],
    total_gpus: int,
    *,
    scenario: ScenarioRequest | None = None,
    prefix: int = 0,
) -> dict[str, float | None]:
    completed = metrics.get("completed_requests")
    if not isinstance(completed, (int, float)) or completed <= 0:
        dropped = metrics.get("dropped_unservable", 0)
        dropped = dropped if isinstance(dropped, (int, float)) else 0
        if scenario is not None:
            generated = metrics.get("generated_requests")
            count = (
                f"{int(dropped)} of {int(generated)} request(s)"
                if isinstance(generated, (int, float)) and generated
                else f"{int(dropped)} request(s)"
            )
            reason = "marked unservable" if dropped > 0 else "could not complete"
            raise BlisUnsupportedRequest(
                f"BLIS {reason} {count}: {_unservable_detail(scenario, prefix=prefix)}"
            )
        raise BlisUnsupportedRequest(
            f"BLIS completed no requests (dropped_unservable={dropped}); no performance estimate is available"
        )

    def number(name: str) -> float | None:
        value = metrics.get(name)
        return float(value) if isinstance(value, (int, float)) else None

    summary = {
        "ttft_ms": number("ttft_mean_ms"),
        "tpot_ms": number("itl_mean_ms"),
        "ttft_p50_ms": number("ttft_p50_ms"),
        "tpot_p50_ms": number("tpot_p50_ms"),
        "e2e_p50_ms": number("e2e_p50_ms"),
        "e2e_latency_ms": number("e2e_mean_ms"),
        "output_throughput_tok_s": number("tokens_per_sec"),
        "num_total_gpus": float(total_gpus),
        "power_w": None,
    }
    if summary["ttft_ms"] is None or summary["tpot_ms"] is None:
        # A completed run with no latency aggregate is a result the adapter
        # cannot report, not a service outage. Let the caller see it as an
        # explicitly unsupported answer instead of a 5xx.
        raise BlisUnsupportedRequest(
            "BLIS completed requests but reported no TTFT or ITL metric; no "
            "performance estimate is available for this workload."
        )
    return summary


def _pool_breakdown(pool: PoolMemory) -> dict[str, int]:
    """Fold one pool's own terms into the four-bucket breakdown clients draw."""
    return {
        "weights_bytes": pool.weights_bytes,
        "activations_bytes": pool.activations_bytes,
        "runtime_overhead_bytes": pool.runtime_overhead_bytes,
        "comm_overhead_bytes": pool.comm_overhead_bytes,
        "kv_cache_bytes": pool.kv.bytes_per_rank,
    }


def _pool_memory_gb(pool: PoolMemory) -> float:
    """The pool's per-rank peak, in GiB, as the breakdown adds it up."""
    return (pool.fixed.total + pool.kv.bytes_per_rank) / (1024 ** 3)


def _apply_pool_memory(
    config: dict[str, Any],
    pools: tuple[PoolMemory, ...],
    *,
    mode: str,
) -> None:
    """Attach the pool memory a candidate run reported to its returned config.

    A run whose build reports no pool memory leaves every field absent; no
    figure is derived from a fraction or another simulator's answer.
    """
    if not pools:
        return
    by_role = {pool.role: pool for pool in pools}
    if mode == "agg":
        pool = by_role.get("colocated") or next(iter(pools), None)
        if pool is None:
            return
        config["memory_breakdown"] = _pool_breakdown(pool)
        config["memory"] = _pool_memory_gb(pool)
        return
    peaks: list[float] = []
    for role, key in (("prefill", "prefill_config"), ("decode", "decode_config")):
        pool = by_role.get(role)
        worker = config.get(key)
        if pool is None or not isinstance(worker, dict):
            continue
        worker["memory_breakdown"] = _pool_breakdown(pool)
        worker["memory_gb"] = _pool_memory_gb(pool)
        peaks.append(worker["memory_gb"])
    if peaks:
        config["memory"] = max(peaks)


def _deployment_pools(result: dict[str, Any]) -> list[dict[str, Any]]:
    """The Deployment pools BLIS echoed in `Result.input.deployment`."""
    input_document = result.get("input") if isinstance(result.get("input"), dict) else {}
    deployment = input_document.get("deployment") if isinstance(input_document.get("deployment"), dict) else {}
    pools = deployment.get("pools")
    return [pool for pool in pools if isinstance(pool, dict)] if isinstance(pools, list) else []


#: Where each engine kind names, in its own engine block, the settings ConfigIQ
#: reports back. `None` means the kind has no equivalent setting.
_ENGINE_SETTING_FIELDS: dict[str, dict[str, str | None]] = {
    "vllm": {
        "max_model_len": "max_model_len",
        "max_num_seqs": "max_num_seqs",
        "max_num_batched_tokens": "max_num_batched_tokens",
        "memory_fraction": "gpu_memory_utilization",
        "prefix_caching": "enable_prefix_caching",
        "quantization": "quantization",
    },
    "sglang": {
        "max_model_len": "context_length",
        "max_num_seqs": "max_running_requests",
        "max_num_batched_tokens": None,
        "memory_fraction": "mem_fraction_static",
        "prefix_caching": "disable_radix_cache",
        "quantization": "quantization",
    },
}


def _engine_serving_config(
    engine: dict[str, Any],
    parallel: dict[str, Any],
    backend_version: str | None,
    engine_kind: str,
) -> dict[str, Any]:
    """Report the engine settings BLIS resolved, not a reconstruction of them."""
    fields = _ENGINE_SETTING_FIELDS.get(engine_kind, {})

    def setting(name: str) -> Any:
        field = fields.get(name)
        return engine.get(field) if field is not None else None

    max_model_len = setting("max_model_len")
    max_model_len_policy: str | None = None
    if max_model_len == "auto":
        # `auto` is the simulator's own policy, so report the policy rather than
        # inventing a token window the run did not state.
        max_model_len = None
        max_model_len_policy = "auto"
    prefix_caching = setting("prefix_caching")
    if fields.get("prefix_caching") == "disable_radix_cache" and prefix_caching is not None:
        # This kind states the opposite setting: whether the radix cache is off.
        prefix_caching = not prefix_caching
    return {
        "backend": engine_kind,
        "backend_version": backend_version,
        "tensor_parallel_size": parallel.get("tp") or 1,
        "max_model_len": max_model_len if isinstance(max_model_len, int) else None,
        "max_model_len_policy": max_model_len_policy,
        "max_num_seqs": setting("max_num_seqs"),
        "max_num_batched_tokens": setting("max_num_batched_tokens"),
        "gpu_memory_utilization": setting("memory_fraction"),
        # Chunked prefill is not a Scenario field. Leave it unknown rather than
        # claiming a default that the generated document did not specify.
        "enable_chunked_prefill": None,
        "enable_prefix_caching": prefix_caching,
        "quantization": setting("quantization") or "model default",
    }


def _serving_config(
    result: dict[str, Any],
    backend_version: str | None,
    engine_kind: str,
) -> dict[str, Any] | None:
    pools = _deployment_pools(result)
    if not pools:
        return None
    pool = pools[0]
    engine = pool.get("engine") if isinstance(pool.get("engine"), dict) else {}
    parallel = pool.get("parallel") if isinstance(pool.get("parallel"), dict) else {}
    return _engine_serving_config(engine, parallel, backend_version, engine_kind)


def _run_scenario(
    resolved: _ResolvedRequest,
    scenario: ScenarioRequest,
    *,
    prefix: int,
    timeout_seconds: float,
    prefill_instances: int = 0,
    decode_instances: int = 0,
    rate: float | None = None,
    num_requests: int | None = None,
    candidate_id: str | None = None,
    capture_sink: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Run one scenario.

    ``capture_sink`` receives the replay artifact of the run instead of it being
    recorded here. A caller that runs scenarios on worker threads, where the
    recorder is not visible, records the artifacts itself in a fixed order.
    """
    with tempfile.TemporaryDirectory(prefix="configiq-blis-") as scenario_directory:
        filename = write_scenario(scenario_directory, scenario, resolved.runtime)
        request = RunRequest(
            scenario=filename,
            scenario_directory=scenario_directory,
            isl=scenario.isl,
            osl=scenario.osl,
            # Closed-loop runs use concurrency as virtual users. Open-loop
            # demand runs send only the arrival rate, because BLIS refuses
            # a command that sets both.
            concurrency=None if rate is not None else scenario.concurrency,
            rate=rate,
            # BLIS treats concurrency as virtual users and num-requests as
            # the total simulation slice. Closed-loop recommendations use a
            # bounded smoke run of one request per virtual user.
            num_requests=num_requests if num_requests is not None else scenario.concurrency,
            prefix_tokens=prefix,
            prefill_instances=prefill_instances,
            decode_instances=decode_instances,
        )
        _capture_scenario(resolved, request, scenario_directory, candidate_id, capture_sink)
        return run_blis(
            resolved.runtime,
            request,
            timeout_seconds=timeout_seconds,
        )


def _scenario_files(scenario_directory: str) -> dict[str, str]:
    """Every file a BLIS command reads from its scenario directory, by relative path."""
    return {
        str(path.relative_to(scenario_directory)): path.read_text(encoding="utf-8")
        for path in sorted(Path(scenario_directory).rglob("*"))
        if path.is_file()
    }


def _capture_scenario(
    resolved: _ResolvedRequest,
    request: RunRequest,
    scenario_directory: str,
    candidate_id: str | None = None,
    capture_sink: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    """Record the files and argv of a run before its temp directory is removed."""
    if capture_sink is None and active_recorder() is None:
        return
    try:
        artifact = {
            # A Pareto row copies its own candidate's command, so the candidate
            # id is the label that row can find again.
            "label": candidate_id or request.scenario.removesuffix(".yaml"),
            "argv": build_run_command(resolved.runtime, request),
            "files": _scenario_files(scenario_directory),
            "binary": resolved.runtime.binary,
            "scenario_directory": scenario_directory,
            "candidate_id": candidate_id,
        }
        if capture_sink is not None:
            capture_sink(artifact)
        else:
            capture_blis_run(**artifact)
    except Exception:
        logger.exception("could not capture a BLIS replay artifact")


def _estimate_disagg(request: EstimateInput, resolved: _ResolvedRequest) -> BlisPrediction:
    if request.decode_system and request.decode_system != request.system:
        raise BlisUnsupportedRequest(
            "BLIS scenarios use one cluster hardware type; decode_system must match system"
        )
    if not request.fabric:
        raise BlisUnsupportedRequest("BLIS disaggregated predictions require an explicit fabric")
    _require_roles(resolved, ("prefill", "decode"), topology="disaggregated")
    fabric = resolved.catalog.resolve_network(request.fabric)
    if request.dp != 1:
        raise BlisUnsupportedRequest("BLIS disaggregated predictions currently require attention_dp_size=1")
    if request.prefix > 0 and request.prefix_caching is False:
        raise BlisUnsupportedRequest("a shared prefix requires prefix caching to be enabled in BLIS")
    gemm_quant_mode, moe_quant_mode = _weight_quantization(
        request.gemm_quant_mode, request.moe_quant_mode, resolved.model.weight_dtype,
    )

    def make_pool(role: str) -> ScenarioPoolRequest:
        is_prefill = role == "prefill"
        tp = (
            (request.prefill_tp_size if is_prefill else request.decode_tp_size)
            or request.tp
        )
        pp = (
            (request.prefill_pp_size if is_prefill else request.decode_pp_size)
            or request.pp
        )
        moe_tp = (
            (request.prefill_moe_tp_size if is_prefill else request.decode_moe_tp_size)
            or request.moe_tp_size
        )
        moe_ep = (
            (request.prefill_moe_ep_size if is_prefill else request.decode_moe_ep_size)
            or request.moe_ep_size
        )
        workers = (request.prefill_num_workers if is_prefill else request.decode_num_workers) or 1
        batch_size = (request.prefill_batch_size if is_prefill else request.decode_batch_size) or request.concurrency
        context_length = (
            (request.prefill_max_seq_len if is_prefill else request.decode_max_seq_len)
            or request.max_seq_len
            or request.isl + request.osl
        )
        memory_utilization = (
            (request.prefill_gpu_memory_utilization if is_prefill else request.decode_gpu_memory_utilization)
            if (request.prefill_gpu_memory_utilization if is_prefill else request.decode_gpu_memory_utilization) is not None
            else request.gpu_memory_utilization
        )
        if min(tp, pp, workers, batch_size, context_length) < 1:
            raise BlisUnsupportedRequest(f"BLIS {role} pool values must be positive integers")
        nodes = math.ceil(workers * tp * pp / resolved.gpus_per_node)
        return ScenarioPoolRequest(
            role=role,
            nodes=nodes,
            tp=tp,
            pp=pp,
            dp=request.dp,
            moe_tp_size=moe_tp,
            moe_ep_size=moe_ep,
            enable_expert_parallel=moe_ep is not None and moe_ep > 1,
            max_model_len=context_length,
            max_num_seqs=request.max_num_seqs or batch_size,
            max_num_batched_tokens=max(8192, request.isl),
            gpu_memory_utilization=memory_utilization,
            weight_quantization=gemm_quant_mode,
            moe_quantization=moe_quant_mode,
            cache_dtype=request.kvcache_quant_mode,
            prefix_caching=True if request.prefix > 0 and request.prefix_caching is None else request.prefix_caching,
        )

    prefill = make_pool("prefill")
    decode = make_pool("decode")
    base = ScenarioRequest(
        engine_kind=resolved.engine_kind,
        model=resolved.model,
        hardware=resolved.hardware,
        system=request.system,
        gpus_per_node=resolved.gpus_per_node,
        tp=1,
        pp=1,
        dp=1,
        moe_tp_size=None,
        moe_ep_size=None,
        enable_expert_parallel=False,
        isl=request.isl,
        osl=request.osl,
        concurrency=request.concurrency,
        fabric=fabric,
        prefill_pool=prefill,
        decode_pool=decode,
        enable_chunked_prefill=request.enable_chunked_prefill,
        fmha_quantization=request.fmha_quant_mode,
    )
    scenario = base
    result = _run_scenario(
        resolved,
        scenario,
        prefix=request.prefix,
        timeout_seconds=float(os.environ.get("BLIS_RUN_TIMEOUT_SECONDS", _DEFAULT_RUN_TIMEOUT_SECONDS)),
        prefill_instances=request.prefill_num_workers or 1,
        decode_instances=request.decode_num_workers or 1,
        num_requests=_prediction_requests(request.concurrency, request.requests_per_load_unit),
    )
    metrics = normalize_result(result)
    engine_version = _reported_engine_version(result, resolved)
    total_gpus = (
        prefill.tp * prefill.pp * (request.prefill_num_workers or 1)
        + decode.tp * decode.pp * (request.decode_num_workers or 1)
    )

    def pool_config(pool: ScenarioPoolRequest, workers: int, batch_size: int | None) -> dict[str, Any]:
        return {
            "tp": pool.tp,
            "pp": pool.pp,
            "dp": pool.dp,
            "moe_tp": pool.moe_tp_size,
            "moe_ep": pool.moe_ep_size,
            "num_workers": workers,
            "batch_size": batch_size or request.concurrency,
            "backend_version": engine_version,
        }

    return BlisPrediction(
        summary=_metrics_summary(
            metrics, total_gpus, scenario=scenario, prefix=request.prefix
        ),
        provenance=_provenance(resolved, request.model_path, request.system, engine_version=engine_version),
        serving_config=None,
        warnings=_model_warnings(resolved, model_config_provided=request.model_config_provided) + (
            [f"Simulator marked {int(metrics['dropped_unservable'])} request(s) unservable."]
            if isinstance(metrics.get("dropped_unservable"), (int, float)) and metrics["dropped_unservable"] > 0
            else []
        ),
        prefill_config=pool_config(prefill, request.prefill_num_workers or 1, request.prefill_batch_size),
        decode_config=pool_config(decode, request.decode_num_workers or 1, request.decode_batch_size),
        memory_pools=pool_memory_from_result(result),
    )


def memory(request: MemoryInput) -> BlisMemory:
    """Read one pool's memory the build's own run reports.

    A memory report is request-independent: the engine holds weights,
    activations, and a KV pool sized from its settings, not from a prompt, and
    the block is fixed when the engine is constructed. BLIS still validates a
    scenario's workload, so the smallest run states the smallest positive
    lengths and one request at a constant rate; they change no reported figure.
    """
    if request.unsupported_options:
        options = ", ".join(request.unsupported_options)
        raise BlisUnsupportedRequest(f"BLIS cannot represent these request options: {options}")
    if request.memory_fraction_kind != "of_total":
        raise BlisUnsupportedRequest(
            "BLIS sizes its KV pool from a fraction of the device's total memory; "
            f"memory_fraction_kind={request.memory_fraction_kind!r} has no BLIS equivalent"
        )
    resolved = _resolve_request(request.model_path, request.system, request.backend, request.backend_version)
    scenario = _scenario_request(
        resolved,
        system=request.system,
        isl=_MEMORY_PLACEHOLDER_TOKENS,
        osl=_MEMORY_PLACEHOLDER_TOKENS,
        concurrency=request.max_batch_size,
        tp=request.tp,
        pp=request.pp,
        dp=request.dp,
        moe_tp_size=request.moe_tp_size,
        moe_ep_size=request.moe_ep_size,
        max_seq_len=request.max_num_tokens,
        max_num_seqs=request.max_batch_size,
        gpu_memory_utilization=request.memory_fraction_value,
        gemm_quant_mode=request.gemm_quant_mode,
        moe_quant_mode=request.moe_quant_mode,
        kvcache_quant_mode=request.kvcache_quant_mode,
    )
    # The block is fixed when the engine is constructed, so the smallest run
    # emits it: one request at a constant rate. The run's own Result is the only
    # surface that reports memory.
    result = _run_scenario(
        resolved,
        scenario,
        prefix=0,
        timeout_seconds=float(
            os.environ.get("BLIS_MEMORY_TIMEOUT_SECONDS", _DEFAULT_RUN_TIMEOUT_SECONDS)
        ),
        rate=1.0,
        num_requests=1,
        candidate_id="Memory report",
    )
    pools = pool_memory_from_result(result)
    if len(pools) != 1:
        raise BlisExecutionError(
            f"BLIS reported {len(pools)} memory pools for a single-pool memory request"
        )
    return BlisMemory(
        pool=pools[0],
        provenance=_provenance(
            resolved,
            request.model_path,
            request.system,
            engine_version=_modeled_engine_release(resolved),
        ),
        warnings=_model_warnings(resolved, model_config_provided=request.model_config_provided),
    )


def estimate(request: EstimateInput) -> BlisPrediction:
    if request.unsupported_options:
        options = ", ".join(request.unsupported_options)
        raise BlisUnsupportedRequest(f"BLIS cannot represent these request options: {options}")
    if request.mode == "disagg":
        if request.decode_system and request.decode_system != request.system:
            raise BlisUnsupportedRequest(
                "BLIS scenarios use one cluster hardware type; decode_system must match system"
            )
        if not request.fabric:
            raise BlisUnsupportedRequest("BLIS disaggregated predictions require an explicit fabric")
        resolved = _resolve_request(request.model_path, request.system, request.backend, request.backend_version)
        return _estimate_disagg(request, resolved)
    resolved = _resolve_request(request.model_path, request.system, request.backend, request.backend_version)
    if request.prefix > 0 and request.prefix_caching is False:
        raise BlisUnsupportedRequest("a shared prefix requires prefix caching to be enabled in BLIS")
    scenario = _scenario_request(
        resolved,
        system=request.system,
        isl=request.isl,
        osl=request.osl,
        concurrency=request.concurrency,
        tp=request.tp,
        pp=request.pp,
        dp=request.dp,
        moe_tp_size=request.moe_tp_size,
        moe_ep_size=request.moe_ep_size,
        max_seq_len=request.max_seq_len,
        max_num_seqs=request.max_num_seqs,
        gpu_memory_utilization=request.gpu_memory_utilization,
        gemm_quant_mode=request.gemm_quant_mode,
        moe_quant_mode=request.moe_quant_mode,
        kvcache_quant_mode=request.kvcache_quant_mode,
        fmha_quant_mode=request.fmha_quant_mode,
        prefix_caching=True if request.prefix > 0 and request.prefix_caching is None else request.prefix_caching,
        enable_chunked_prefill=request.enable_chunked_prefill,
    )
    result = _run_scenario(
        resolved,
        scenario,
        prefix=request.prefix,
        timeout_seconds=float(os.environ.get("BLIS_RUN_TIMEOUT_SECONDS", _DEFAULT_RUN_TIMEOUT_SECONDS)),
        num_requests=_prediction_requests(request.concurrency, request.requests_per_load_unit),
    )
    metrics = normalize_result(result)
    engine_version = _reported_engine_version(result, resolved)
    total_gpus = request.tp * request.pp * request.dp
    return BlisPrediction(
        summary=_metrics_summary(
            metrics, total_gpus, scenario=scenario, prefix=request.prefix
        ),
        provenance=_provenance(resolved, request.model_path, request.system, engine_version=engine_version),
        serving_config=_serving_config(result, engine_version, resolved.engine_kind),
        warnings=_model_warnings(resolved, model_config_provided=request.model_config_provided) + (
            [f"Simulator marked {int(metrics['dropped_unservable'])} request(s) unservable."]
            if isinstance(metrics.get("dropped_unservable"), (int, float)) and metrics["dropped_unservable"] > 0
            else []
        ),
        memory_pools=pool_memory_from_result(result),
    )


def _power_of_two_values(upper: int) -> list[int]:
    values: list[int] = []
    value = 1
    while value <= upper:
        values.append(value)
        value *= 2
    return values


def _pd_pool_shapes(gpus_per_node: int) -> list[tuple[int, int]]:
    """Return (TP, workers) shapes whose complete pool fits on one node."""
    return [
        (tp, workers)
        for tp in _power_of_two_values(gpus_per_node)
        for workers in _power_of_two_values(gpus_per_node // tp)
    ]


def _recommend_disagg_scenario(
    resolved: _ResolvedRequest,
    request: RecommendInput,
    *,
    concurrency: int,
    prefill_tp: int,
    prefill_workers: int,
    decode_tp: int,
    decode_workers: int,
    fabric: str,
) -> ScenarioRequest:
    def pool(role: str, tp: int, workers: int) -> ScenarioPoolRequest:
        role_context_length = request.prefill_max_seq_len if role == "prefill" else request.decode_max_seq_len
        context_length = role_context_length or request.max_seq_len or request.isl + request.osl
        return ScenarioPoolRequest(
            role=role,
            nodes=1,
            tp=tp,
            pp=1,
            dp=1,
            moe_tp_size=None,
            moe_ep_size=None,
            enable_expert_parallel=False,
            max_model_len=context_length,
            max_num_seqs=concurrency,
            max_num_batched_tokens=max(8192, request.isl),
            gpu_memory_utilization=None,
            weight_quantization=None,
            moe_quantization=None,
            cache_dtype=None,
            prefix_caching=True if request.prefix > 0 else None,
        )

    return ScenarioRequest(
        engine_kind=resolved.engine_kind,
        model=resolved.model,
        hardware=resolved.hardware,
        system=request.system,
        gpus_per_node=resolved.gpus_per_node,
        tp=1,
        pp=1,
        dp=1,
        moe_tp_size=None,
        moe_ep_size=None,
        enable_expert_parallel=False,
        isl=request.isl,
        osl=request.osl,
        concurrency=concurrency,
        fabric=fabric,
        prefill_pool=pool("prefill", prefill_tp, prefill_workers),
        decode_pool=pool("decode", decode_tp, decode_workers),
    )


def _searched_modes(evaluated: list[_RecommendCandidate]) -> list[str] | None:
    """Deployment modes the enumerated grid reached, in contract order.

    Derived from the candidates the grid evaluated rather than from the grid
    the request asked for, so a budget that stopped before the P/D half reports
    what it reached. A candidate that ran and failed still counts: the grid
    reached that deployment, and its failure is reported per candidate. None
    when nothing was evaluated, which lets a client tell "no search happened"
    from "one mode was searched".
    """
    covered = {candidate.mode for candidate in evaluated}
    modes = [mode for mode in ("agg", "disagg") if mode in covered]
    return modes or None


def _search_summary(
    request: RecommendInput,
    candidates: list[_RecommendCandidate],
    evaluated: list[_RecommendCandidate],
    include_disagg: bool,
    hardware_max: int,
    upper: int,
    total_budget_seconds: int,
    timed_out: bool,
) -> dict[str, Any]:
    return {
        "strategy": "aggregate_tp_and_pd_grid" if include_disagg else "tensor_parallel_only",
        # What the ledger covered, not what the grid intended to cover.
        "modes_searched": _searched_modes(evaluated),
        "candidate_gpus": sorted({candidate.total_gpus for candidate in candidates}),
        "evaluated_gpus": sorted({candidate.total_gpus for candidate in evaluated}),
        "max_candidates": len(candidates),
        "candidate_configurations": len(candidates),
        "evaluated_configurations": len(evaluated),
        "configured_max_gpus": request.max_candidate_gpus or hardware_max,
        "hardware_max_gpus": hardware_max,
        "effective_max_gpus": upper,
        "time_budget_seconds": total_budget_seconds,
        "budget_exhausted": timed_out,
    }


def _run_timeout_seconds() -> float:
    return float(os.environ.get("BLIS_RUN_TIMEOUT_SECONDS", _DEFAULT_RUN_TIMEOUT_SECONDS))


def _recommend_candidates(
    resolved: _ResolvedRequest,
    *,
    include_disagg: bool,
    lower: int,
    upper: int,
) -> list[_RecommendCandidate]:
    """The bounded aggregate-TP and (optionally) P/D search grid."""
    candidates = [
        _RecommendCandidate(mode="agg", total_gpus=tp, tp=tp)
        for tp in _power_of_two_values(min(resolved.gpus_per_node, upper))
        if lower <= tp <= upper
    ]
    if include_disagg:
        pool_shapes = _pd_pool_shapes(resolved.gpus_per_node)
        candidates.extend(
            _RecommendCandidate(
                mode="disagg",
                total_gpus=prefill_tp * prefill_workers + decode_tp * decode_workers,
                prefill_tp=prefill_tp,
                prefill_workers=prefill_workers,
                decode_tp=decode_tp,
                decode_workers=decode_workers,
            )
            for prefill_tp, prefill_workers in pool_shapes
            for decode_tp, decode_workers in pool_shapes
            if lower <= prefill_tp * prefill_workers + decode_tp * decode_workers <= upper
        )
    candidates.sort(key=lambda item: (
        item.total_gpus,
        0 if item.mode == "agg" else 1,
        abs(
            (item.prefill_tp or 0) * item.prefill_workers
            - (item.decode_tp or 0) * item.decode_workers
        ),
        item.prefill_tp or item.tp or 0,
        item.decode_tp or 0,
    ))
    return candidates


def _candidate_scenario(
    resolved: _ResolvedRequest,
    request: RecommendInput,
    candidate: _RecommendCandidate,
    *,
    concurrency: int,
    fabric: str | None,
) -> tuple[ScenarioRequest, int, int]:
    """Build one candidate's scenario and its per-pool instance counts."""
    if candidate.mode == "agg":
        scenario = _scenario_request(
            resolved,
            system=request.system,
            isl=request.isl,
            osl=request.osl,
            concurrency=concurrency,
            tp=candidate.tp or 1,
            pp=1,
            dp=1,
            moe_tp_size=None,
            moe_ep_size=None,
            max_seq_len=request.max_seq_len,
            max_num_seqs=concurrency,
            gpu_memory_utilization=None,
            prefix_caching=True if request.prefix > 0 else None,
        )
        return scenario, 0, 0
    assert fabric is not None
    scenario = _recommend_disagg_scenario(
        resolved,
        request,
        concurrency=concurrency,
        prefill_tp=candidate.prefill_tp or 1,
        prefill_workers=candidate.prefill_workers,
        decode_tp=candidate.decode_tp or 1,
        decode_workers=candidate.decode_workers,
        fabric=fabric,
    )
    return scenario, candidate.prefill_workers, candidate.decode_workers


def _window_bounds(
    request: RecommendInput,
    resolved: _ResolvedRequest,
    *,
    include_disagg: bool,
    capacity: bool = False,
) -> tuple[int, int, int]:
    """Resolve the ``(lower, upper, hardware_max)`` GPU window."""
    hardware_max = resolved.gpus_per_node * (2 if include_disagg else 1)
    if capacity:
        # Capacity answers in replicas, so its window totals GPUs across
        # replicas instead of being capped at one node. Only one BLIS run per
        # shape is needed: that run reports the per-replica KV pool, and the
        # replica count is computed. The configured ceiling bounds the answer.
        upper = request.max_candidate_gpus or hardware_max
    else:
        upper = min(request.max_candidate_gpus or hardware_max, hardware_max)
    lower = request.min_candidate_gpus or 1
    if lower > upper:
        topology_limit = (
            "capacity replicas may span multiple nodes"
            if capacity
            else f"one node per pool ({resolved.gpus_per_node} GPUs each)"
            if include_disagg
            else f"single-node hardware limit {resolved.gpus_per_node} GPUs"
        )
        raise BlisUnsupportedRequest(
            f"Requested minimum GPU count {lower} exceeds the effective BLIS search ceiling {upper} "
            f"(configured limit {request.max_candidate_gpus}, {topology_limit})"
        )
    return lower, upper, hardware_max


#: Where each engine kind names, in the scenario's own engine block, a limit
#: ConfigIQ reports back. ``None`` means the kind exposes no such setting.
#: The second item in a pair says the engine states the inverse of the limit.
_ENGINE_DOCUMENT_FIELDS: dict[str, dict[str, tuple[str, bool] | None]] = {
    "vllm": {
        "max_model_len": ("max_model_len", False),
        "max_num_seqs": ("max_num_seqs", False),
        "max_num_batched_tokens": ("max_num_batched_tokens", False),
        "block_size": ("block_size", False),
        "gpu_memory_utilization": ("gpu_memory_utilization", False),
        "enable_prefix_caching": ("enable_prefix_caching", False),
        "kv_cache_dtype": ("kv_cache_dtype", False),
        "quantization": ("quantization", False),
    },
    "sglang": {
        "max_model_len": ("context_length", False),
        "max_num_seqs": ("max_running_requests", False),
        "max_num_batched_tokens": None,
        "block_size": None,
        "gpu_memory_utilization": ("mem_fraction_static", False),
        "enable_prefix_caching": ("disable_radix_cache", True),
        "kv_cache_dtype": ("kv_cache_dtype", False),
        "quantization": ("quantization", False),
    },
}


def _scenario_engine_field(
    engine: dict[str, Any],
    engine_kind: str,
    name: str,
) -> dict[str, Any]:
    """One limit read from the scenario's own engine block.

    A key the scenario states is ``evaluated``. A key it leaves out is
    ``backend-default`` with no value: the pinned engine applies its documented
    default, and a deployment expresses that by omitting the flag instead of
    inventing the default here. A kind with no such setting is ``not-modeled``.
    """
    specification = _ENGINE_DOCUMENT_FIELDS.get(engine_kind, {}).get(name)
    if specification is None:
        return {"value": None, "source": "not-modeled"}
    key, invert = specification
    value = engine.get(key)
    if value is None:
        return {"value": None, "source": "backend-default"}
    return {"value": (not value) if invert else value, "source": "evaluated"}


def _engine_role_payload(
    pool: dict[str, Any],
    *,
    engine_kind: str,
    replicas: int,
    max_num_seqs: tuple[int, str] | None = None,
) -> dict[str, Any]:
    """The limits one evaluated pool held, as the shared engine-section shape."""
    parallel = pool.get("parallel") if isinstance(pool.get("parallel"), dict) else {}
    engine = pool.get("engine") if isinstance(pool.get("engine"), dict) else {}
    tp = int(parallel.get("tp") or 1)
    pp = int(parallel.get("pp") or 1)
    dp = int(parallel.get("dp") or 1)
    # BLIS validates a caller's MoE widths against the pool TP and then shards
    # experts over the attention group, so an evaluated recommendation always
    # has these widths.
    expert_parallel = tp * dp if parallel.get("enable_expert_parallel") else 1

    def field(name: str) -> dict[str, Any]:
        if name == "max_num_seqs" and max_num_seqs is not None:
            return {"value": max_num_seqs[0], "source": max_num_seqs[1]}
        return _scenario_engine_field(engine, engine_kind, name)

    return {
        "replicas": {"value": replicas, "source": "evaluated"},
        "tensor_parallel_size": {"value": tp, "source": "evaluated"},
        "pipeline_parallel_size": {"value": pp, "source": "evaluated"},
        "data_parallel_size": {"value": dp, "source": "evaluated"},
        # BLIS scenarios have no context-parallel axis; the evaluated topology
        # is TP x PP x DP.
        "context_parallel_size": {"value": 1, "source": "evaluated"},
        "decode_context_parallel_size": {"value": 1, "source": "evaluated"},
        "moe_tensor_parallel_size": {"value": tp, "source": "evaluated"},
        "moe_expert_parallel_size": {"value": expert_parallel, "source": "evaluated"},
        "max_model_len": field("max_model_len"),
        "max_num_seqs": field("max_num_seqs"),
        "max_num_batched_tokens": field("max_num_batched_tokens"),
        "block_size": field("block_size"),
        "gpu_memory_utilization": field("gpu_memory_utilization"),
        "enable_prefix_caching": field("enable_prefix_caching"),
        "enable_chunked_prefill": {"value": None, "source": "not-modeled"},
        "kv_cache_dtype": field("kv_cache_dtype"),
        "quantization": field("quantization"),
    }


def _router_payload(resolved: _ResolvedRequest, scenario: ScenarioRequest) -> dict[str, Any]:
    """The router configuration this run routes with, as the deploy contract states it.

    The same resolution the scenario writer used, so the reported digest is the
    digest of the file the run read.
    """
    config = router_config(resolved.runtime, scenario_layout(scenario))
    return {
        "policy": config.policy,
        "path": config.path,
        "sha256": config.sha256,
        "version": config.router_version or None,
    }


def _engine_section_payload(
    request: RecommendInput,
    resolved: _ResolvedRequest,
    scenario: ScenarioRequest,
    engine_version: str | None,
    *,
    replicas: int = 1,
    prefill_replicas: int | None = None,
    decode_replicas: int | None = None,
    max_num_seqs: tuple[int, str] | None = None,
) -> dict[str, Any]:
    """The engine limits one recommendation run evaluated.

    The values come from the scenario document BLIS actually received, not from
    a reconstruction of the request. For a capacity answer ``max_num_seqs`` is
    supplied separately: the capacity probe runs one request, while the answer
    sizes a deployment for the caller's target concurrency.
    """
    _, deployment = build_documents(scenario)
    pools = deployment.get("pools")
    by_role = {
        str(pool.get("role")): pool
        for pool in pools
        if isinstance(pool, dict)
    } if isinstance(pools, list) else {}
    base: dict[str, Any] = {
        "model": request.model_path,
        "backend": resolved.engine_kind,
        "backend_version": engine_version,
        "router": _router_payload(resolved, scenario),
    }
    if scenario.prefill_pool is not None and scenario.decode_pool is not None:
        return {
            **base,
            "mode": "disagg",
            "prefill": _engine_role_payload(
                by_role.get("prefill", {}),
                engine_kind=resolved.engine_kind,
                replicas=prefill_replicas or 1,
            ),
            "decode": _engine_role_payload(
                by_role.get("decode", {}),
                engine_kind=resolved.engine_kind,
                replicas=decode_replicas or 1,
            ),
        }
    return {
        **base,
        "mode": "agg",
        "agg": _engine_role_payload(
            by_role.get("colocated", {}),
            engine_kind=resolved.engine_kind,
            replicas=replicas,
            max_num_seqs=max_num_seqs,
        ),
    }


def _capacity_config(
    request: RecommendInput,
    resolved: _ResolvedRequest,
    *,
    tp: int,
    replicas: int,
    target_concurrency: int,
    engine_version: str | None,
    pools: tuple[PoolMemory, ...] = (),
    engine: dict[str, Any] | None = None,
) -> dict[str, Any]:
    total_gpus = tp * replicas
    config: dict[str, Any] = {
        "total_gpus_needed": total_gpus,
        "replicas_needed": replicas,
        # One replica's GPUs is the scalable unit; total_gpus_needed is the
        # cluster total, so consumers never multiply the deployment twice.
        "num_total_gpus": tp,
        "tp": tp,
        "pp": 1,
        "dp": 1,
        "bs": target_concurrency,
        "concurrency": target_concurrency,
        "model": request.model_path,
        "system": request.system,
        "backend": request.backend,
        "backend_version": engine_version,
        "mode": "agg",
        "simulator": "blis",
        "provenance": _provenance(
            resolved, request.model_path, request.system, engine_version=engine_version
        ),
        "warnings": _model_warnings(
            resolved, model_config_provided=request.model_config_provided
        ) + [
            "BLIS capacity sizing reads the engine's KV pool and does not simulate the target concurrency."
        ],
    }
    _apply_pool_memory(config, pools, mode="agg")
    if engine is not None:
        config["engine"] = engine
    return config


def _recommend_capacity(request: RecommendInput) -> BlisRecommendation:
    """Size the fewest aggregate GPUs whose BLIS KV pool holds the target.

    BLIS reports the engine's KV pool in tokens. Capacity is that pool times
    the replicas needed for the requested sequences, never a KV byte estimate
    reconstructed from weights. The search is aggregate-only: a disaggregated
    pool holds resident sequences on its decode side, which BLIS does not
    expose as a capacity input, so the service refuses rather than inventing
    one.
    """
    if request.request_rate is not None:
        raise BlisUnsupportedRequest(
            "BLIS concurrency-capacity sizing does not accept target_request_rate"
        )
    if request.concurrency is None or request.concurrency < 1:
        raise BlisUnsupportedRequest(
            "BLIS concurrency-capacity sizing requires a positive target_concurrency"
        )
    if request.request_latency is not None or request.ttft is not None or request.tpot is not None:
        raise BlisUnsupportedRequest(
            "BLIS concurrency-capacity sizing does not apply latency targets; "
            "omit ttft, tpot, and request_latency"
        )
    if request.database_mode != "HYBRID":
        raise BlisUnsupportedRequest("BLIS does not accept the AISimulate database_mode option")
    resolved = _resolve_request(
        request.model_path, request.system, request.backend, request.backend_version
    )
    context_tokens = int(request.max_seq_len or (request.isl + request.osl))
    if context_tokens < 1:
        raise BlisUnsupportedRequest(
            "BLIS concurrency-capacity sizing requires a positive per-sequence context length"
        )
    target = int(request.concurrency)
    lower, upper, hardware_max = _window_bounds(
        request, resolved, include_disagg=False, capacity=True
    )
    # A shape narrower than the window floor can still reach it with replicas,
    # so enumerate every aggregate shape and resolve replicas per shape. The
    # floor is applied by the replica math below, not by dropping the shape.
    candidates = _recommend_candidates(
        resolved, include_disagg=False, lower=1, upper=upper
    )
    if not candidates:
        raise BlisUnsupportedRequest(
            f"No aggregate BLIS shape fits the requested {lower}-{upper} GPU window"
        )

    total_budget_seconds = min(max(request.search_budget_seconds, 1), int(_MAX_RECOMMEND_BUDGET_SECONDS))
    started = time.monotonic()
    evaluated: list[_RecommendCandidate] = []
    measured: list[tuple[_RecommendCandidate, int, tuple[PoolMemory, ...]]] = []
    execution_failures: list[BlisExecutionError] = []
    timed_out = False
    engine_version: str | None = None

    for candidate in candidates:
        remaining = total_budget_seconds - (time.monotonic() - started)
        if remaining <= 0:
            timed_out = True
            break
        scenario, prefill_instances, decode_instances = _candidate_scenario(
            resolved,
            request,
            candidate,
            # The KV pool is a property of the deployment shape, not of the
            # offered load. One request is enough to have BLIS construct and
            # report the engine's pool.
            concurrency=1,
            fabric=None,
        )
        try:
            raw = _run_scenario(
                resolved,
                scenario,
                prefix=request.prefix,
                timeout_seconds=min(_run_timeout_seconds(), remaining),
                prefill_instances=prefill_instances,
                decode_instances=decode_instances,
            )
            metrics = normalize_result(raw)
            pools = pool_memory_from_result(raw) if request.include_memory else ()
        except BlisExecutionError as exc:
            evaluated.append(candidate)
            execution_failures.append(exc)
            continue
        evaluated.append(candidate)
        if engine_version is None:
            engine_version = _reported_engine_version(raw, resolved)
        capacity_tokens = metrics.get("kv_capacity_tokens_per_replica")
        if not isinstance(capacity_tokens, (int, float)) or capacity_tokens <= 0:
            execution_failures.append(BlisExecutionError(
                "BLIS did not report engine.cluster.kv_capacity_tokens_per_replica"
            ))
            continue
        measured.append((candidate, int(capacity_tokens), pools))

    if not measured:
        if execution_failures and len(execution_failures) >= len(evaluated):
            raise execution_failures[-1]
        raise BlisUnsupportedRequest(
            "BLIS reported no KV pool within the capacity search budget"
            if timed_out
            else "BLIS did not report a KV pool for any aggregate shape in the requested window"
        )

    # Resolve each shape's replicas inside the GPU window exactly like the
    # AISimulate capacity search: the smallest deployment that holds the target,
    # and the largest deployment of each shape as the best-effort fallback.
    #
    # A shared prefix is cached once per engine. Credit it only when it is
    # shorter than the peak context; a longer one cannot reduce the space an
    # additional sequence needs.
    prefix_tokens = (
        int(request.prefix)
        if 0 < request.prefix < context_tokens
        else 0
    )
    suffix_tokens = context_tokens - prefix_tokens
    fitting: list[dict[str, Any]] = []
    best_effort: list[dict[str, Any]] = []
    minimum_gpus: int | None = None
    feasible_shapes = 0
    for candidate, capacity_tokens, pools in measured:
        tp = candidate.total_gpus
        if tp <= 0 or tp > upper:
            continue
        min_replicas = max(1, math.ceil(lower / tp))
        if tp * min_replicas > upper:
            continue
        max_replicas = upper // tp
        # A replica is a separate engine: a sequence cannot use KV space from
        # another replica. Count whole sequences per replica, then scale by the
        # replicas the target needs. A shape that cannot hold one sequence (or
        # whose smallest window deployment cannot) is not a capacity candidate.
        # The prefix is cached once, so only the suffix is charged per
        # additional sequence.
        per_replica_sequences = max(0, capacity_tokens - prefix_tokens) // suffix_tokens
        if per_replica_sequences < 1:
            continue
        feasible_shapes += 1
        single_gpus = tp * min_replicas
        if minimum_gpus is None or single_gpus < minimum_gpus:
            minimum_gpus = single_gpus
        needed_replicas = max(1, math.ceil(target / per_replica_sequences))
        first_fitting = max(min_replicas, needed_replicas)
        row = {
            "tp": tp,
            "replicas": 0,
            "capacity_tokens": 0,
            "capacity_sequences": 0,
            "pools": pools,
        }
        if first_fitting <= max_replicas:
            fitting.append({
                **row,
                "replicas": first_fitting,
                "capacity_tokens": capacity_tokens * first_fitting,
                "capacity_sequences": per_replica_sequences * first_fitting,
            })
        if max_replicas >= min_replicas:
            best_effort.append({
                **row,
                "replicas": max_replicas,
                "capacity_tokens": capacity_tokens * max_replicas,
                "capacity_sequences": per_replica_sequences * max_replicas,
            })

    if minimum_gpus is None:
        raise BlisUnsupportedRequest(
            f"BLIS found no aggregate configuration that holds one {context_tokens}-token "
            f"sequence within {lower}-{upper} GPUs"
        )

    if fitting:
        winner = min(
            fitting,
            key=lambda row: (
                row["tp"] * row["replicas"],
                -row["capacity_sequences"],
                row["tp"],
                row["replicas"],
            ),
        )
    else:
        winner = max(
            best_effort,
            key=lambda row: (
                row["capacity_sequences"],
                -row["tp"] * row["replicas"],
                row["tp"],
            ),
        )

    fits = winner["capacity_sequences"] >= target
    capacity = BlisCapacityOutcome(
        target_concurrency=target,
        context_per_sequence_tokens=context_tokens,
        shared_prefix_tokens=prefix_tokens,
        capacity_tokens=winner["capacity_tokens"],
        capacity_sequences=winner["capacity_sequences"],
        fits=fits,
        shortfall_sequences=None if fits else max(0, target - winner["capacity_sequences"]),
        # Tokens belonging to the sequences that do not fit. With a shared
        # prefix, each missing sequence needs only its suffix. The aggregate
        # pool can be larger than `target * context_tokens` while still not
        # holding whole sequences, because unused KV in one replica cannot
        # serve a sequence on another.
        shortfall_tokens=(
            None
            if fits
            else max(0, target - winner["capacity_sequences"]) * suffix_tokens
        ),
        minimum_gpus=minimum_gpus,
        # With attention DP=1 the aggregate pool BLIS reports is the replica's
        # whole KV capacity, so the per-rank figure equals the per-replica one.
        per_rank_tokens=winner["capacity_tokens"] // winner["replicas"],
        replicas=winner["replicas"],
        attention_dp=1,
        evaluated_shapes=len(evaluated),
        feasible_shapes=feasible_shapes,
        # The enumeration only counts as exhaustive when every shape ran and
        # reported a pool; a timeout or failed run leaves the minimum unknown.
        exhaustive=not timed_out and not execution_failures,
        performance_available=False,
        performance_unavailable_reason=(
            "BLIS capacity sizing reads the engine's KV pool; it does not simulate "
            "the target concurrency."
        ),
        mode="agg",
        simulator="blis",
    )
    summary = _search_summary(
        request,
        candidates,
        evaluated,
        False,
        hardware_max,
        upper,
        total_budget_seconds,
        timed_out,
    )
    summary["strategy"] = "aggregate_tp_capacity"
    engine_payload: dict[str, Any] | None = None
    if request.include_engine:
        # The capacity probe ran one request per shape. Rebuild the winning
        # shape and state the limits the capacity answer deploys: the caller's
        # target concurrency is the deployment's admission cap, split across
        # replicas, and the window is the per-sequence context this answer was
        # sized for. The probe's KV pool does not depend on the declared
        # window, and declaring the model's native window instead could exceed
        # what one replica holds and fail at startup.
        winner_candidate = _RecommendCandidate(
            mode="agg", total_gpus=winner["tp"], tp=winner["tp"]
        )
        winner_scenario, _, _ = _candidate_scenario(
            resolved,
            replace(request, max_seq_len=context_tokens),
            winner_candidate,
            concurrency=1,
            fabric=None,
        )
        engine_payload = _engine_section_payload(
            request,
            resolved,
            winner_scenario,
            engine_version,
            replicas=winner["replicas"],
            max_num_seqs=(max(1, math.ceil(target / winner["replicas"])), "requested"),
        )
    # Capacity bounds total GPUs across replicas; `hardware_max_gpus` is the
    # node width one replica can use.
    return BlisRecommendation(
        configs=[_capacity_config(
            request,
            resolved,
            tp=winner["tp"],
            replicas=winner["replicas"],
            target_concurrency=target,
            engine_version=engine_version,
            pools=winner["pools"],
            engine=engine_payload,
        )],
        search_summary=summary,
        provenance=_provenance(
            resolved, request.model_path, request.system, engine_version=engine_version
        ),
        capacity=capacity,
    )


#: Load levels a BLIS Pareto sweep evaluates for every topology. BLIS drives
#: closed-loop concurrency, so these are the sweep's load points; the service
#: enumerates the grid rather than sampling it.
_PARETO_CONCURRENCY_LEVELS = (1, 2, 4, 8, 16, 32, 64)


def _pareto_concurrency_levels() -> list[int]:
    raw = os.environ.get("BLIS_PARETO_CONCURRENCY_LEVELS")
    if raw:
        values = sorted({
            int(part)
            for part in raw.split(",")
            if part.strip().isdigit() and int(part) > 0
        })
        if values:
            return values[:12]
    return list(_PARETO_CONCURRENCY_LEVELS)


def _pareto_candidate_id(
    candidate: _RecommendCandidate,
    topology: dict[str, Any],
    concurrency: int,
) -> str:
    """Name a row with the shared grammar, from its own topology.

    Uniqueness needs no assigner here: the grid enumerates each shape once per
    load, so the segments cannot repeat within one sweep.
    """
    return candidate_id(topology, concurrency)


def _pareto_topology(candidate: _RecommendCandidate, fabric: str | None) -> dict[str, Any]:
    if candidate.mode == "agg":
        return {
            "deployment_mode": "agg",
            "tp": candidate.tp or 1,
            "pp": 1,
            "attention_dp": 1,
            "replicas": 1,
        }
    return {
        "deployment_mode": "disagg",
        "prefill_tp": candidate.prefill_tp or 1,
        "prefill_pp": 1,
        "prefill_attention_dp": 1,
        "prefill_replicas": candidate.prefill_workers,
        "decode_tp": candidate.decode_tp or 1,
        "decode_pp": 1,
        "decode_attention_dp": 1,
        "decode_replicas": candidate.decode_workers,
        "fabric": fabric,
    }


def _pareto_metrics(metrics: dict[str, Any], concurrency: int) -> dict[str, float | None]:
    def number(name: str) -> float | None:
        value = metrics.get(name)
        return float(value) if isinstance(value, (int, float)) else None

    return {
        "ttft_ms": number("ttft_mean_ms"),
        "tpot_ms": number("itl_mean_ms"),
        "request_latency_ms": number("e2e_mean_ms"),
        "tokens_per_second": number("tokens_per_sec"),
        "concurrency": float(concurrency),
    }


def _pareto_config(
    request: RecommendInput,
    resolved: _ResolvedRequest,
    candidate: _RecommendCandidate,
    *,
    concurrency: int,
    metrics: dict[str, float | None],
    engine_version: str | None,
    fabric: str | None,
    pools: tuple[PoolMemory, ...] = (),
) -> dict[str, Any]:
    ttft = metrics.get("ttft_ms")
    tpot = metrics.get("tpot_ms")
    e2e = metrics.get("request_latency_ms")
    tokens_per_second = metrics.get("tokens_per_second")
    total_gpus = candidate.total_gpus
    config: dict[str, Any] = {
        "total_gpus_needed": total_gpus,
        "replicas_needed": 1,
        "num_total_gpus": total_gpus,
        "bs": concurrency,
        "ttft": ttft,
        "tpot": tpot,
        "request_latency": e2e,
        "tokens_per_second": tokens_per_second,
        "tokens_per_second_per_gpu": (
            tokens_per_second / total_gpus
            if isinstance(tokens_per_second, (int, float)) and total_gpus > 0
            else None
        ),
        "tokens_per_second_per_user": (
            tokens_per_second / concurrency
            if isinstance(tokens_per_second, (int, float)) and concurrency > 0
            else None
        ),
        "concurrency": concurrency,
        "model": request.model_path,
        "system": request.system,
        "backend": request.backend,
        "backend_version": engine_version,
        "mode": candidate.mode,
        "simulator": "blis",
        "provenance": _provenance(
            resolved, request.model_path, request.system, engine_version=engine_version
        ),
        "warnings": _model_warnings(
            resolved, model_config_provided=request.model_config_provided
        ),
    }
    if candidate.mode == "agg":
        config.update({"tp": candidate.tp, "pp": 1, "dp": 1})
    else:
        config.update({
            # The resolved fabric is a topology assumption, so the config names
            # it as the demand and latency paths do.
            "fabric": fabric,
            "prefill_config": {
                "tp": candidate.prefill_tp,
                "pp": 1,
                "dp": 1,
                "num_workers": candidate.prefill_workers,
                "batch_size": concurrency,
                "backend_version": engine_version,
            },
            "decode_config": {
                "tp": candidate.decode_tp,
                "pp": 1,
                "dp": 1,
                "num_workers": candidate.decode_workers,
                "batch_size": concurrency,
                "backend_version": engine_version,
            },
        })
    _apply_pool_memory(config, pools, mode=candidate.mode)
    return config


def _pareto_frontier(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Non-dominated rows for (throughput per user, throughput per GPU)."""
    frontier: list[dict[str, Any]] = []
    for row in rows:
        objectives = row["candidate"].get("objectives") or {}
        user = objectives.get("throughput_per_user")
        gpu = objectives.get("throughput_per_gpu")
        if not isinstance(user, (int, float)) or not isinstance(gpu, (int, float)):
            continue
        dominated = False
        for other in rows:
            if other is row:
                continue
            other_objectives = other["candidate"].get("objectives") or {}
            other_user = other_objectives.get("throughput_per_user")
            other_gpu = other_objectives.get("throughput_per_gpu")
            if not isinstance(other_user, (int, float)) or not isinstance(other_gpu, (int, float)):
                continue
            if (
                other_user >= user
                and other_gpu >= gpu
                and (other_user > user or other_gpu > gpu)
            ):
                dominated = True
                break
        if not dominated:
            frontier.append(row)
    return frontier


@dataclass(frozen=True)
class _ParetoOutcome:
    """One evaluated point of a Pareto sweep: its ledger row and what built it."""

    row: dict[str, Any]
    #: The BLIS Result the row was measured from, absent for a failed run.
    result: dict[str, Any] | None = None
    engine_version: str | None = None
    #: The replay artifact of the run, recorded by the caller in plan order.
    capture: dict[str, Any] | None = None
    #: How far over its latency bound the point is (1.0 is exactly at it), or
    #: 0.0 when it is not bounded or did not miss.
    sla_overshoot: float = 0.0

    @property
    def objectives(self) -> tuple[float, float] | None:
        objectives = self.row["candidate"].get("objectives")
        if not objectives:
            return None
        return objectives["throughput_per_user"], objectives["throughput_per_gpu"]

    @property
    def ends_ladder(self) -> bool:
        """Whether the point misses its latency bound clearly enough that no higher load can pass."""
        return (
            self.row["candidate"].get("reason_category") == "latency_sla"
            and self.sla_overshoot >= LADDER_STOP_MARGIN
        )


def _sla_overshoot(request: RecommendInput, metrics: dict[str, float | None]) -> float:
    """The largest ratio of a latency to the bound the request set on it."""
    if request.request_latency is not None:
        pairs = [(metrics.get("request_latency_ms"), request.request_latency)]
    else:
        pairs = [(metrics.get("ttft_ms"), request.ttft), (metrics.get("tpot_ms"), request.tpot)]
    ratios = [
        measured / bound
        for measured, bound in pairs
        if isinstance(measured, (int, float)) and isinstance(bound, (int, float)) and bound > 0
    ]
    return max(ratios, default=0.0)


def _pareto_budget_cap_seconds() -> int:
    return positive_int_env("BLIS_PARETO_BUDGET_SECONDS", _DEFAULT_PARETO_BUDGET_SECONDS)


def _pareto_screen_tolerance() -> float | None:
    """The margin a topology must be beaten by to skip its other loads.

    None turns screening off, so every topology that can be busy runs every
    load. A deployment with the CPU to spare uses that for the exhaustive grid.
    """
    if os.environ.get("BLIS_PARETO_SCREENING", "on").strip().lower() in {"off", "false", "0", "no"}:
        return None
    raw = os.environ.get("BLIS_PARETO_SCREEN_TOLERANCE", "").strip()
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_SCREEN_TOLERANCE
    return value if value >= 0 else DEFAULT_SCREEN_TOLERANCE


def _pareto_failure_row(
    candidate: _RecommendCandidate,
    candidate_id: str,
    topology: dict[str, Any],
    *,
    status: str,
    reason: str,
) -> dict[str, Any]:
    """A ledger row for a run that produced no Result."""
    return {
        "candidate": {
            "candidate_id": candidate_id,
            "status": status,
            "reason_category": reason,
            "mode": candidate.mode,
            "topology": topology,
            "used_gpus": candidate.total_gpus,
            "metrics": {},
            "objectives": None,
            "transfer_delay_modeled": candidate.mode == "disagg",
            "provenance_sources": ["blis"],
            "simulator": "blis",
        },
        "config": None,
    }


def _pareto_row(
    request: RecommendInput,
    resolved: _ResolvedRequest,
    candidate: _RecommendCandidate,
    *,
    candidate_id: str,
    topology: dict[str, Any],
    concurrency: int,
    scenario: ScenarioRequest,
    raw: dict[str, Any],
    pools: tuple[PoolMemory, ...],
    engine_version: str | None,
    fabric: str | None,
) -> dict[str, Any]:
    """The ledger row for one measured point."""
    metrics = _pareto_metrics(raw, concurrency)
    ttft = metrics["ttft_ms"]
    tpot = metrics["tpot_ms"]
    e2e = metrics["request_latency_ms"]
    tokens_per_second = metrics["tokens_per_second"]
    completed = raw.get("completed_requests")
    dropped = raw.get("dropped_unservable", 0)
    dropped = dropped if isinstance(dropped, (int, float)) else 0
    status = "feasible"
    reason: str | None = None
    if not isinstance(completed, (int, float)) or completed <= 0:
        status, reason = "infeasible", "no_completed_requests"
    elif dropped > 0:
        status, reason = "infeasible", "dropped_unservable"
    elif not isinstance(tokens_per_second, (int, float)) or tokens_per_second <= 0:
        status, reason = "infeasible", "no_throughput"
    elif request.strict_sla:
        if request.request_latency is not None:
            if not isinstance(e2e, (int, float)) or e2e > request.request_latency:
                status, reason = "infeasible", "latency_sla"
        elif (
            request.ttft is None
            or request.tpot is None
            or not isinstance(ttft, (int, float))
            or not isinstance(tpot, (int, float))
            or ttft > request.ttft
            or tpot > request.tpot
        ):
            status, reason = "infeasible", "latency_sla"

    objectives: dict[str, float] | None = None
    if status == "feasible" and isinstance(tokens_per_second, (int, float)):
        objectives = {
            "throughput_per_user": tokens_per_second / concurrency,
            "throughput_per_gpu": tokens_per_second / candidate.total_gpus,
        }
    engine_payload = (
        _engine_section_payload(
            request,
            resolved,
            scenario,
            engine_version,
            replicas=1,
            prefill_replicas=(candidate.prefill_workers if candidate.mode != "agg" else None),
            decode_replicas=(candidate.decode_workers if candidate.mode != "agg" else None),
        )
        if request.include_engine and objectives is not None
        else None
    )
    config = (
        _pareto_config(
            request,
            resolved,
            candidate,
            concurrency=concurrency,
            metrics=metrics,
            engine_version=engine_version,
            fabric=fabric,
            pools=pools,
        )
        if objectives is not None
        else None
    )
    if config is not None and engine_payload is not None:
        config["engine"] = engine_payload
    return {
        "candidate": {
            "candidate_id": candidate_id,
            "status": status,
            "reason_category": reason,
            "mode": candidate.mode,
            "topology": topology,
            "used_gpus": candidate.total_gpus,
            "metrics": metrics,
            "objectives": objectives,
            "transfer_delay_modeled": candidate.mode == "disagg",
            "provenance_sources": ["blis"],
            "simulator": "blis",
            "engine": engine_payload,
        },
        "config": config,
    }


def _recommend_pareto(request: RecommendInput) -> BlisRecommendation:
    """Enumerate topology/load candidates and return BLIS's efficiency frontier.

    BLIS has no Pareto command, so the service runs the bounded candidate grid
    itself and computes the non-dominated set over throughput per user and
    throughput per GPU. The frontier is therefore the simulator's own measured
    output, not a client-side re-derivation.
    """
    if request.request_rate is not None:
        raise BlisUnsupportedRequest(
            "BLIS Pareto sweeps drive their own closed-loop load; "
            "target_request_rate is not accepted"
        )
    if request.concurrency is not None:
        raise BlisUnsupportedRequest(
            "BLIS Pareto sweeps drive their own load; target_concurrency is not accepted"
        )
    if request.database_mode != "HYBRID":
        raise BlisUnsupportedRequest("BLIS does not accept the AISimulate database_mode option")
    resolved = _resolve_request(
        request.model_path, request.system, request.backend, request.backend_version
    )
    # Resolve a named fabric even though a Pareto sweep is the one path that
    # always searches P/D: a caller's topology assumption must be valid before
    # the sweep reports a frontier built from it.
    fabric = resolved.catalog.resolve_network(request.fabric) if request.fabric else None
    # Only an engine that models both P/D roles can serve a disaggregated pool.
    include_disagg = fabric is not None and resolved.supports_roles(("prefill", "decode"))
    lower, upper, hardware_max = _window_bounds(
        request, resolved, include_disagg=include_disagg and fabric is not None
    )
    candidates = _recommend_candidates(
        resolved,
        include_disagg=include_disagg and fabric is not None,
        lower=lower,
        upper=upper,
    )
    levels = _pareto_concurrency_levels()
    if not candidates:
        raise BlisUnsupportedRequest(
            f"No BLIS topology fits the requested {lower}-{upper} GPU window"
        )

    total_budget_seconds = min(
        max(request.search_budget_seconds, 1),
        int(_MAX_RECOMMEND_BUDGET_SECONDS),
        _pareto_budget_cap_seconds(),
    )
    started = time.monotonic()
    hard_deadline = started + total_budget_seconds
    # The decision-stage prediction is optional and runs on the same Results, so
    # the search leaves it a share of the budget instead of spending all of it.
    search_deadline = started + total_budget_seconds * (1.0 - RESERVE_FRACTION)
    parallelism = bounded_parallelism(
        positive_int_env("BLIS_PARETO_PARALLELISM", _DEFAULT_PARETO_PARALLELISM),
        bytes_per_run=positive_int_env("BLIS_RUN_PEAK_BYTES", _DEFAULT_RUN_PEAK_BYTES),
    )
    max_runs = positive_int_env("BLIS_PARETO_MAX_RUNS", _DEFAULT_PARETO_MAX_RUNS)
    tolerance = _pareto_screen_tolerance()
    slots = run_slots(parallelism)
    recording = active_recorder() is not None

    workers = [
        (1,) if candidate.mode == "agg" else (candidate.prefill_workers, candidate.decode_workers)
        for candidate in candidates
    ]
    grid_size = len(candidates) * len(levels)
    runnable = [
        [not is_idle(workers[index], level) for level in levels]
        for index in range(len(candidates))
    ]
    skipped_idle = grid_size - sum(flag for row in runnable for flag in row)

    outcomes: dict[tuple[int, int], _ParetoOutcome] = {}
    budget_stopped = False

    def evaluate(index: int, level_index: int) -> _ParetoOutcome | None:
        """Run one point, or None when the search time is already spent."""
        nonlocal budget_stopped
        candidate = candidates[index]
        concurrency = levels[level_index]
        topology = _pareto_topology(candidate, fabric)
        candidate_id = _pareto_candidate_id(candidate, topology, concurrency)
        captured: list[dict[str, Any]] = []
        with slots:
            # A slot can be a long wait behind another sweep.
            if time.monotonic() >= search_deadline:
                budget_stopped = True
                return None
            scenario, prefill_instances, decode_instances = _candidate_scenario(
                resolved, request, candidate, concurrency=concurrency, fabric=fabric,
            )
            remaining = max(hard_deadline - time.monotonic(), 0.001)
            try:
                result = _run_scenario(
                    resolved,
                    scenario,
                    prefix=request.prefix,
                    timeout_seconds=min(_run_timeout_seconds(), remaining),
                    prefill_instances=prefill_instances,
                    decode_instances=decode_instances,
                    num_requests=concurrency,
                    candidate_id=candidate_id,
                    capture_sink=captured.append if recording else None,
                )
            except BlisTimeoutError:
                # The artifact is captured before the run starts, so a debug
                # request keeps the command of the run that needs diagnosing.
                if remaining < _run_timeout_seconds():
                    # The search budget cut this run short, not its own limit,
                    # so the sweep stopped on time and the frontier may lack it.
                    budget_stopped = True
                return _ParetoOutcome(
                    row=_pareto_failure_row(candidate, candidate_id, topology, status="timed_out", reason="timeout"),
                    capture=captured[0] if captured else None,
                )
            except BlisExecutionError:
                return _ParetoOutcome(
                    row=_pareto_failure_row(candidate, candidate_id, topology, status="failed", reason="execution_error"),
                    capture=captured[0] if captured else None,
                )
        raw = normalize_result(result)
        pools = pool_memory_from_result(result) if request.include_memory else ()
        version = _reported_engine_version(result, resolved)
        row = _pareto_row(
            request,
            resolved,
            candidate,
            candidate_id=candidate_id,
            topology=topology,
            concurrency=concurrency,
            scenario=scenario,
            raw=raw,
            pools=pools,
            engine_version=version,
            fabric=fabric,
        )
        overshoot = (
            _sla_overshoot(request, row["candidate"]["metrics"])
            if row["candidate"]["reason_category"] == "latency_sla"
            else 0.0
        )
        return _ParetoOutcome(
            row=row,
            result=result,
            engine_version=version,
            capture=captured[0] if captured else None,
            sla_overshoot=overshoot,
        )

    def run_tasks(tasks: list[Callable[[], list[tuple[tuple[int, int], _ParetoOutcome | None]]]]) -> None:
        """Run tasks on the sweep's worker threads and keep their outcomes."""
        if not tasks:
            return
        with ThreadPoolExecutor(max_workers=parallelism, thread_name_prefix="blis-pareto") as pool:
            futures = [pool.submit(task) for task in tasks]
            try:
                for future in futures:
                    for key, outcome in future.result():
                        if outcome is not None:
                            outcomes[key] = outcome
            except BaseException:
                pool.shutdown(wait=False, cancel_futures=True)
                raise

    def single(index: int, level_index: int):
        return lambda: [((index, level_index), evaluate(index, level_index))]

    # Phase A: every topology that can be busy, at the anchor loads.
    anchors = anchor_indices(len(levels))
    first_phase = [
        (index, level_index)
        for level_index in anchors
        for index in range(len(candidates))
        if runnable[index][level_index]
    ][:max_runs]
    run_tasks([single(index, level_index) for index, level_index in first_phase])

    # Phase B: the remaining loads, for the topologies the anchors keep.
    refine_levels = [level_index for level_index in range(len(levels)) if level_index not in anchors]
    kept: set[int] = set(range(len(candidates)))
    if refine_levels:
        measured: dict[int, list[tuple[float, float]]] = {}
        for index in range(len(candidates)):
            ran = [outcomes[(index, level_index)] for level_index in anchors if (index, level_index) in outcomes]
            if ran:
                measured[index] = [point for outcome in ran if (point := outcome.objectives) is not None]
        order = (
            sorted(measured)
            if tolerance is None
            else screen_topologies(measured, tolerance=tolerance)
        )
        kept = set(order) | {index for index in range(len(candidates)) if index not in measured}
        order += [index for index in range(len(candidates)) if index not in measured]

        def sla_ceiling(index: int) -> int:
            """The lowest load that already missed the SLA; nothing above it runs."""
            if not request.strict_sla:
                return len(levels)
            missed = [
                level_index
                for level_index in range(len(levels))
                if (index, level_index) in outcomes and outcomes[(index, level_index)].ends_ladder
            ]
            return min(missed) if missed else len(levels)

        budget_left = max_runs - len(outcomes)
        ladders: list[tuple[int, list[int]]] = []
        for index in order:
            rungs = [
                level_index
                for level_index in refine_levels
                if runnable[index][level_index]
                and (index, level_index) not in outcomes
                and level_index < sla_ceiling(index)
            ]
            if not rungs:
                continue
            if len(rungs) > budget_left:
                # Screening kept this topology; the run cap is what stops it,
                # so its points are counted as unrun, not as screened out.
                continue
            budget_left -= len(rungs)
            ladders.append((index, rungs))

        def ladder(index: int, rungs: list[int]):
            def run() -> list[tuple[tuple[int, int], _ParetoOutcome | None]]:
                done: list[tuple[tuple[int, int], _ParetoOutcome | None]] = []
                for level_index in rungs:
                    outcome = evaluate(index, level_index)
                    done.append(((index, level_index), outcome))
                    if outcome is None or (request.strict_sla and outcome.ends_ladder):
                        break
                return done
            return run

        run_tasks([ladder(index, rungs) for index, rungs in ladders])

    if not outcomes:
        raise BlisUnsupportedRequest(
            "BLIS did not evaluate any Pareto candidate within the search budget"
        )

    # The ledger keeps the grid's own order (load, then topology), whatever
    # order the workers finished in, so the same request returns the same rows.
    order_keys = sorted(outcomes, key=lambda key: (key[1], key[0]))
    ledger = [outcomes[key].row for key in order_keys]
    evaluated = [candidates[index] for index, _ in order_keys]
    front_results = [
        (outcomes[key].row["candidate"]["candidate_id"], outcomes[key].result)
        for key in order_keys
        if outcomes[key].result is not None
    ]
    engine_version = next(
        (outcomes[key].engine_version for key in order_keys if outcomes[key].engine_version),
        None,
    )
    if recording:
        for key in order_keys:
            capture = outcomes[key].capture
            if capture is not None:
                capture_blis_run(**capture)

    # What the plan chose not to run, by reason.
    skipped_sla = skipped_screened = skipped_unrun = 0
    for index in range(len(candidates)):
        ceiling = len(levels)
        if request.strict_sla:
            missed = [li for li in range(len(levels)) if (index, li) in outcomes and outcomes[(index, li)].ends_ladder]
            ceiling = min(missed) if missed else len(levels)
        for level_index in range(len(levels)):
            if not runnable[index][level_index] or (index, level_index) in outcomes:
                continue
            if level_index > ceiling:
                skipped_sla += 1
            elif index not in kept and level_index not in anchors:
                skipped_screened += 1
            else:
                skipped_unrun += 1

    feasible_rows = [
        row
        for row in ledger
        if row["candidate"]["status"] == "feasible" and row["candidate"]["objectives"] is not None
    ]
    frontier_rows = _pareto_frontier(feasible_rows)
    frontier_rows.sort(key=lambda row: (
        -(row["candidate"]["objectives"] or {}).get("throughput_per_user", 0.0),
        -(row["candidate"]["objectives"] or {}).get("throughput_per_gpu", 0.0),
    ))
    top_rows = sorted(
        feasible_rows,
        key=lambda row: (
            -(row["candidate"]["objectives"] or {}).get("throughput_per_gpu", 0.0),
            -(row["candidate"]["objectives"] or {}).get("throughput_per_user", 0.0),
        ),
    )[:request.top_n]
    summary = _search_summary(
        request,
        candidates,
        evaluated,
        include_disagg and fabric is not None,
        hardware_max,
        upper,
        total_budget_seconds,
        budget_stopped,
    )
    summary["strategy"] = "anchored_screening"
    summary["candidate_configurations"] = grid_size
    summary["max_candidates"] = grid_size
    summary["evaluated_configurations"] = len(ledger)
    summary["skipped_idle_workers"] = skipped_idle
    summary["skipped_sla_ladder"] = skipped_sla
    summary["skipped_screened"] = skipped_screened
    summary["skipped_unrun"] = skipped_unrun
    summary["anchor_concurrency"] = [levels[index] for index in anchors]
    summary["screen_tolerance"] = tolerance
    summary["parallelism"] = parallelism
    # The prediction is optional, so it may only spend what remains of the
    # search budget. Spending its own default timeout after the search would
    # push a completed measured frontier past the caller's deadline.
    front_budget_seconds = hard_deadline - time.monotonic()
    front = build_front(
        resolved.runtime,
        front_results,
        isl=request.isl,
        osl=request.osl,
        timeout_seconds=max(0.0, front_budget_seconds),
    )
    return BlisRecommendation(
        configs=[row["config"] for row in top_rows if row["config"] is not None],
        search_summary=summary,
        provenance=_provenance(
            resolved, request.model_path, request.system, engine_version=engine_version
        ),
        candidates=[row["candidate"] for row in ledger],
        views={
            "pareto_front": [
                row["candidate"]["candidate_id"] for row in frontier_rows
            ],
            "top_n": [row["candidate"]["candidate_id"] for row in top_rows],
        },
        front=front,
    )


def recommend(request: RecommendInput) -> BlisRecommendation:
    if request.capacity:
        return _recommend_capacity(request)
    if request.pareto:
        return _recommend_pareto(request)
    demand = request.demand
    if request.request_rate is not None and not demand:
        raise BlisUnsupportedRequest(
            "BLIS recommendation currently searches concurrency workloads; choose a target concurrency "
            "or select AISimulate for request-rate search"
        )
    if demand:
        if request.request_rate is None or request.request_rate <= 0:
            raise BlisUnsupportedRequest("BLIS throughput-demand sizing requires a positive request rate")
        if request.concurrency is not None:
            raise BlisUnsupportedRequest(
                "BLIS throughput-demand sizing derives load from the request rate; "
                "target_concurrency is not accepted"
            )
        if request.request_latency is not None or request.ttft is not None or request.tpot is not None:
            raise BlisUnsupportedRequest(
                "BLIS throughput-demand sizing does not apply latency targets; "
                "omit ttft, tpot, and request_latency"
            )
    if request.database_mode != "HYBRID":
        raise BlisUnsupportedRequest("BLIS does not accept the AISimulate database_mode option")
    resolved = _resolve_request(request.model_path, request.system, request.backend, request.backend_version)
    # A named fabric is a topology assumption, so resolve it before deciding
    # whether this run searches P/D: an unknown fabric must fail rather than be
    # ignored because the search happens to be aggregate-only.
    fabric = resolved.catalog.resolve_network(request.fabric) if request.fabric else None
    # A P/D run transfers KV between pools, and BLIS prices that transfer
    # through a named fabric. An aggregated serving mode asks for an
    # aggregate-only search even when a fabric is present. Pareto does not use
    # this path.
    include_disagg = (
        fabric is not None
        and request.mode != "agg"
        and resolved.supports_roles(("prefill", "decode"))
    )
    if request.mode == "disagg" and not include_disagg:
        # The caller asked for P/D and the selected engine cannot serve it. An
        # aggregate answer would be a substitution the caller did not ask for.
        _require_roles(resolved, ("prefill", "decode"), topology="disaggregated")
    lower, upper, hardware_max = _window_bounds(
        request, resolved, include_disagg=include_disagg
    )

    demand_requests = 0
    concurrency: int | None = None
    if demand:
        _, demand_requests = _demand_slice(float(request.request_rate))
        # The scheduler admission cap is the run's whole request slice, so it
        # never limits admission below what the open-loop generator can inject.
        # This is a run bound, not a claim about the production engine's cap.
        concurrency = demand_requests
    else:
        concurrency = request.concurrency or 1
    assert concurrency is not None

    candidates = _recommend_candidates(
        resolved,
        include_disagg=include_disagg and fabric is not None,
        lower=lower,
        upper=upper,
    )

    total_budget_seconds = min(max(request.search_budget_seconds, 1), int(_MAX_RECOMMEND_BUDGET_SECONDS))
    started = time.monotonic()
    evaluated: list[_RecommendCandidate] = []
    feasible: list[dict[str, Any]] = []
    demand_measured: list[dict[str, Any]] = []
    timed_out = False
    execution_failures: list[BlisExecutionError] = []
    engine_version: str | None = None
    unservable = 0
    no_metrics = 0
    unservable_scenario: ScenarioRequest | None = None
    previous_gpu_count: int | None = None

    for candidate in candidates:
        # A demand search keeps every candidate at the same GPU count together
        # so its highest-rate/lowest-latency tie-break stays exact, then stops
        # at the first group that satisfied the rate: later groups are larger,
        # and selection prefers the fewest GPUs. Aggregate-only demand searches
        # keep measuring every candidate.
        #
        # Decide at the group boundary rather than only after a successful
        # candidate: a group whose final candidate failed or produced no
        # measurement `continue`s before the next boundary, and the next,
        # larger group must still not run once the smaller one already answered.
        if previous_gpu_count is not None and candidate.total_gpus > previous_gpu_count:
            if not demand and len(feasible) >= request.top_n:
                break
            if demand and include_disagg and any(entry["met"] for entry in demand_measured):
                break
        previous_gpu_count = candidate.total_gpus
        remaining = total_budget_seconds - (time.monotonic() - started)
        if remaining <= 0:
            timed_out = True
            break
        timeout = min(_run_timeout_seconds(), remaining)
        scenario, prefill_instances, decode_instances = _candidate_scenario(
            resolved,
            request,
            candidate,
            concurrency=concurrency,
            fabric=fabric,
        )
        try:
            result = _run_scenario(
                resolved,
                scenario,
                prefix=request.prefix,
                timeout_seconds=timeout,
                prefill_instances=prefill_instances,
                decode_instances=decode_instances,
                rate=request.request_rate if demand else None,
                num_requests=demand_requests if demand else None,
            )
            metrics = normalize_result(result)
            pools = pool_memory_from_result(result) if request.include_memory else ()
            if engine_version is None:
                engine_version = _reported_engine_version(result, resolved)
        except BlisExecutionError as exc:
            evaluated.append(candidate)
            execution_failures.append(exc)
            continue
        evaluated.append(candidate)
        completed = metrics.get("completed_requests")
        dropped = metrics.get("dropped_unservable", 0)
        dropped = dropped if isinstance(dropped, (int, float)) else 0
        if not isinstance(completed, (int, float)) or completed <= 0:
            if dropped > 0:
                unservable += 1
                unservable_scenario = unservable_scenario or scenario
            continue
        # A closed-loop recommendation treats a dropped request as a failed
        # candidate. Demand runs keep measuring it so the shortfall can be
        # reported, but a drop still fails demand compliance below.
        if dropped and not demand:
            unservable += 1
            unservable_scenario = unservable_scenario or scenario
            continue
        ttft = metrics.get("ttft_mean_ms")
        itl = metrics.get("itl_mean_ms")
        e2e = metrics.get("e2e_mean_ms")
        if not all(isinstance(value, (int, float)) for value in (ttft, itl, e2e)):
            no_metrics += 1
            continue
        if not demand:
            if request.request_latency is not None:
                if e2e > request.request_latency:
                    continue
            elif (
                request.ttft is None
                or request.tpot is None
                or ttft > request.ttft
                or itl > request.tpot
            ):
                continue

        tokens_per_second = metrics.get("tokens_per_sec")
        request_tpot = metrics.get("request_tpot_ms")
        decode_tpot = request_tpot if demand and request_tpot is not None else itl
        reported_tpot = (
            (float(ttft) + float(decode_tpot) * (request.osl - 1)) / request.osl
            if request.inclusive_tpot and request.osl > 0
            else float(decode_tpot)
        )
        # Demand runs measure request throughput. BLIS reports it directly;
        # fall back to output tokens per second divided by the fixed OSL.
        achieved_rps: float | None = None
        window_seconds: float | None = None
        replay = None
        per_user = None
        demand_met = False
        if demand:
            responded = metrics.get("responses_per_sec")
            if isinstance(responded, (int, float)) and float(responded) > 0:
                measured_rps = float(responded)
            elif isinstance(tokens_per_second, (int, float)) and request.osl > 0:
                measured_rps = float(tokens_per_second) / request.osl
            else:
                measured_rps = None
            duration = metrics.get("vllm_estimated_duration_s")
            duration_s = (
                float(duration)
                if isinstance(duration, (int, float)) and float(duration) > 0
                else None
            )
            if duration_s is not None:
                # BLIS times a run to its last completion, so the measured
                # window appends one response latency to the offered traffic.
                # Removing one mean latency estimates the arrival window; without
                # that, every candidate with a non-zero latency looks short of
                # the target it actually sustained.
                arrival_s = duration_s - float(e2e) / 1000.0
                if arrival_s > 0:
                    window_seconds = arrival_s
                    achieved_rps = float(completed) / arrival_s
                else:
                    window_seconds = duration_s
                    achieved_rps = measured_rps
            elif measured_rps is not None and measured_rps > 0:
                window_seconds = float(completed) / measured_rps
                achieved_rps = measured_rps
            else:
                achieved_rps = measured_rps
            replay = demand_replay_metrics(
                duration_s=duration_s,
                completed=float(completed),
                mean_latency_ms=float(e2e),
                engine_in_flight=metrics.get("engine_in_flight"),
            )
            per_user = metrics.get("mean_decode_tok_s_per_request")
            if per_user is None and request_tpot is not None and request_tpot > 0:
                per_user = 1000.0 / request_tpot
            target_rps = float(request.request_rate or 0.0)
            # A compliant run must sustain the offered rate over the arrival
            # window and actually serve every request it generated; a dropped
            # request is not service.
            demand_met = (
                achieved_rps is not None
                and achieved_rps * (1 + 1e-3) >= target_rps
                and dropped == 0
                and completed >= demand_requests
            )
        observed_concurrency = concurrency
        if replay is not None:
            observed_concurrency = round(replay.concurrency) if replay.concurrency is not None else None
        elif isinstance(tokens_per_second, (int, float)) and concurrency > 0:
            per_user = float(tokens_per_second) / concurrency
        common_config: dict[str, Any] = {
            "total_gpus_needed": candidate.total_gpus,
            "replicas_needed": 1,
            "num_total_gpus": candidate.total_gpus,
            "bs": concurrency,
            "ttft": float(ttft),
            "tpot": reported_tpot,
            "request_latency": float(e2e),
            "tokens_per_second": float(tokens_per_second) if isinstance(tokens_per_second, (int, float)) else None,
            "tokens_per_second_per_gpu": (
                float(tokens_per_second) / candidate.total_gpus
                if isinstance(tokens_per_second, (int, float)) and candidate.total_gpus > 0
                else None
            ),
            "tokens_per_second_per_user": per_user,
            "concurrency": observed_concurrency,
            "request_rate": achieved_rps if demand else None,
            "model": request.model_path,
            "system": request.system,
            "backend": request.backend,
            "backend_version": engine_version,
            "mode": candidate.mode,
            "simulator": "blis",
            "provenance": _provenance(
                resolved, request.model_path, request.system, engine_version=engine_version
            ),
            "warnings": _model_warnings(resolved, model_config_provided=request.model_config_provided),
        }
        if candidate.mode == "agg":
            common_config.update({"tp": candidate.tp, "pp": 1, "dp": 1})
            if request.mode == "agg":
                common_config["warnings"].append(
                    "Aggregated serving was requested; BLIS P/D candidates were not searched."
                )
            elif fabric is None:
                common_config["warnings"].append(
                    "No network fabric was selected; BLIS P/D candidates were not searched."
                )
            elif not resolved.supports_roles(("prefill", "decode")):
                modelled = (
                    ", ".join(resolved.engine.roles)
                    if resolved.engine is not None
                    else "no reported roles"
                )
                common_config["warnings"].append(
                    f"BLIS models {resolved.engine_kind} for {modelled} serving only; "
                    "P/D candidates were not searched."
                )
        else:
            common_config.update({
                # The resolved fabric is a topology assumption, so the result
                # names it rather than leaving a client to infer one.
                "fabric": fabric,
                "prefill_config": {
                    "tp": candidate.prefill_tp,
                    "pp": 1,
                    "dp": 1,
                    "num_workers": candidate.prefill_workers,
                    # The pool's scheduler limit is the admission cap the run
                    # evaluated (`max_num_seqs`), not the concurrency the replay
                    # happened to observe. Measured concurrency stays in the
                    # demand outcome and the top-level `concurrency`.
                    "batch_size": concurrency,
                    "backend_version": engine_version,
                },
                "decode_config": {
                    "tp": candidate.decode_tp,
                    "pp": 1,
                    "dp": 1,
                    "num_workers": candidate.decode_workers,
                    "batch_size": concurrency,
                    "backend_version": engine_version,
                },
            })
        _apply_pool_memory(common_config, pools, mode=candidate.mode)
        if request.include_engine:
            common_config["engine"] = _engine_section_payload(
                request,
                resolved,
                scenario,
                engine_version,
                replicas=1,
                prefill_replicas=(
                    candidate.prefill_workers if candidate.mode != "agg" else None
                ),
                decode_replicas=(
                    candidate.decode_workers if candidate.mode != "agg" else None
                ),
            )
        if demand:
            assert replay is not None
            demand_measured.append({
                "candidate": candidate,
                "config": common_config,
                "achieved_rps": achieved_rps,
                "met": demand_met,
                "replay": replay,
                "window_seconds": window_seconds,
                "completed_requests": int(completed),
                "e2e_ms": float(e2e),
            })
        else:
            feasible.append(common_config)

    # When the search evaluated candidates and none of them could serve the
    # generated requests, say why instead of returning the generic no-fit
    # message. A latency miss or a spent budget is not this case.
    all_unservable = bool(evaluated) and unservable == len(evaluated)
    unservable_explanation = (
        "No evaluated configuration could serve this workload: "
        f"{_unservable_detail(unservable_scenario, prefix=request.prefix)}"
        if all_unservable and unservable_scenario is not None
        else None
    )
    # A completed run with no latency aggregate is an answer this adapter
    # cannot report, not a silent no-fit. Name it when it hit every candidate.
    no_metrics_explanation = (
        "BLIS completed every evaluated candidate but reported no TTFT, ITL, or "
        "end-to-end latency metric; no performance recommendation is available "
        "for this workload."
        if no_metrics and no_metrics == len(evaluated)
        else None
    )

    if demand:
        if not demand_measured:
            if candidates and len(execution_failures) == len(evaluated):
                raise execution_failures[-1]
            if unservable_explanation is not None:
                raise BlisUnsupportedRequest(unservable_explanation)
            if no_metrics_explanation is not None:
                raise BlisUnsupportedRequest(no_metrics_explanation)
            return BlisRecommendation(
                configs=[],
                provenance=_provenance(
                    resolved, request.model_path, request.system, engine_version=engine_version
                ),
                search_summary=_search_summary(request, candidates, evaluated, include_disagg, hardware_max, upper, total_budget_seconds, timed_out),
            )
        target_rps = float(request.request_rate or 0.0)
        best_observed = max(
            (entry["achieved_rps"] for entry in demand_measured if entry["achieved_rps"] is not None),
            default=None,
        )
        compliant = [entry for entry in demand_measured if entry["met"]]
        if compliant:
            # Fewest GPUs that sustained the rate, then the highest measured
            # rate, then the lowest end-to-end latency.
            winner = min(
                compliant,
                key=lambda entry: (
                    entry["candidate"].total_gpus,
                    -(entry["achieved_rps"] or 0.0),
                    entry["e2e_ms"],
                ),
            )
            met = True
        else:
            # Report the best observed shortfall at 200 rather than a bare 422.
            winner = min(
                demand_measured,
                key=lambda entry: (
                    -(entry["achieved_rps"] or 0.0),
                    entry["candidate"].total_gpus,
                ),
            )
            met = False
        replay = winner["replay"]
        outcome = BlisDemandOutcome(
            target_rps=target_rps,
            achieved_rps=(
                round(winner["achieved_rps"], 3)
                if winner["achieved_rps"] is not None
                else None
            ),
            met=met,
            observed_concurrency=(
                round(replay.concurrency, 1)
                if replay.concurrency is not None
                else None
            ),
            concurrency_basis=replay.concurrency_basis,
            window_seconds=(
                round(winner["window_seconds"], 3)
                if winner["window_seconds"] is not None
                else None
            ),
            completed_requests=winner["completed_requests"],
            replay_window_seconds=replay.window_seconds,
            replay_completion_rps=replay.completion_rps,
            decode_tokens_per_second_per_request=winner["config"]["tokens_per_second_per_user"],
            evaluated_configurations=len(demand_measured),
            best_observed_rps=round(best_observed, 3) if best_observed is not None else None,
        )
        return BlisRecommendation(
            configs=[winner["config"]],
            provenance=_provenance(
                resolved, request.model_path, request.system, engine_version=engine_version
            ),
            search_summary=_search_summary(request, candidates, evaluated, include_disagg, hardware_max, upper, total_budget_seconds, timed_out),
            demand=outcome,
        )

    if not feasible and candidates and len(execution_failures) == len(evaluated):
        raise execution_failures[-1]
    if not feasible and unservable_explanation is not None:
        raise BlisUnsupportedRequest(unservable_explanation)
    if not feasible and no_metrics_explanation is not None:
        raise BlisUnsupportedRequest(no_metrics_explanation)
    feasible.sort(key=lambda config: (
        config["total_gpus_needed"],
        -(config["tokens_per_second"] or 0),
        config["mode"],
    ))
    feasible = feasible[:request.top_n]
    if include_disagg and not any(candidate.mode == "disagg" for candidate in evaluated):
        # A fabric was named, so the grid intended to compare P/D, but it
        # stopped (a full top-N of aggregate shapes, or a spent budget) before
        # reaching one. Say so rather than leaving an aggregate-only answer
        # unexplained.
        for config in feasible:
            config["warnings"].append(
                "BLIS stopped before evaluating a P/D candidate; the search covered "
                "aggregated deployments only."
            )
    return BlisRecommendation(
        configs=feasible,
        provenance=_provenance(
            resolved, request.model_path, request.system, engine_version=engine_version
        ),
        search_summary=_search_summary(request, candidates, evaluated, include_disagg, hardware_max, upper, total_budget_seconds, timed_out),
    )
