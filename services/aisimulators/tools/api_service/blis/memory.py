"""Read the memory each BLIS pool holds, from the build's own run.

A run's Result states the record per pool under
``reports.kernel.<role>.memory``: the engine that sized the pool, the device
and the budget the pool sizes against, the split of one GPU (``per_gpu``) and
of one replica (``per_replica``), and the KV pool the remainder was cut into.
This module reads that one shape and re-sizes nothing: every figure it serves is
either the block's own or an exact conversion of its block count and token
width, so the endpoint and a prediction cannot disagree about a pool. The block
is an untyped kernel component report, so treat its shape as provisional and
re-check it against each pinned build (the pin smoke gate does).

The record is the engine's own. Every figure is per rank (per GPU) except the
``aggregate_*`` terms, which are what one instance holds. A page that labels a
number "per GPU" reads the per-rank term.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .runner import BlisExecutionError


@dataclass(frozen=True)
class FixedMemory:
    """The kernel's request-independent occupancy, decomposed by term."""

    total: int
    weights: int
    activation_peak: int
    cuda_graph: int
    eplb_redundant: int
    comm_buffers: int
    non_torch: int
    engine_buffers: int


@dataclass(frozen=True)
class KvPoolMemory:
    """The KV pool one rank holds, plus what one instance holds."""

    block_tokens: int
    block_bytes: int
    per_token_bytes: int
    blocks_per_rank: int
    tokens_per_rank: int
    bytes_per_rank: int
    data_parallel: int
    aggregate_blocks: int
    aggregate_tokens: int
    aggregate_bytes: int


@dataclass(frozen=True)
class PoolMemory:
    """One pool's memory as the engine that sizes it leaves it."""

    role: str
    engine: str
    device_bytes: int
    budget_bytes: int
    reserved_bytes: int
    fixed: FixedMemory
    allocatable_bytes: int
    kv: KvPoolMemory

    # The engine's own terms, grouped into the four buckets a client that has
    # only ever seen one simulator's breakdown can draw. EPLB's redundant expert
    # copy is weight memory; the CUDA graph, non-torch allocation and engine
    # buffers are runtime overhead. The buckets partition `fixed.total` exactly.
    @property
    def weights_bytes(self) -> int:
        return self.fixed.weights + self.fixed.eplb_redundant

    @property
    def activations_bytes(self) -> int:
        return self.fixed.activation_peak

    @property
    def runtime_overhead_bytes(self) -> int:
        return self.fixed.cuda_graph + self.fixed.non_torch + self.fixed.engine_buffers

    @property
    def comm_overhead_bytes(self) -> int:
        return self.fixed.comm_buffers


def _mapping(source: dict[str, Any], key: str, where: str) -> dict[str, Any]:
    value = source.get(key)
    if not isinstance(value, dict):
        raise BlisExecutionError(f"BLIS memory report has no object at {where}.{key}")
    return value


def _integer(source: dict[str, Any], key: str, where: str) -> int:
    value = source.get(key)
    if not isinstance(value, int) or isinstance(value, bool):
        raise BlisExecutionError(f"BLIS memory report has no integer at {where}.{key}")
    return value


def _optional_integer(source: dict[str, Any], key: str, where: str) -> int:
    """A term the build leaves out when its engine states none, read as zero."""
    if key not in source:
        return 0
    return _integer(source, key, where)


def _text(source: dict[str, Any], key: str, where: str) -> str:
    value = source.get(key)
    if not isinstance(value, str) or not value:
        raise BlisExecutionError(f"BLIS memory report has no text at {where}.{key}")
    return value


def _pool_memory(role: str, entry: dict[str, Any], where: str) -> PoolMemory:
    """Project one ``reports.kernel.<role>.memory`` block into the API record.

    The build states the split of one GPU; the record this service serves keeps
    the same per-rank terms and fills the ``aggregate_*`` ones from the block
    count and data-parallel width the build also states. No figure is sized
    here: every term is either read from the block or an exact conversion of the
    block terms the build reported.
    """
    per_gpu = _mapping(entry, "per_gpu", where)
    weights = _integer(per_gpu, "weights_bytes", f"{where}.per_gpu")
    activation_peak = _integer(per_gpu, "activation_peak_bytes", f"{where}.per_gpu")
    cuda_graph = _integer(per_gpu, "cuda_graph_bytes", f"{where}.per_gpu")
    eplb_redundant = _integer(per_gpu, "eplb_redundant_bytes", f"{where}.per_gpu")
    comm_buffers = _integer(per_gpu, "comm_buffers_bytes", f"{where}.per_gpu")
    non_torch = _integer(per_gpu, "non_torch_in_budget_bytes", f"{where}.per_gpu")
    engine_buffers = _integer(per_gpu, "engine_buffers_bytes", f"{where}.per_gpu")
    kv_pool = _integer(per_gpu, "kv_pool_bytes", f"{where}.per_gpu")
    slack = _integer(per_gpu, "slack_bytes", f"{where}.per_gpu")

    block_tokens = _integer(entry, "block_size_tokens", where)
    block_bytes = _optional_integer(entry, "kv_bytes_per_block", where)
    blocks_per_rank = _optional_integer(entry, "kv_blocks", where)
    aggregate_blocks = _optional_integer(entry, "aggregate_blocks", where)
    data_parallel = _integer(entry, "data_parallel", where)

    return PoolMemory(
        role=role,
        engine=_text(entry, "engine", where),
        device_bytes=_integer(per_gpu, "device_total_bytes", f"{where}.per_gpu"),
        budget_bytes=_integer(per_gpu, "budget_bytes", f"{where}.per_gpu"),
        # The static reservation the engine gives up before it sizes the KV
        # pool, stated apart from the occupancy terms.
        reserved_bytes=_integer(per_gpu, "lora_reserved_bytes", f"{where}.per_gpu"),
        fixed=FixedMemory(
            total=(
                weights + activation_peak + cuda_graph + eplb_redundant
                + comm_buffers + non_torch + engine_buffers
            ),
            weights=weights,
            activation_peak=activation_peak,
            cuda_graph=cuda_graph,
            eplb_redundant=eplb_redundant,
            comm_buffers=comm_buffers,
            non_torch=non_torch,
            engine_buffers=engine_buffers,
        ),
        # What the budget leaves once the fixed occupancy and reservation are
        # charged: the KV pool plus any slack no term claims.
        allocatable_bytes=kv_pool + slack,
        kv=KvPoolMemory(
            block_tokens=block_tokens,
            block_bytes=block_bytes,
            per_token_bytes=block_bytes // block_tokens if block_tokens else 0,
            blocks_per_rank=blocks_per_rank,
            tokens_per_rank=blocks_per_rank * block_tokens,
            bytes_per_rank=kv_pool,
            data_parallel=data_parallel,
            aggregate_blocks=aggregate_blocks,
            aggregate_tokens=aggregate_blocks * block_tokens,
            aggregate_bytes=kv_pool * data_parallel,
        ),
    )


def pool_memory_from_result(result: dict[str, Any]) -> tuple[PoolMemory, ...]:
    """Read the pool memory a run's Result already carries.

    Result reports one kernel section per pool, keyed by role, and one
    ``cluster`` section that holds no memory. A record that is absent or not an
    object is skipped: a build that does not report memory leaves the prediction
    without a breakdown rather than with an invented one.
    """
    reports = result.get("reports")
    kernel = reports.get("kernel") if isinstance(reports, dict) else None
    if not isinstance(kernel, dict):
        return ()
    records: list[PoolMemory] = []
    for role, section in kernel.items():
        if not isinstance(section, dict):
            continue
        memory = section.get("memory")
        if not isinstance(memory, dict):
            continue
        records.append(_pool_memory(role, memory, f"reports.kernel.{role}.memory"))
    return tuple(records)
