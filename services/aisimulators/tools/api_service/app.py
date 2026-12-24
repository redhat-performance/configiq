# SPDX-FileCopyrightText: Copyright (c) 2025-2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""AISimulators REST API.

Minimal service wrapping the aisim SDK for GPU recommendation,
single-point performance estimation, and memory estimation.
See docs/api/openapi.yaml for the full spec.
"""

import argparse
import concurrent.futures
import hashlib
import io
import json
import logging
import math
import os
import re
import sys
import tempfile
import threading
import time
import zipfile
from collections import Counter, OrderedDict
from collections.abc import Callable
from copy import deepcopy
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import unquote

import pandas as pd
import uvicorn
from configiq.systems import load_device_names_from_perf_data, supported_systems
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator

from aisim_core.sdk.backends.factory import get_backend
from aisim_core.sdk.common import get_default_models
from aisim_core.sdk.errors import (
    InsufficientMemoryError,
    KVCacheCapacityError,
    NoFeasibleConfigError,
)
from aisim_core.sdk.memory import estimate_kv_cache
from aisim_core.sdk.perf_database import get_supported_databases, get_version_slots, load_system_spec
from aisim_core.sdk.utils import get_model_config_from_model_path

from .blis.catalog import CatalogChip, load_catalog
from .blis.engines import BlisEngine, cached_engines
from .blis.errors import BlisCatalogError, BlisUnsupportedRequest
from .blis.memory import PoolMemory as BlisPoolMemory
from .blis.runner import BlisExecutionError, BlisTimeoutError
from .blis.runtime import blis_commit, blis_release, resolve_runtime
from .blis.scenario import api_kv_cache_dtype as blis_api_kv_cache_dtype
from .blis.scenario import api_weight_quantization as blis_api_weight_quantization
from .blis.service import EstimateInput as BlisEstimateInput
from .blis.service import MemoryInput as BlisMemoryInput
from .blis.service import RecommendInput as BlisRecommendInput
from .blis.service import estimate as run_blis_estimate
from .blis.service import memory as blis_memory
from .blis.service import recommend as run_blis_recommend
from .blis.service import supported_model_ids
from .demand_metrics import ConcurrencyBasis, DemandReplayMetrics, demand_replay_metrics
from .deploy import (
    TARGETS as DEPLOY_TARGETS,
)
from .deploy import (
    DeployArtifact,
    DeployModelFactsError,
    DeployRenderError,
    DeployRequest,
    DeployTarget,
    DeployTargetInfo,
    DeployTargetsResponse,
    DeployUnsupportedRequest,
    ModelInfo,
    resolve_model_facts,
)
from .deploy import (
    render_artifact as render_deploy_artifact,
)
from .deploy import (
    render_llmisvc as render_llmisvc_artifact,
)
from .engine_memory import EngineMemoryError
from .engine_memory import read_role as read_engine_role
from .engine_memory import resolve_role as resolve_engine_role
from .engine_models import EngineField, EngineRole, EngineSection, EngineSource
from .pareto_ids import CandidateIdAssigner
from .replay import ReplayRecorder, capture_into
from .replay.capture import active_recorder

# Optional observability + MCP, provided by the shared configiq package
# (configiq[otel,mcp]). Kept out of the base install/container because otel
# tracing opens an OTLP exporter eagerly at import; every use is guarded so the
# service runs unchanged when the extras are absent.
try:
    from configiq import observability
    _OBS = True
except ImportError:
    _OBS = False

try:
    from configiq import mcp as mcp_support
    _MCP = True
except ImportError:
    _MCP = False

logger = logging.getLogger(__name__)


def _with_v_prefix(version: str) -> str:
    """Render a release with the leading `v` its upstream tags use."""
    version = version.strip()
    return version if version.startswith("v") else f"v{version}"


def _installed_aisimulate_version() -> str | None:
    """The installed SDK release, or None when it cannot be determined.

    A missing version is reported as null so clients show "unavailable"
    instead of presenting a placeholder such as "unknown" as a release.
    """
    try:
        from aisim import __version__

        if isinstance(__version__, str) and __version__.strip():
            return _with_v_prefix(__version__)
    except Exception:  # pragma: no cover - the wheel ships __version__
        logger.debug(
            "aisim.__version__ unavailable; using package metadata",
            exc_info=True,
        )
    from importlib.metadata import version as distribution_version

    # The distribution was renamed from `aisimulate` to `aisim`; the import
    # package kept its name.
    for name in ("aisim", "aisimulate"):
        try:
            return _with_v_prefix(distribution_version(name))
        except Exception:
            logger.debug("No installed distribution metadata for %s", name, exc_info=True)
    logger.warning("Could not determine the installed AISim SDK version")
    return None


def _installed_aisimulate_commit() -> str | None:
    """The SDK commit recorded by the direct-URL wheel this deployment installed.

    The release tag (``deploy-api-v<version>+<sha>``) is the only place the
    wheel records its source commit. PEP 610 writes ``direct_url.json`` for a
    direct-URL install, which is how both service images install the SDK. A
    source checkout has no such file, so the footer shows the version only.
    """
    from importlib.metadata import distribution

    # The distribution was renamed from `aisimulate` to `aisim`; the import
    # package kept its name, so try both.
    for name in ("aisim", "aisimulate"):
        try:
            raw = distribution(name).read_text("direct_url.json")
        except Exception:
            logger.debug("Could not read direct_url.json for %s", name, exc_info=True)
            continue
        if not raw:
            continue
        try:
            url = json.loads(raw).get("url")
        except ValueError:
            continue
        if not isinstance(url, str):
            continue
        match = re.search(r"\+([0-9a-f]{7,40})(?:/|$)", unquote(url))
        if match is not None:
            return match.group(1)
    return None


_AISIMULATE_VERSION = _installed_aisimulate_version()
_AISIMULATE_COMMIT = _installed_aisimulate_commit()

# ─── Simulator registry ─────────────────────────────────────────────────────
#
# The only place a simulator is named. Every endpoint accepts its `simulator`
# value as a validated string against this registry, so adding a simulator
# never requires a schema change. Clients discover the list from /simulators
# and must not hard-code an ID.
_SIMULATORS: tuple[dict[str, Any], ...] = (
    {
        "id": "aisim",
        "label": "AISim",
        "description": "Analytical sizing powered by the AISim SDK; prices the full GPU and model catalogue.",
        "default": True,
        "version": _AISIMULATE_VERSION,
        "revision": _AISIMULATE_COMMIT,
        "recommend_search": "windowed",
        "networks": False,
        # Whether this simulator sizes a KV-cache memory breakdown. A
        # simulator that does not must refuse /memory, not borrow the answer.
        "memory": True,
        # Whether a Pareto answer carries a decision-stage prediction beside
        # the measured frontier. A client renders the report when present and
        # does not infer its shape from the simulator's name.
        "decision_front": False,
        # AISim's P/D search takes no inter-node fabric, so a caller needs
        # no topology input before asking for one. This same flag tells a client
        # whether it must collect a fabric and tells request validation whether
        # "disagg" names a search this simulator can run without one.
        "disaggregation_requires_fabric": False,
        # How a recorded run maps to a command. This simulator is called in
        # process, so its record carries the equivalent CLI invocation rather
        # than a process ConfigIQ started itself.
        "execution": "in_process",
    },
    {
        "id": "blis",
        "label": "BLIS",
        "description": "Discrete-event simulation of a serving cluster, including disaggregated prefill/decode and network fabrics.",
        "default": False,
        "version": blis_release(),
        "revision": blis_commit(),
        "recommend_search": "single",
        "networks": True,
        "memory": True,
        # BLIS carries the fitted decision stage; its Pareto answers predict a
        # front beside the measured one.
        "decision_front": True,
        # A P/D run transfers KV between pools, and BLIS prices that transfer
        # through a named fabric, so a P/D search without one has no topology to
        # model.
        "disaggregation_requires_fabric": True,
        # The fabric a P/D request uses when the caller omits one is the
        # catalog's default, named here so /networks can report it as the
        # user-visible assumption rather than the UI inventing a value.
        "default_network": "roce-200g",
        # This simulator runs as a subprocess, so its record carries the exact
        # command ConfigIQ executed.
        "execution": "subprocess",
    },
)
_DEFAULT_SIMULATOR = next(item["id"] for item in _SIMULATORS if item["default"])


def _simulator_entry(simulator: str) -> dict[str, Any]:
    entry = next((item for item in _SIMULATORS if item["id"] == simulator), None)
    if entry is None:
        available = ", ".join(item["id"] for item in _SIMULATORS)
        raise HTTPException(
            status_code=422,
            detail=f"Unknown simulator {simulator!r}; supported simulators: {available}",
        )
    return entry


def _validate_simulator(simulator: str) -> str:
    return _simulator_entry(simulator)["id"]


def _validate_prefix(req: "RecommendRequest | EstimateRequest") -> None:
    """Reject a cached prefix longer than the prompt it is part of.

    A prefix is a subset of ``isl``, not additional input. A longer prefix
    would charge KV and prefill time for tokens the request never contains, so
    it is refused with a message that names the two inputs instead of leaking
    the simulator's internal wording. The same applies when the caller states a
    smaller peak context: a prefix cannot fit in a sequence it does not fit.
    """
    if req.prefix > req.isl:
        raise HTTPException(
            status_code=422,
            detail=(
                f"prefix must not exceed isl: got prefix={req.prefix} and "
                f"isl={req.isl}. A cached prefix is part of the input, not "
                "additional to it."
            ),
        )
    if req.max_seq_len is not None and req.prefix > req.max_seq_len:
        raise HTTPException(
            status_code=422,
            detail=(
                f"prefix must not exceed max_seq_len: got prefix={req.prefix} "
                f"and max_seq_len={req.max_seq_len}. A cached prefix has to fit "
                "in the context it is cached for."
            ),
        )
    # A disaggregated estimate renders each pool with its own context length,
    # so the prefix has to fit both of them. A sizing search with no mode may
    # still evaluate P/D candidates, so a supplied pool limit counts there too.
    if getattr(req, "mode", "agg") != "agg":
        for field_name in ("prefill_max_seq_len", "decode_max_seq_len"):
            limit = getattr(req, field_name, None)
            if limit is not None and req.prefix > limit:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"prefix must not exceed {field_name}: got "
                        f"prefix={req.prefix} and {field_name}={limit}. A "
                        "cached prefix has to fit in the context it is cached "
                        "for."
                    ),
                )


# ─── Pydantic models ────────────────────────────────────────────────────────


class RecommendRequest(BaseModel):
    model_path: str = Field(examples=["Qwen/Qwen3-32B"], description="HuggingFace model path or SDK model key.")
    system: str = Field(examples=["h200_sxm"], description="GPU system identifier.")
    backend: str = Field(default="vllm", description="Inference backend.")
    backend_version: str | None = Field(
        default=None,
        examples=[None],
        description=(
            "Backend version. Omit (or send `current`) to resolve the system "
            "default published in /backends system_defaults and let the service "
            "retry newer versions when the default has no performance data for "
            "this model. Literal versions, `previous`, and `next` are pins and are "
            "never substituted; if the data cannot serve them the request returns "
            "422 naming the versions the SDK ships."
        ),
    )
    target_request_rate: float | None = Field(
        default=None,
        examples=[None, 10],
        description=(
            "Offered request rate in requests/second. With objective='min_gpus' this is a "
            "minimum-goodput constraint on closed-loop or rate traffic. With "
            "objective='throughput_demand' it is the open-loop arrival rate the cluster "
            "must sustain."
        ),
    )
    target_concurrency: float | None = Field(
        default=None,
        examples=[32],
        description=(
            "Target concurrent users (closed-loop load). With "
            "objective='concurrency_capacity' this is the number of sequences the "
            "deployment must hold at the per-sequence context length; it must be a "
            "positive whole number and is a design input, not a derived demand. "
            "With objective='min_gpus' the answer must sustain that many in-flight "
            "requests within the latency SLA; the response reports it in "
            "`concurrency_target`, and a request no evaluated configuration can "
            "sustain returns 422 rather than an undersized cluster."
        ),
    )
    isl: int = Field(default=4000, description="Input sequence length.")
    osl: int = Field(default=1000, description="Output sequence length.")
    max_seq_len: int | None = Field(default=None, gt=0, description="Maximum sequence length for KV cache allocation. Defaults to isl + osl.")
    prefill_max_seq_len: int | None = Field(default=None, gt=0, description="Optional maximum sequence length for disaggregated prefill workers.")
    decode_max_seq_len: int | None = Field(default=None, gt=0, description="Optional maximum sequence length for disaggregated decode workers.")
    ttft: float | None = Field(default=None, description="TTFT target (ms). Required when sla_mode='enforce' unless request_latency is set.")
    tpot: float | None = Field(default=None, description="TPOT target (ms). Required when sla_mode='enforce' unless request_latency is set.")
    request_latency: float | None = Field(default=None, description="E2E latency target (ms).")
    prefix: int = Field(
        default=0,
        ge=0,
        description=(
            "Cached prefix tokens shared by every request. A prefix is a subset "
            "of `isl`, not additional input: `prefix=1000, isl=4000` means 3000 "
            "uncached input tokens. It must also fit a supplied `max_seq_len`. "
            "With objective='concurrency_capacity' each attention-DP rank caches "
            "the prefix once, so additional resident sequences on that rank need "
            "only their suffix."
        ),
    )
    database_mode: str = Field(default="HYBRID", description="Perf database mode.")
    top_n: int = Field(default=5, ge=1, le=20, examples=[2], description="Number of configs to return.")
    search_budget_seconds: int = Field(
        default=60,
        ge=1,
        le=60,
        description="BLIS total search budget in seconds. Capped to keep the search within gateway timeouts.",
    )
    inclusive_tpot: bool = Field(
        default=False,
        description="Report TPOT as (ttft + tpot * (osl - 1)) / osl, spreading TTFT across all output tokens. "
        "Useful for comparing with benchmarks that report inclusive TPOT (e.g. GuideLLM).",
    )
    model_config_data: dict | None = Field(
        default=None,
        alias="model_config",
        examples=[None],
        description="Pre-fetched HuggingFace model config.json, used instead of the deployment's "
        "offline model cache. Leave null to use that cache; a model it does not hold "
        "needs its config sent here.",
    )
    fabric: str | None = Field(
        default=None,
        min_length=1,
        description="Inter-node fabric for P/D candidates. BLIS defaults to roce-200g; explicit null searches aggregate candidates only. BLIS concurrency-capacity sizing is aggregate-only and rejects an explicit non-null fabric. AISim does not consume this field.",
    )
    mode: Literal["agg", "disagg"] | None = Field(
        default=None,
        description=(
            "Serving mode for a sizing search. 'agg' searches aggregated candidates only. "
            "Omit it, or send 'disagg', to keep the simulator's existing deployment search, "
            "including prefill/decode candidates when that search models them. A simulator "
            "that models P/D only through a fabric rejects 'disagg' when the request names "
            "no fabric. objective='pareto' chooses its deployments from the fabric and "
            "does not accept this field."
        ),
    )
    objective: Literal["min_gpus", "throughput_demand", "pareto", "concurrency_capacity"] = Field(
        default="min_gpus",
        description=(
            "Optimization objective. 'min_gpus' sizes subject to the latency SLA. "
            "'throughput_demand' finds the fewest GPUs that sustain target_request_rate "
            "with no latency target (sla_mode must be 'none'). 'concurrency_capacity' "
            "finds the fewest GPUs whose KV capacity holds target_concurrency "
            "sequences at the per-sequence context length, with no latency target "
            "(sla_mode must be 'none'). 'pareto' sweeps the "
            "throughput_per_gpu vs throughput_per_user frontier. Both objectives are "
            "available from every simulator that reports them in GET /backends."
        ),
    )
    sla_mode: Literal["enforce", "none"] = Field(
        default="enforce",
        description=(
            "Whether latency targets constrain the result. 'enforce' requires a TTFT/TPOT "
            "or E2E bound and is required by objective='min_gpus'. 'none' rejects any "
            "latency bound so no SLA is fabricated; it is required by "
            "objective='throughput_demand' and objective='concurrency_capacity', and "
            "optional for objective='pareto'."
        ),
    )
    kv_transfer_bandwidth_gb_per_second: float | None = Field(
        default=None,
        gt=0,
        description=(
            "P/D KV transfer bandwidth to model when objective='pareto' with AISim. "
            "Omit (or send null) to apply AISim's default: no modeled P/D transfer delay. "
            "Omission is not a fabric default; set this only when the topology assumption is "
            "intentional. BLIS rejects this field and models transfer through the selected fabric."
        ),
    )
    model_config = {"populate_by_name": True}
    simulator: str = Field(default="aisim", description="Simulator to use. Discover supported values from GET /simulators.")

    @model_validator(mode="after")
    def validate_request(self):
        has_rate = self.target_request_rate is not None
        has_conc = self.target_concurrency is not None
        has_latency = self.request_latency is not None
        token_form = self.ttft is not None or self.tpot is not None

        # BLIS prices P/D transfer through a named fabric. Accepting an explicit
        # bandwidth would imply a transfer model BLIS does not use.
        if self.simulator == "blis" and self.kv_transfer_bandwidth_gb_per_second is not None:
            raise ValueError(
                "BLIS models P/D transfer through the selected fabric, not "
                "kv_transfer_bandwidth_gb_per_second; omit that field."
            )
        if (
            self.simulator == "blis"
            and self.objective == "concurrency_capacity"
            and "fabric" in self.model_fields_set
            and self.fabric is not None
        ):
            raise ValueError(
                "BLIS concurrency-capacity sizing is aggregate-only; omit fabric."
            )

        # A demand run asks whether a cluster can absorb an arrival rate. It has
        # no latency target, so any latency bound must be rejected rather than
        # silently dropped: accepting one would imply a constraint the search
        # never applies.
        if self.objective == "throughput_demand":
            if self.sla_mode != "none":
                raise ValueError("objective='throughput_demand' requires sla_mode='none'.")
            if has_latency or token_form:
                raise ValueError("objective='throughput_demand' does not accept ttft, tpot, or request_latency.")
            if not has_rate or has_conc:
                raise ValueError("objective='throughput_demand' requires target_request_rate and no target_concurrency.")
        elif self.objective == "concurrency_capacity":
            # Capacity is a memory-residency question: N sequences of a known
            # context length must fit. It is neither an arrival rate nor a
            # latency target, so both are rejected rather than reinterpreted.
            if self.sla_mode != "none":
                raise ValueError("objective='concurrency_capacity' requires sla_mode='none'.")
            if has_rate:
                raise ValueError("objective='concurrency_capacity' does not accept target_request_rate.")
            if not has_conc:
                raise ValueError("objective='concurrency_capacity' requires target_concurrency.")
            concurrency = self.target_concurrency
            if (
                concurrency is None
                or not math.isfinite(concurrency)
                or concurrency < 1
                or concurrency != int(concurrency)
            ):
                raise ValueError(
                    "objective='concurrency_capacity' requires target_concurrency to be a positive whole number."
                )
            if has_latency or token_form:
                raise ValueError(
                    "objective='concurrency_capacity' does not accept ttft, tpot, or request_latency."
                )
        elif self.objective == "min_gpus":
            if self.sla_mode != "enforce":
                raise ValueError("objective='min_gpus' requires sla_mode='enforce'.")
            if has_rate == has_conc:
                raise ValueError("Exactly one of target_request_rate or target_concurrency must be provided.")
        else:
            # A pareto sweep drives load internally via kv_capacity_fraction.
            if has_rate or has_conc:
                raise ValueError("objective='pareto' does not accept target_request_rate or target_concurrency.")

        if self.sla_mode == "none":
            if has_latency or token_form:
                raise ValueError("sla_mode='none' does not accept ttft, tpot, or request_latency.")
        else:
            if has_latency and token_form:
                raise ValueError("request_latency is mutually exclusive with ttft and tpot.")
            if not has_latency and not (self.ttft is not None and self.tpot is not None):
                raise ValueError("sla_mode='enforce' requires request_latency or both ttft and tpot.")

        # P/D transfer bandwidth is a Pareto sweep input. Accepting it for other
        # objectives would imply a topology the search does not model.
        if self.kv_transfer_bandwidth_gb_per_second is not None and self.objective != "pareto":
            raise ValueError("kv_transfer_bandwidth_gb_per_second is only supported with objective='pareto'.")

        # A serving mode states which deployments a search covers. Aggregated
        # sizing has no per-pool context limits to apply, and a Pareto sweep
        # chooses its topologies from the fabric rather than a mode, so neither
        # can honour one.
        if self.mode == "agg" and (
            self.prefill_max_seq_len is not None or self.decode_max_seq_len is not None
        ):
            raise ValueError(
                "mode='agg' does not accept prefill_max_seq_len or decode_max_seq_len; "
                "omit them or the mode."
            )
        if self.mode is not None and self.objective == "pareto":
            raise ValueError(
                "objective='pareto' chooses its deployments from the fabric and does not "
                "accept mode; omit it."
            )
        # Capacity sizing reports aggregated configurations plus separate
        # disaggregated comparison options; it never searches a P/D topology.
        if self.mode == "disagg" and self.objective == "concurrency_capacity":
            raise ValueError(
                "objective='concurrency_capacity' sizes aggregated deployments and does "
                "not accept mode='disagg'; omit mode or send mode='agg'."
            )

        # Capabilities come from the same registry that answers /simulators and
        # /backends, so request validation cannot drift from what the service
        # advertises. The route validates the registry before dispatch, so an
        # unknown simulator has no capabilities to check here.
        entry = next((item for item in _SIMULATORS if item["id"] == self.simulator), None)
        if entry is None:
            return self
        # A simulator that does not model fabrics refuses a selection rather
        # than silently ignoring a topology the caller asked for.
        if not entry["networks"] and self.fabric is not None:
            raise ValueError(
                f"{entry['label']} does not currently consume a network-fabric selection"
            )
        # Omission means "use the catalog default"; an explicit null means the
        # caller asked for no fabric. Do not collapse the two.
        if "fabric" not in self.model_fields_set and entry.get("default_network"):
            self.fabric = entry["default_network"]
        # A P/D topology exists only across a named fabric for a simulator that
        # models one, so "disagg" without a fabric names a search it cannot run.
        if (
            self.mode == "disagg"
            and entry["disaggregation_requires_fabric"]
            and self.fabric is None
        ):
            raise ValueError(
                f"{entry['label']} models prefill/decode through a named fabric; "
                "send fabric, or omit mode for the simulator's default search."
            )
        return self


class EstimateRequest(BaseModel):
    model_path: str = Field(examples=["Qwen/Qwen3-32B"], description="HuggingFace model path or SDK model key.")
    system: str = Field(examples=["h200_sxm"], description="GPU system identifier.")
    backend: str = Field(default="vllm", description="Inference backend.")
    backend_version: str | None = Field(
        default=None,
        examples=[None],
        description=(
            "Backend version. Omit (or send `current`) to resolve the system "
            "default published in /backends system_defaults and let the service "
            "retry newer versions when the default has no performance data for "
            "this model. Literal versions, `previous`, and `next` are pins and are "
            "never substituted; if the data cannot serve them the request returns "
            "422 naming the versions the SDK ships."
        ),
    )
    isl: int = Field(default=4000, description="Input sequence length.")
    osl: int = Field(default=1000, description="Output sequence length.")
    max_seq_len: int | None = Field(default=None, gt=0, description="Maximum sequence length for KV cache allocation.")
    prefill_max_seq_len: int | None = Field(default=None, gt=0, description="Prefill worker sequence-length override.")
    decode_max_seq_len: int | None = Field(default=None, gt=0, description="Decode worker sequence-length override.")
    prefix: int = Field(
        default=0,
        ge=0,
        description=(
            "Cached prefix tokens shared by every request. A prefix is a subset "
            "of `isl`, not additional input: `prefix=1000, isl=4000` means 3000 "
            "uncached input tokens. It must also fit a supplied `max_seq_len` "
            "and, for a disaggregated request, each pool's sequence-length "
            "override."
        ),
    )
    gpu_memory_utilization: float | None = Field(default=None, gt=0, le=1, description="GPU memory fraction for KV-cache capacity.")
    prefill_gpu_memory_utilization: float | None = Field(default=None, gt=0, le=1)
    decode_gpu_memory_utilization: float | None = Field(default=None, gt=0, le=1)
    max_num_seqs: int | None = Field(default=None, gt=0, description="Maximum scheduler sequences.")
    enable_chunked_prefill: bool | None = Field(default=None)
    prefix_caching: bool | None = Field(default=None)
    tp_size: int = Field(default=1, description="Tensor parallel size.")
    pp_size: int = Field(default=1, description="Pipeline parallel size.")
    batch_size: int = Field(default=128, description="Batch size (max concurrent requests).")
    requests_per_load_unit: float | None = Field(
        default=None,
        gt=0,
        allow_inf_nan=False,
        description="Optional simulated requests per concurrency slot. When omitted, stop after one total request.",
    )
    database_mode: str = Field(default="HYBRID", description="Perf database mode.")
    gemm_quant_mode: str | None = Field(default=None)
    moe_quant_mode: str | None = Field(default=None)
    kvcache_quant_mode: str | None = Field(default=None)
    fmha_quant_mode: str | None = Field(default=None)
    moe_tp_size: int | None = Field(default=None, gt=0)
    moe_ep_size: int | None = Field(default=None, gt=0)
    attention_dp_size: int = Field(default=1)
    # Serving mode. When 'disagg', the prefill_*/decode_* fields below drive
    # separate prefill and decode pools; the top-level tp/pp/batch fields act
    # as fallbacks for any per-role field left unset.
    mode: Literal["agg", "disagg"] = Field(default="agg", description="Serving mode: 'agg' or 'disagg'.")
    decode_system: str | None = Field(default=None, description="GPU system for disagg decode workers; defaults to `system`.")
    prefill_tp_size: int | None = Field(default=None)
    prefill_pp_size: int | None = Field(default=None)
    prefill_moe_tp_size: int | None = Field(default=None, gt=0)
    prefill_moe_ep_size: int | None = Field(default=None, gt=0)
    prefill_batch_size: int | None = Field(default=None)
    prefill_num_workers: int | None = Field(default=None)
    decode_tp_size: int | None = Field(default=None)
    decode_pp_size: int | None = Field(default=None)
    decode_moe_tp_size: int | None = Field(default=None, gt=0)
    decode_moe_ep_size: int | None = Field(default=None, gt=0)
    decode_batch_size: int | None = Field(default=None)
    decode_num_workers: int | None = Field(default=None)
    inclusive_tpot: bool = Field(
        default=False,
        description="Report TPOT as (ttft + tpot * (osl - 1)) / osl, spreading TTFT across all output tokens. "
        "Useful for comparing with benchmarks that report inclusive TPOT (e.g. GuideLLM).",
    )
    model_config_data: dict | None = Field(
        default=None,
        alias="model_config",
        examples=[None],
        description="Pre-fetched HuggingFace model config.json, used instead of the deployment's "
        "offline model cache. Leave null to use that cache; a model it does not hold "
        "needs its config sent here.",
    )
    fabric: str | None = Field(
        default=None,
        min_length=1,
        description="Inter-node fabric for P/D transfer. BLIS uses this field; AISim does not consume it.",
    )

    model_config = {"populate_by_name": True}
    simulator: str = Field(default="aisim", description="Simulator to use. Discover supported values from GET /simulators.")

    @model_validator(mode="after")
    def reject_aisim_fabric(self):
        if self.simulator == "aisim" and self.fabric is not None:
            raise ValueError("AISim does not currently consume a network-fabric selection")
        return self


class MemoryBreakdown(BaseModel):
    weights_bytes: int = 0
    activations_bytes: int = 0
    runtime_overhead_bytes: int = 0
    comm_overhead_bytes: int = 0
    kv_cache_bytes: int = 0


class MemoryPoolFixed(BaseModel):
    """The kernel's request-independent occupancy, as the simulator decomposes it."""

    total: int
    weights: int
    activation_peak: int
    cuda_graph: int
    eplb_redundant: int
    comm_buffers: int
    non_torch: int
    engine_buffers: int


class MemoryPoolKv(BaseModel):
    """One rank's KV pool, plus what one serving instance holds."""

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


class MemoryPool(BaseModel):
    """One pool's memory exactly as the simulator that sized it reported it.

    Every figure is per rank (per GPU) except the ``aggregate_*`` terms. The
    record is the simulator's own, so a client can render each term it names
    rather than a value another simulator's shape had to be folded into.
    """

    role: str
    engine: str
    device_bytes: int
    budget_bytes: int
    reserved_bytes: int
    fixed: MemoryPoolFixed
    allocatable_bytes: int
    kv: MemoryPoolKv


class ServingConfig(BaseModel):
    backend: str
    tensor_parallel_size: int
    # Null when the simulator resolved the window by policy (for example
    # BLIS's `max_model_len: auto`); `max_model_len_policy` then names it.
    max_model_len: int | None = None
    max_model_len_policy: str | None = None
    max_num_seqs: int | None = None
    max_num_batched_tokens: int | None = None
    gpu_memory_utilization: float | None = None
    enable_chunked_prefill: bool | None = None
    # Null when the run did not state a value; the client must show the
    # setting as unknown rather than assume a default.
    enable_prefix_caching: bool | None = None
    quantization: str
    memory_fraction: float | None = None
    memory_fraction_kind: str | None = None
    runtime_memory_field: str | None = None


class WorkerConfig(BaseModel):
    """Parallelism and serving config for one worker role in a disagg deployment."""
    tp: int | None = None
    pp: int | None = None
    dp: int | None = None
    cp: int | None = None
    moe_tp: int | None = None
    moe_ep: int | None = None
    num_workers: int | None = None
    batch_size: int | None = None
    memory_gb: float | None = None
    gemm: str | None = None
    kvcache: str | None = None
    fmha: str | None = None
    moe: str | None = None
    comm: str | None = None
    backend_version: str | None = None
    memory_breakdown: MemoryBreakdown | None = None
    #: The pool's own memory record, when the simulator reports one.
    memory_pool: MemoryPool | None = None


class SimulatorProvenance(BaseModel):
    simulator: str
    simulator_version: str | None = None
    requested_model: str | None = None
    resolved_model: str | None = None
    model_source: str | None = None
    system: str | None = None
    hardware: str | None = None
    model_config_relation: str | None = None
    engine_version: str | None = None


class CandidateResponse(BaseModel):
    """One candidate from a Pareto sweep.

    AISim copies the SDK candidate record verbatim; BLIS candidates are built
    by the service from its own measured run. Both use the same shape, and both
    name rows with the shared candidate-id grammar (see `pareto_ids`): the
    deployment a row measured, then the load it ran at. In both cases nothing
    is synthesized: unsupported detail stays unavailable. `topology` follows
    the shared keys (`deployment_mode`, `tp`, `pp`, `attention_dp`,
    `replicas`, and the prefill/decode equivalents).
    """
    candidate_id: str
    status: Literal["feasible", "infeasible", "unsupported", "timed_out", "failed", "resource_limited"]
    reason_category: str | None = None
    mode: str
    topology: dict[str, Any]
    used_gpus: int | None = None
    metrics: dict[str, float | None] = Field(default_factory=dict)
    objectives: dict[str, float] | None = None
    transfer_delay_modeled: bool = False
    provenance_sources: list[str] = Field(default_factory=list)
    simulator: str = "aisim"
    #: The limits this candidate was evaluated with. Present only when the
    #: caller requested `include=engine` and the candidate ran far enough to
    #: have a configuration.
    engine: EngineSection | None = None


class CandidateViews(BaseModel):
    """Candidate-ID lists for simulator-computed views (pareto front, top-N)."""
    pareto_front: list[str] = Field(default_factory=list)
    top_n: list[str] = Field(default_factory=list)


class DecisionFrontMembership(BaseModel):
    """One point's placement on one predicted front."""
    answered: bool
    #: The artifact's fallback placed the point because the simulator gave no
    #: value for an objective of this front.
    estimated: bool = False
    on_front: bool
    #: A ranking score within this report only, not a probability.
    front_score: float


class DecisionFrontPoint(BaseModel):
    name: str
    basis: Literal["simulated", "estimated", "not_simulated"]
    estimated_because: str | None = None
    excluded: str | None = None
    fronts: dict[str, DecisionFrontMembership] = Field(default_factory=dict)


class DecisionFrontCoverage(BaseModel):
    """Certification coverage for one front, as the artifact reports it."""
    bound: float | None = None
    training_pairs: int
    pairs: int
    certified: int
    coverage: float
    dominance_pairs: int
    certified_dominance: int


class DecisionFrontCertification(BaseModel):
    available: bool
    alpha: float | None = None
    fronts: dict[str, DecisionFrontCoverage] = Field(default_factory=dict)


class DecisionFrontArtifact(BaseModel):
    """The decision-stage artifact that produced the prediction."""
    dir: str | None = None
    training_data_hash: str | None = None
    writer_commit: str | None = None
    role_counts: dict[str, int] = Field(default_factory=dict)
    features: int | None = None


class DecisionFrontDimension(BaseModel):
    """One dimension along which a case's points differ.

    ``class`` is the stage's training-support classification: ``a`` varied in
    training, ``b`` not varied but carried by the simulator's upstream model,
    ``c`` neither, so a verdict that rests on it is extrapolated. ``note`` is
    the report's own explanation when it states one.
    """
    name: str
    class_: Literal["a", "b", "c"] = Field(alias="class", serialization_alias="class")
    note: str | None = None


class DecisionFrontReport(BaseModel):
    """BLIS's decision-stage prediction over a Pareto sweep's own Results.

    This is separate from the measured frontier in ``views.pareto_front``. It
    predicts placement from a fitted artifact; its scores are uncalibrated and
    its pairs are certified only where the artifact's bound is exceeded. When
    the build or the artifact cannot answer, ``available`` is false,
    ``reason_code`` classifies why and ``reason`` says so in plain language.
    """
    available: bool
    #: Machine-readable classification of an unavailable report; None when
    #: available. ``case_not_covered`` means the stage holds no figures for this
    #: model or chip, so it declines rather than invent them.
    reason_code: Literal[
        "case_not_covered", "no_candidates", "out_of_budget", "timeout", "failed"
    ] | None = None
    reason: str | None = None
    epsilon: float | None = None
    points: list[DecisionFrontPoint] = Field(default_factory=list)
    certification: DecisionFrontCertification | None = None
    artifact: DecisionFrontArtifact | None = None
    #: True when a dimension the case's points differ along was neither varied
    #: in training nor modelled by the simulator's upstream code, so verdicts
    #: resting on it are extrapolated.
    extrapolated: bool = False
    #: The differing dimensions and each one's training-support class.
    dimensions: list[DecisionFrontDimension] = Field(default_factory=list)
    #: ``simulator`` when the fronts are the simulator's own prediction rather
    #: than the fitted stage's. None otherwise.
    front_basis: Literal["simulator"] | None = None


class DemandOutcome(BaseModel):
    """Measured outcome of a throughput-demand sizing run.

    Replay metrics and sizing estimates come from the selected candidate.
    `met` describes the search's sizing estimate.
    """
    target_rps: float
    achieved_rps: float | None = None
    met: bool
    observed_concurrency: float | None = None
    concurrency_basis: ConcurrencyBasis | None = None
    window_seconds: float | None = None
    replay_window_seconds: float | None = None
    replay_completion_rps: float | None = None
    decode_tokens_per_second_per_request: float | None = None
    completed_requests: int | None = None
    evaluated_configurations: int | None = None
    best_observed_rps: float | None = None
    simulator: str = "aisim"


class CapacityOutcome(BaseModel):
    """Memory-residency outcome of a concurrency-capacity sizing run.

    Capacity is decided by the selected simulator's capacity answer for the
    deployment, not by a replay: AISim derives it from weights plus a
    KV-cache estimate, BLIS reads the engine's reported KV pool. For a
    disaggregated option the decode pool holds the resident sequences and the
    prefill pool only holds one transiently. The performance fields on the
    option config are a separate informational simulation at the requested
    concurrency; they never gate ``fits``.

    ``capacity_sequences`` is the largest whole number of
    ``context_per_sequence_tokens``-long sequences the deployment's KV budget
    holds. A shared prefix is cached once per attention-DP rank, so an
    additional sequence needs only its suffix: ``shared_prefix_tokens`` is the
    credit that was applied, and it is 0 when no prefix was requested or the
    prefix is not shorter than the peak context. Sequences cannot span ranks or
    replicas, so the value is whole sequences per rank multiplied by attention
    DP and the replica count, not the pooled token total divided by the context
    length. When the target does not fit, the response is still 200 and reports
    the best achievable configuration plus the shortfall.
    """
    target_concurrency: int
    context_per_sequence_tokens: int
    #: Prefix tokens each attention-DP rank caches. Zero means no credit.
    shared_prefix_tokens: int
    capacity_tokens: int
    capacity_sequences: int
    fits: bool
    shortfall_sequences: int | None = None
    shortfall_tokens: int | None = None
    #: Fewest GPUs, within the requested window, that hold one sequence.
    minimum_gpus: int | None = None
    per_rank_tokens: int
    replicas: int
    attention_dp: int
    evaluated_shapes: int
    feasible_shapes: int
    exhaustive: bool = True
    performance_available: bool = False
    performance_unavailable_reason: str | None = None
    #: Serving mode the option uses. For disagg, ``replicas``,
    #: ``attention_dp``, and ``per_rank_tokens`` describe the decode pool;
    #: prefill only needs to hold one sequence transiently.
    mode: Literal["agg", "disagg"] = "agg"
    prefill_replicas: int | None = None
    decode_replicas: int | None = None
    prefill_gpus: int | None = None
    decode_gpus: int | None = None
    simulator: str = "aisim"


class SweepMeta(BaseModel):
    """Run-control facts for a companion sweep.

    `budget_exhausted` means a wall-clock search budget stopped the run before
    it could finish its window or grid. It does not mean the search was
    exhaustive. Trial spend is always visible in `max_trials` and `evaluated`;
    for a sampled sweep, `evaluated >= max_trials` means the trial budget was
    spent. BLIS also reports its search time budget here.
    """
    run_id: str | None = None
    algorithm: str | None = None
    seed: int | None = None
    max_trials: int | None = None
    evaluated: int | None = None
    feasible: int | None = None
    timed_out: int | None = None
    budget_exhausted: bool = False
    strict_sla: bool | None = None
    #: GPU range actually searched, resolved by the service from the model's
    #: fit floor. Clients must render this rather than derive a window.
    window_min_gpus: int | None = None
    window_max_gpus: int | None = None
    #: GPU sizes the search actually evaluated, ascending. A shortfall can be a
    #: budget truncation, so coverage is reported rather than implied by the
    #: window. None when no candidate was evaluated.
    evaluated_gpus: list[int] | None = None
    #: The configured candidate ceiling and the ceiling the selected search
    #: actually used. A simulator hardware limit can make the effective value
    #: lower than the configured one; an AISim fit floor that needs
    #: headroom can make it higher.
    configured_max_gpus: int | None = None
    effective_max_gpus: int | None = None
    #: Deployment modes the search actually covered, in contract order. A
    #: response can pick an aggregated winner from a search that also evaluated
    #: prefill/decode, so `chosen_mode` alone does not say what was explored.
    #: None when the simulator reported no search (for example a single point).
    modes_searched: list[Literal["agg", "disagg"]] | None = None
    #: A sweep that plans its points rather than sampling them reports what the
    #: grid it chose from held and why points were left out. `max_trials` is the
    #: full grid, `evaluated` what ran, and these account for the rest:
    #: `skipped_exact` points that could not change the frontier (more workers
    #: than requests in flight, or above a load that already missed a latency
    #: bound), `skipped_screened` points of topologies another topology beat at
    #: every anchor load (a heuristic), and `skipped_unrun` points the plan
    #: meant to run but the run cap or time budget stopped. None for a sampled
    #: sweep.
    skipped_exact: int | None = None
    skipped_screened: int | None = None
    skipped_unrun: int | None = None
    #: The loads every topology was screened at, and how many simulator runs
    #: went at once. None when the sweep reports neither.
    anchor_concurrency: list[int] | None = None
    parallelism: int | None = None


class RecommendConfig(BaseModel):
    total_gpus_needed: int | None = None
    replicas_needed: int | None = None
    num_total_gpus: int | None = None
    # Parallelism (agg only; None for disagg — see prefill/decode_config)
    tp: int | None = None
    pp: int | None = None
    dp: int | None = None
    moe_tp: int | None = None
    moe_ep: int | None = None
    cp: int | None = None
    bs: int | None = None
    ttft: float | None = None
    tpot: float | None = None
    request_latency: float | None = None
    concurrency: int | None = None
    request_rate: float | None = None
    tokens_per_second: float | None = None
    tokens_per_second_per_gpu: float | None = None
    tokens_per_second_per_user: float | None = None
    memory: float | None = None
    model: str | None = None
    system: str | None = None
    backend: str | None = None
    backend_version: str | None = None
    gemm: str | None = None
    kvcache: str | None = None
    fmha: str | None = None
    moe: str | None = None
    comm: str | None = None
    power_w: float | None = None
    # Optional detail sections (include=config / include=memory)
    serving_config: ServingConfig | None = None
    memory_breakdown: MemoryBreakdown | None = None
    engine: EngineSection | None = None
    # Disagg detail (present for disagg results)
    #: The inter-node fabric the disagg topology transferred KV over. Present
    #: only for a disaggregated result whose simulator models a fabric.
    fabric: str | None = None
    prefill_config: WorkerConfig | None = None
    decode_config: WorkerConfig | None = None
    mode: str = "agg"
    simulator: str = "aisim"
    provenance: SimulatorProvenance | None = None
    warnings: list[str] = Field(default_factory=list)


class CapacityOption(BaseModel):
    """One ranked deployment alternative for a concurrency-capacity run.

    The first option is the primary recommendation and is also returned as
    ``configs[0]``. ``configs`` remains a single-item list so clients that do
    not understand options keep their existing behaviour.
    """
    option_id: str
    rank: int
    role: Literal["minimum", "same_gpus", "larger", "disaggregated", "shortfall"]
    gpus_over_minimum: int
    config: RecommendConfig
    capacity: CapacityOutcome


class ReplayFileResponse(BaseModel):
    """One input file of a recorded run, relative to the bundle root."""

    path: str
    contents: str


class ReplayInvocationResponse(BaseModel):
    """One runnable unit: a command and the input files it reads."""

    id: str
    label: str
    #: Shell command, already quoted. Reads its input files from the bundle.
    command: str
    #: ``subprocess`` when this exact command ran; ``in_process`` when it is the
    #: equivalent CLI invocation for code the service called directly.
    execution: str
    #: Optional grouping the panel uses for a sub-tab (a pool, a window, a
    #: candidate). Absent when the run needs no grouping.
    group: str | None = None
    #: Set when this invocation reproduces one Pareto candidate, so a candidate
    #: row copies the command for its own shape.
    candidate_id: str | None = None
    notes: list[str] = Field(default_factory=list)
    files: list[ReplayFileResponse] = Field(default_factory=list)


class ReplayRecordResponse(BaseModel):
    """What one request executed, when the caller asked for ``include=debug``.

    The record travels with the response rather than being fetched by id: the
    service runs several worker processes, so a later request has no guarantee
    of reaching the worker that made the record.
    """

    endpoint: str
    simulator: str
    #: How the simulator ran: ``subprocess`` for an exact command,
    #: ``in_process`` for an equivalent one.
    execution: str
    created_at: float
    #: Releases and data revisions the run was made against. A value this
    #: deployment cannot report is null.
    versions: dict[str, str | None] = Field(default_factory=dict)
    #: What the run chose, in one line, when it had a choice to make.
    selection: str | None = None
    notes: list[str] = Field(default_factory=list)
    invocations: list[ReplayInvocationResponse] = Field(default_factory=list)
    #: ``run.sh``: every non-candidate invocation in execution order.
    script: str | None = None


class ConcurrencyTarget(BaseModel):
    """Whether a closed-loop answer filled the concurrency it was asked to size.

    Sizing a target concurrency means more than finding a shape whose latency
    fits: the engine must also admit that many requests at once. ``achieved`` is
    the mean in-flight count the winning replay measured, so a shape that
    queues most of the target is visible as a value below ``requested`` rather
    than being reported as the requested number.
    """
    requested: int
    #: Mean in-flight requests the winning replay sustained. Null when the
    #: simulator reported neither the field nor the rates needed to derive it.
    achieved: int | None = None
    #: `achieved >= requested` minus a ramp/drain allowance. Null when the
    #: simulator reported no measurement, so "could not verify" is distinct
    #: from a measured shortfall.
    met: bool | None


class RecommendResponse(BaseModel):
    configs: list[RecommendConfig]
    chosen_mode: str
    simulator: str = "aisim"
    search_summary: dict[str, Any] | None = None
    candidates: list[CandidateResponse] = Field(default_factory=list)
    views: CandidateViews | None = None
    #: The decision stage's prediction over the same Pareto Results, when the
    #: selected simulator reports one. The measured frontier stays authoritative.
    front: DecisionFrontReport | None = None
    demand: DemandOutcome | None = None
    capacity: CapacityOutcome | None = None
    capacity_options: list[CapacityOption] = Field(default_factory=list)
    #: Present only for a closed-loop min-GPU sizing request that stated a
    #: concurrency: the requested target beside the mean the replay achieved.
    concurrency_target: ConcurrencyTarget | None = None
    sweep: SweepMeta | None = None
    #: Present only when the request asked for `include=debug`: the commands and
    #: input files that reproduce this answer.
    debug: ReplayRecordResponse | None = None
    #: Present only when the request asked for `include=model_info`: the model
    #: architecture facts, or an explicit unavailable answer. Null when the run
    #: did not ask for them.
    model_info: ModelInfo | None = None


class EstimateResponse(BaseModel):
    """Single-point performance estimate for a given parallelism configuration."""
    ttft: float
    tpot: float
    #: The median over requests beside the means above, for a comparison with a
    #: benchmark's reported median. Null when the simulator reports none.
    ttft_p50: float | None = None
    tpot_p50: float | None = None
    request_latency_p50: float | None = None
    request_latency: float | None = None
    tokens_per_second: float | None = None
    tokens_per_second_per_gpu: float | None = None
    tokens_per_second_per_user: float | None = None
    memory: float | None = None
    concurrency: int | None = None
    tp: int | None = None
    pp: int | None = None
    dp: int | None = None
    moe_tp: int | None = None
    moe_ep: int | None = None
    system: str | None = None
    backend: str | None = None
    backend_version: str | None = None
    gemm: str | None = None
    kvcache: str | None = None
    power_w: float | None = None
    serving_config: ServingConfig | None = None
    memory_breakdown: MemoryBreakdown | None = None
    # The exact engine limits this estimate evaluated (`include=engine`).
    engine: EngineSection | None = None
    #: Every pool the run sized, as the simulator reported it. Empty when the
    #: simulator reported none.
    memory_pools: list[MemoryPool] = Field(default_factory=list)
    # Serving mode + disagg detail (present when mode='disagg')
    mode: str = "agg"
    prefill_config: WorkerConfig | None = None
    decode_config: WorkerConfig | None = None
    simulator: str = "aisim"
    provenance: SimulatorProvenance | None = None
    memory_unavailable_reason: str | None = None
    warnings: list[str] = Field(default_factory=list)
    #: Present only when the request asked for `include=debug`: the commands and
    #: input files that reproduce this estimate.
    debug: ReplayRecordResponse | None = None
    #: Present only when the request asked for `include=model_info`: the model
    #: architecture facts, or an explicit unavailable answer. Null when the run
    #: did not ask for them.
    model_info: ModelInfo | None = None


class MemoryRequest(BaseModel):
    model_path: str = Field(examples=["Qwen/Qwen3-32B"], description="HuggingFace model path or SDK model key.")
    system: str = Field(examples=["h200_sxm"], description="GPU system identifier.")
    backend: str = Field(default="vllm", description="Inference backend.")
    backend_version: str | None = Field(default=None, examples=[None])
    max_num_tokens: int = Field(default=8192)
    max_batch_size: int = Field(default=128)
    memory_fraction_kind: str = Field(default="of_total")
    #: Omitted when the caller wants the simulator's own default rather than a
    #: fraction it chose. AISim applies its documented 1.0; a simulator whose
    #: engine picks its own fraction keeps it.
    memory_fraction_value: float | None = Field(default=None, ge=0.0, le=1.0)
    tp_size: int = Field(default=1)
    pp_size: int = Field(default=1)
    attention_dp_size: int = Field(default=1)
    moe_tp_size: int | None = Field(default=None, gt=0)
    moe_ep_size: int | None = Field(default=None, gt=0)
    gemm_quant_mode: str | None = Field(default=None)
    moe_quant_mode: str | None = Field(default=None)
    kvcache_quant_mode: str | None = Field(default=None)
    fmha_quant_mode: str | None = Field(default=None)
    comm_quant_mode: str | None = Field(default=None)
    tolerance_fraction: float | None = Field(default=None)
    model_config_data: dict | None = Field(
        default=None,
        alias="model_config",
        examples=[None],
        description="Pre-fetched HuggingFace model config.json, used instead of the deployment's "
        "offline model cache. Leave null to use that cache; a model it does not hold "
        "needs its config sent here.",
    )
    simulator: str = Field(
        default="aisim",
        description="Simulator to use. Only simulators that report a memory capability accept this endpoint.",
    )
    engine: EngineSection | None = Field(
        default=None,
        description=(
            "An engine section a previous run reported (`include=engine`). The pool is sized "
            "from the limits of one role of that section, so a caller forwards what it saved "
            "instead of translating limits into the sizing fields above. The sizing fields "
            "(parallelism, quantization, batch and token limits, memory fraction, backend and "
            "its version, and the tolerance margin) come from the section and are refused beside "
            "it; `model_path` must "
            "name the section's model. A limit the section does not state is never guessed: "
            "`tensor_parallel_size` and `max_num_seqs` are required, and the served context "
            "falls back only to `isl + osl`."
        ),
    )
    role: Literal["agg", "prefill", "decode"] | None = Field(
        default=None,
        description=(
            "Which role of `engine` to size. Optional for an aggregated section; a "
            "disaggregated one is sized one role per request. Refused without `engine`."
        ),
    )
    isl: int | None = Field(
        default=None,
        gt=0,
        description=(
            "Input length of the workload the pool serves. With `osl`, the response reports "
            "the KV cache one request of that length holds as `kv_per_request_bytes`."
        ),
    )
    osl: int | None = Field(default=None, gt=0, description="Output length; see `isl`.")

    model_config = {"populate_by_name": True}

    @model_validator(mode="after")
    def _check_engine_fields(self) -> "MemoryRequest":
        if (self.isl is None) != (self.osl is None):
            raise ValueError("isl and osl describe one workload; send both or neither")
        if self.engine is None:
            if self.role is not None:
                raise ValueError("role names a role of an engine section; send `engine` with it")
            return self
        supplied = sorted(self.model_fields_set & _ENGINE_SUPPLIED_MEMORY_FIELDS)
        if supplied:
            raise ValueError(
                "engine supplies " + ", ".join(supplied)
                + "; send them only when sizing without an engine section"
            )
        return self


#: Request fields an engine section decides. Naming one beside `engine` would
#: describe a mix of two configurations, so the request is refused instead.
_ENGINE_SUPPLIED_MEMORY_FIELDS = frozenset({
    "backend",
    "backend_version",
    "max_num_tokens",
    "max_batch_size",
    "memory_fraction_kind",
    "memory_fraction_value",
    "tp_size",
    "pp_size",
    "attention_dp_size",
    "moe_tp_size",
    "moe_ep_size",
    "gemm_quant_mode",
    "moe_quant_mode",
    "kvcache_quant_mode",
    "fmha_quant_mode",
    "comm_quant_mode",
    "tolerance_fraction",
})


class MemoryResponse(BaseModel):
    total_gpu_capacity_bytes: int
    total_kv_size_bytes: int
    kv_size_per_token_bytes: int
    total_kv_size_tokens: int
    source: str
    memory_breakdown: MemoryBreakdown
    tolerance_adjusted: dict[str, Any] | None = None
    simulator: str = "aisim"
    #: The pool's own memory record, when the simulator reports one.
    pools: list[MemoryPool] = Field(default_factory=list)
    #: The role of the request's `engine` section this answer sized; null when
    #: the request described the pool with the sizing fields directly.
    role: Literal["agg", "prefill", "decode"] | None = None
    #: The KV cache one request of the stated `isl + osl` holds on one GPU
    #: (`kv_size_per_token_bytes` times that length). Null when the request
    #: stated no workload.
    kv_per_request_bytes: int | None = None
    #: Things the caller must know about the answer, such as an input that was
    #: not applied. Empty when there is nothing to report.
    warnings: list[str] = Field(default_factory=list)
    #: Present only when the request asked for `include=debug`: the snippet that
    #: reproduces this estimate, with the pins it was computed against.
    debug: ReplayRecordResponse | None = None


class _PredictionResult:
    """Small adapter around the SDK metrics consumed by ``post_predict``."""

    def __init__(self, summary: dict[str, Any]):
        self.summary = summary
        self.provenance: dict[str, Any] | None = None
        self.serving_config: dict[str, Any] | None = None
        self.warnings: list[str] = []
        # The compiled replay spec the run used. Present only when the caller
        # asked for `include=engine`, which reads its resolved engine limits.
        self.spec: Any | None = None
        self.spec_config: Any | None = None


class SystemDetail(BaseModel):
    id: str
    name: str
    vendor: str
    architecture: str
    memory_bytes: int
    tdp_watts: float
    gpus_per_node: int


# ─── Helpers ─────────────────────────────────────────────────────────────────

_COLUMN_MAP = {
    "tokens/s": "tokens_per_second",
    "tokens/s/gpu": "tokens_per_second_per_gpu",
    "tokens/s/user": "tokens_per_second_per_user",
    "num_total_gpus": "num_total_gpus",
    "version": "backend_version",
}

_INT_FIELDS = frozenset({
    "total_gpus_needed", "replicas_needed", "num_total_gpus",
    "tp", "pp", "dp", "moe_tp", "moe_ep", "cp", "bs", "concurrency",
})

_SM_ARCHITECTURE = {
    70: "volta",
    75: "turing",
    80: "ampere",
    86: "ampere",
    89: "ada-lovelace",
    90: "hopper",
    100: "blackwell",
    103: "blackwell",
    120: "blackwell",
}

#: Byte conversions for the units the BLIS catalog states chip facts in.
_GIB = 1024 ** 3
_TERABYTE = 1_000_000_000_000

_DEFAULT_GPU_MEMORY_UTILIZATION = 0.9
_DEFAULT_MAX_CANDIDATE_GPUS = 1024
_BACKEND_PUBLIC_IDS = {"vllm": "vllm", "sglang": "sglang", "trtllm": "tensorrt-llm"}
_BACKEND_SDK_IDS = {public: sdk for sdk, public in _BACKEND_PUBLIC_IDS.items()}


def _sdk_backend_id(backend: str) -> str:
    return _BACKEND_SDK_IDS.get(backend, backend)


def _backend_memory_fraction(backend: str, backend_version: str | None = None) -> float:
    from aisim_core.sdk.backends.factory import get_backend

    value = get_backend(_sdk_backend_id(backend)).get_default_free_gpu_memory_fraction(backend_version)
    return value if value is not None else _DEFAULT_GPU_MEMORY_UTILIZATION


def _backend_memory_fraction_kind(backend: str) -> str:
    from aisim_core.sdk.backends.factory import get_backend

    return "of_free" if get_backend(_sdk_backend_id(backend)).memory_fraction_of_free() else "of_total"


def _backend_runtime_memory_field(backend: str) -> str:
    return {
        "vllm": "gpu_memory_utilization",
        "sglang": "mem_fraction_static",
        "trtllm": "free_gpu_memory_fraction",
        "tensorrt-llm": "free_gpu_memory_fraction",
    }.get(backend, "memory_fraction")


def _version_sort_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", version))


def _current_or_newest(slots: dict[str, str] | None, versions: list[str]) -> str | None:
    """The version a system completed, not the newest one anyone declared.

    Slots are absent when the SDK ships no version gate, where the newest
    declared version is the best available answer.
    """
    if slots and slots.get("current"):
        return slots["current"]
    return max(versions, key=_version_sort_key) if versions else None


def _declared_versions(system: str, backend: str) -> list[str]:
    """Literal backend versions declared for a system, oldest first.

    Mirrors the per-system list ``/backends`` publishes, so a fallback can
    never offer a version the SDK does not ship data for.
    """
    try:
        supported = get_supported_databases().get(system, {})
    except Exception:
        logger.warning("Could not read the supported databases for %s", system, exc_info=True)
        return []
    return sorted(supported.get(_sdk_backend_id(backend), []) or [], key=_version_sort_key)


def _system_default_version(system: str, backend: str) -> str | None:
    """The literal version an omitted ``backend_version`` resolves to.

    ``/backends`` documents this as ``system_defaults[system]``. Resolving it
    here with the same rule lets a prediction report the version it actually
    used instead of echoing the caller's blank.
    """
    versions = _declared_versions(system, backend)
    if not versions:
        return None
    try:
        slots = get_version_slots(system, _sdk_backend_id(backend))
    except Exception:
        slots = None
    return _current_or_newest(slots, versions)


class _noop_context:
    def __init__(self, model_path: str):
        self._path = model_path

    def __enter__(self):
        return self._path

    def __exit__(self, *args):
        pass


class _tempdir_context:
    def __init__(self, model_path: str, config_dict: dict):
        self._original = model_path
        self._config = config_dict
        self._tmpdir: Any = None

    def __enter__(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        config_path = Path(self._tmpdir.name) / "config.json"
        config_path.write_text(json.dumps(self._config))
        return self._tmpdir.name

    def __exit__(self, *args):
        if self._tmpdir:
            self._tmpdir.cleanup()


def _with_model_config(model_path: str, config_dict: dict | None):
    # An empty dict carries no usable config — treat anything falsy as
    # "not supplied" so the SDK resolves the model itself instead of loading a
    # bogus config.json. (A non-empty but invalid config, such as Swagger UI's
    # {"additionalProp1": {}} placeholder, still reaches the SDK and surfaces as
    # a clear 422 via the KeyError branch in _common_error_handler.)
    if not config_dict:
        return _noop_context(model_path)
    return _tempdir_context(model_path, config_dict)


def _model_config_context(req: Any, effective_path: str | None):
    """The request's captured model path, or today's per-call model context.

    A captured path is the one immutable config source the whole request uses,
    so evaluation and metadata cannot resolve the model twice. Without a
    capture, each helper keeps its existing behaviour of opening the caller's
    supplied config or reading the model id.
    """
    if effective_path is not None:
        return _noop_context(effective_path)
    return _with_model_config(req.model_path, req.model_config_data)


def _request_memory_breakdown(
    req: Any, effective_path: str | None, *args: Any, **kwargs: Any
) -> MemoryBreakdown | None:
    """Memory terms for the config this request evaluated.

    ``effective_path`` is the captured model path when the request asked for
    model facts. Without a capture, a supplied ``model_config_data`` is opened
    for the call, so enrichment reads the caller's config instead of resolving
    the original model id past it.
    """
    with _model_config_context(req, effective_path) as model_path:
        return _build_memory_breakdown(model_path, *args, **kwargs)


def _coerce_int(val: Any) -> int | None:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _coerce_float(val: Any) -> float | None:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _inclusive_tpot(ttft: float | None, tpot: float | None, osl: int) -> float | None:
    """Spread TTFT across all output tokens: (ttft + tpot * (osl - 1)) / osl.

    Presentation-only transform for benchmark-comparable TPOT (e.g. GuideLLM).
    Returns ``tpot`` unchanged when inputs are insufficient.
    """
    if ttft is None or tpot is None or osl <= 0:
        return tpot
    return (ttft + tpot * (osl - 1)) / osl


def _aisimulate_runner_factory():
    from aisim.stack import resolve_runner_factory

    return resolve_runner_factory("engine")


def _positive_int_env(name: str, default: int) -> int:
    """Read a positive integer env var, falling back on missing/invalid values.

    A malformed or non-positive setting must not fail every request that reads
    it (the same contract as AISIMULATORS_MAX_CANDIDATE_GPUS).
    """
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _max_candidate_gpus() -> int:
    return _positive_int_env("AISIMULATORS_MAX_CANDIDATE_GPUS", _DEFAULT_MAX_CANDIDATE_GPUS)


#: Wall-clock budget for discovering the model fit floor. Discovery may raise
#: the enumeration budget above the configured candidate ceiling when a very
#: large model needs more headroom, so this bounds the doubling loop rather
#: than the GPU count.
_FIT_DISCOVERY_BUDGET_S = 15
#: Wall-clock budget for the whole min_gpus search: fit-floor discovery plus
#: every window and every backend-version attempt. Kept below the gateway
#: timeout so the caller receives the best observed result instead of a proxy
#: timeout.
_MIN_GPUS_SEARCH_BUDGET_S = 70
#: Do not start another min_gpus window with less time than this remaining.
_MIN_GPUS_MIN_WINDOW_S = 5
#: Minimum headroom above the fit floor for the first search window. A small
#: model starts at the historical 16-GPU sweep; a larger one starts at twice
#: its floor so the sweep's smallest-first ordering can find the minimum.
_AUTO_WINDOW_MIN_GPUS = 16
#: Default cap on min_gpus trials for one window. The window's own upper bound
#: sets the budget (one trial per candidate GPU) up to this cap, so a wide
#: window is sampled properly while a narrow one stays cheap.
_MIN_GPUS_MAX_TRIALS = 32
#: Floor on min_gpus trials when a closed-loop replay is longer than the old
#: fixed-request run. A window still has to be a search, not a single sample.
_MIN_GPUS_MIN_TRIALS = 8
#: Concurrent candidate evaluations for one min_gpus window.
_MIN_GPUS_PARALLELISM = 4
#: Per-candidate replay timeout for one min_gpus window.
_MIN_GPUS_CANDIDATE_TIMEOUT_S = 30
#: Runtime envelope the SDK sweep uses when deciding whether a shape can hold
#: one sequence: engine `max_num_tokens` / `max_num_seqs` log-range defaults and
#: SGLang's lower memory fraction. Fit-floor discovery must use the same
#: envelope or it will disagree with the sweep about the smallest workable
#: shape. Mirrors ``_role_runtime()`` in ``aisimulate.sweeper.search_space``.
_SWEEP_RUNTIME_MAX_NUM_TOKENS = 32768
_SWEEP_RUNTIME_MAX_BATCH_SIZE = 1024
_SWEEP_RUNTIME_SGLANG_MEMORY_FRACTION = 0.88
_SWEEP_RUNTIME_DEFAULT_MEMORY_FRACTION = 0.9


def _fit_discovery_budget_seconds() -> int:
    return _positive_int_env("FIT_DISCOVERY_BUDGET_S", _FIT_DISCOVERY_BUDGET_S)


def _min_gpus_search_budget_seconds() -> int:
    return _positive_int_env("MIN_GPUS_SEARCH_BUDGET_S", _MIN_GPUS_SEARCH_BUDGET_S)


def _min_gpus_max_trials() -> int:
    return _positive_int_env("MIN_GPUS_MAX_TRIALS", _MIN_GPUS_MAX_TRIALS)


def _min_gpus_parallelism() -> int:
    return _positive_int_env("MIN_GPUS_PARALLELISM", _MIN_GPUS_PARALLELISM)


def _min_gpus_candidate_timeout_seconds() -> int:
    return _positive_int_env("MIN_GPUS_CANDIDATE_TIMEOUT_S", _MIN_GPUS_CANDIDATE_TIMEOUT_S)


def _sweep_runtime_envelope(backend: str) -> tuple[int, int, float]:
    """Runtime knobs the SDK sweep uses for KV-feasibility (tokens, batch, mem)."""
    memory_fraction = (
        _SWEEP_RUNTIME_SGLANG_MEMORY_FRACTION
        if _sdk_backend_id(backend) == "sglang"
        else _SWEEP_RUNTIME_DEFAULT_MEMORY_FRACTION
    )
    return (
        _SWEEP_RUNTIME_MAX_NUM_TOKENS,
        _SWEEP_RUNTIME_MAX_BATCH_SIZE,
        memory_fraction,
    )


def _effective_search_ceiling(configured: int, fit_floor: int) -> int:
    """Search ceiling: the configured limit, raised only when the fit floor needs it.

    A model whose smallest single-replica shape is at or above the configured
    candidate ceiling would otherwise have no room to search. The service
    guarantees at least twice the floor in that case, but never lowers the
    configured ceiling for small-floor workloads.
    """
    return max(configured, fit_floor * 2)


#: Simulated traffic per demand run: `requests_per_load_unit × offered rate`.
#: The replay window must scale with the rate; a fixed request count would
#: measure a different (shorter) window at every target.
_DEMAND_REQUESTS_PER_LOAD_UNIT = 5
#: Waves of requests a closed-loop sizing trial replays per concurrency slot.
#: A trial must fill every slot it claims to evaluate. The old ceiling of 32
#: requests stopped filling slots above ~30, so `/recommend` returned the same
#: configuration for every target concurrency above that. Wall-clock cost grows
#: with this multiplier (one mean request latency per wave), so it is a budget,
#: not a fidelity dial: raising it costs time per candidate.
_CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT = 6
#: Hard ceiling on one closed-loop trial, independent of the target. Bounds a
#: very large concurrency so a single candidate cannot outlast the search.
_CLOSED_LOOP_MAX_REQUESTS = 4096
#: Wall-clock budget for the whole demand search. A demand run grows its GPU
#: window rather than sampling one enormous window, so several bounded sweeps
#: share this budget. Kept below the gateway timeout so the caller still gets
#: the best observed result instead of a proxy timeout.
_DEMAND_SEARCH_BUDGET_S = 50
#: Width of the first demand window. Bands are contiguous and each next upper
#: bound doubles until the offered rate is met, the effective ceiling is
#: reached, or the time budget is spent. This is a search starting point, not a
#: GPU cap: the ceiling still applies.
_DEMAND_WINDOW_START_GPUS = 8
#: Do not start another demand window with less time than this remaining.
_DEMAND_MIN_WINDOW_S = 5
_DEFAULT_SWEEP_SEED = 42


def _sweep_algorithm() -> str:
    """Sweep sampler. `random` is the default: the budgets here are far too
    small for a GP to learn much, and the local GP designer flips JAX's global
    float64 setting in a long-lived service process. Override for A/B tests."""
    raw = os.environ.get("PARETO_ALGORITHM", "").strip().lower()
    return raw if raw in {"bayesian", "random"} else "random"


def _sweep_seed() -> int:
    raw = os.environ.get("SWEEP_SEED")
    if raw is None:
        return _DEFAULT_SWEEP_SEED
    try:
        value = int(raw)
    except ValueError:
        return _DEFAULT_SWEEP_SEED
    return value if value >= 0 else _DEFAULT_SWEEP_SEED


def _demand_requests_per_load_unit() -> int:
    return _positive_int_env("DEMAND_REQUESTS_PER_LOAD_UNIT", _DEMAND_REQUESTS_PER_LOAD_UNIT)


def _closed_loop_requests_per_load_unit() -> int:
    return _positive_int_env(
        "CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT", _CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT
    )


def _closed_loop_max_requests() -> int:
    return _positive_int_env("CLOSED_LOOP_MAX_REQUESTS", _CLOSED_LOOP_MAX_REQUESTS)


def _closed_loop_stop_requests(concurrency: int) -> int:
    """Requests one closed-loop sizing trial generates.

    Every concurrency slot must fill at least once, so the count grows with the
    target instead of stopping at a fixed ceiling. The cap bounds a single
    trial's wall-clock cost when the target is very large.
    """
    return min(
        max(1, concurrency * _closed_loop_requests_per_load_unit()),
        _closed_loop_max_requests(),
    )


def _configured_concurrency(req: RecommendRequest) -> int:
    """The closed-loop in-flight cap a request asks the simulator to fill."""
    return int(req.target_concurrency or 1)


def _closed_loop_replay_factor(req: RecommendRequest) -> float:
    """How much longer a closed-loop trial is than the old fixed-request run.

    The previous ceiling of 32 requests made a high-concurrency trial replay
    less than one wave. A trial now replays
    `_closed_loop_stop_requests / concurrency` waves, so a window samples fewer
    candidates to stay inside the same wall-clock budget. The floor on trials
    keeps a window a search rather than a single sample; a spent budget stays
    visible in `sweep.max_trials` and `sweep.evaluated`.
    """
    if req.objective != "min_gpus" or req.sla_mode != "enforce" or req.target_request_rate is not None:
        return 1.0
    concurrency = _configured_concurrency(req)
    if concurrency <= 0:
        return 1.0
    before = max(4, min(32, concurrency * 4)) / concurrency
    after = _closed_loop_stop_requests(concurrency) / concurrency
    return max(1.0, after / max(before, 1e-9))


def _demand_offered_requests(rate: float) -> int:
    """Requests one demand replay generates.

    Mirrors the pinned SDK's `Workload.resolved_request_count` for the
    open-loop synthetic traffic this service sends: the stop ratio becomes
    `num_request_ratio`, so the count is `max(1, round(num_request_ratio *
    request_rate))`. Both sides use Python's `round` on the same floats, so the
    mirror is exact.

    Guarded by `test_demand_offered_requests_matches_sdk`, which compares
    against the installed SDK and skips when the wheel is unavailable.
    """
    return max(1, round(_demand_requests_per_load_unit() * rate))


def _demand_search_budget_seconds() -> int:
    return _positive_int_env("DEMAND_SEARCH_BUDGET_S", _DEMAND_SEARCH_BUDGET_S)


def _demand_start_window_gpus() -> int:
    return _positive_int_env("DEMAND_WINDOW_START_GPUS", _DEMAND_WINDOW_START_GPUS)


def _effective_gpu_window(req: "RecommendRequest") -> tuple[int, int]:
    """Default GPU window for objectives the service does not fit-resolve.

    The public request has no window fields: the service owns the search range.
    Objectives that start from the model's fit floor pass an explicit window
    internally; capacity and demand use this full configured range.
    """
    return 1, _max_candidate_gpus()


def _demand_gpu_windows(req: "RecommendRequest") -> list[tuple[int, int]]:
    """Windows a demand search tries, smallest first and non-overlapping.

    A demand sweep cannot use the SDK's smallest-first ordering: `min_gpus` is
    rejected without an SLA, so the search is driven by `throughput_per_gpu`
    and samples the whole GPU range uniformly. Sampling 16 trials from a
    thousand-shape space effectively randomises the cluster size. Bounding the
    first window keeps every candidate near the low end, and widening it only
    when the rate is unmet grows the search instead of skipping over it.

    Bands are contiguous with a doubling upper bound — `(1, 8)`, `(9, 16)`,
    `(17, 32)` — so no window re-samples a size an earlier window already
    ruled out. Overlapping bands spent trials on shapes the ladder had already
    measured, and the post-hoc dedupe could not recover that spend.
    """
    lower_limit, ceiling = _effective_gpu_window(req)
    first_upper = min(ceiling, lower_limit + max(1, _demand_start_window_gpus()) - 1)
    windows: list[tuple[int, int]] = []
    lower = lower_limit
    upper = first_upper
    while lower <= ceiling:
        windows.append((lower, upper))
        if upper >= ceiling:
            break
        lower = upper + 1
        # The next boundary doubles, so each band's width grows geometrically.
        upper = min(ceiling, max(lower, upper * 2))
    return windows or [(lower_limit, min(ceiling, lower_limit))]


def _is_no_viable_config(error: Exception) -> bool:
    """True when a GPU window is simply too small to hold the model."""
    if isinstance(error, NoFeasibleConfigError) or error.__class__.__name__ == "NoViableParallelConfig":
        return True
    message = str(error)
    return (
        "NoViableParallelConfig" in message
        or "no deployment_mode has a viable parallel config" in message
    )


#: Trials in one Pareto sweep that has no latency bound. A trial takes about 6 s
#: and eight run at once, so forty is five waves, about 30 s, and at most 40 s
#: when every trial reaches its candidate timeout. Every trial of such a sweep
#: is a feasible point, and the frontier keeps growing with the sample (about 8
#: points at 20 trials, about 11 at 40 on the same case).
_PARETO_DEFAULT_TRIALS = 40

#: Trials in one Pareto sweep that enforces a latency bound. Its load is drawn
#: on a log scale (see `_PARETO_SLA_LOAD`), which puts most trials where the
#: bound can hold, so the frontier saturates sooner: about 4 points at 20
#: trials, 5 to 6 at 30 and no more at 40 on the same cases. Thirty is about
#: four waves of eight trials, or 24 s.
_PARETO_SLA_TRIALS = 30

#: Load of a Pareto sweep with no latency bound, as a fraction of the candidate's
#: KV capacity, drawn uniformly. Every point is feasible, so a spread across
#: the whole range is what widens the frontier.
_PARETO_LOAD: dict[str, Any] = {"range": {"min": 0.1, "max": 0.9}}

#: Load of a Pareto sweep that enforces a latency bound. A candidate meets a
#: TTFT/TPOT bound only at a small fraction of its KV capacity (concurrency in
#: the tens, where the uniform range puts it in the hundreds to thousands), so a
#: uniform draw over 0.1-0.9 made about 5% of 40 trials feasible and none at a
#: tight bound. A log scale down to 0.002 makes about half of them feasible and
#: reaches the tight bound; a one-request floor in the SDK keeps the lowest
#: loads valid.
_PARETO_SLA_LOAD: dict[str, Any] = {"range": {"min": 0.002, "max": 0.9, "scale": "log"}}


def _recommendation_trial_budget(
    objective: str,
    window_max_gpus: int,
    *,
    replay_factor: float = 1.0,
    sla_enforced: bool = False,
) -> tuple[int, int, int]:
    """Return `(max_trials, parallelism, candidate_timeout_seconds)`.

    The trial budget is split across the searched deployment modes, so these
    are totals, not per-mode counts. `replay_factor` divides the candidate
    count when each candidate replays a longer closed-loop load than the old
    fixed-request run, keeping the window inside the same wall-clock budget.
    """
    narrow_window = window_max_gpus == 1
    if objective == "pareto":
        # A one-GPU window has no room for P/D, so the full sweep budget would
        # only repeat equivalent aggregate trials.
        return (
            1
            if narrow_window
            else _positive_int_env(
                "PARETO_MAX_TRIALS",
                _PARETO_SLA_TRIALS if sla_enforced else _PARETO_DEFAULT_TRIALS,
            ),
            1 if narrow_window else _positive_int_env("PARETO_PARALLELISM", 8),
            _positive_int_env("PARETO_CANDIDATE_TIMEOUT_S", 8),
        )
    if objective == "throughput_demand":
        # Demand runs replay open-loop traffic, which is heavier per candidate
        # than a closed-loop sizing trial, so they get their own budget.
        return (
            1 if narrow_window else _positive_int_env("DEMAND_MAX_TRIALS", 16),
            1 if narrow_window else _positive_int_env("DEMAND_PARALLELISM", 4),
            _positive_int_env("DEMAND_CANDIDATE_TIMEOUT_S", 15),
        )
    if window_max_gpus == 1:
        # A one-GPU window cannot host P/D and needs only one trial.
        return 1, 1, _min_gpus_candidate_timeout_seconds()
    # Draw the budget from this window's own upper bound so a wide first window
    # gets enough samples to find its smallest feasible shape. Time slicing in
    # the ladder can still shrink the actual trials; the cap keeps a large
    # ceiling from turning one window into an unbounded sweep.
    max_trials = min(_min_gpus_max_trials(), max(8, window_max_gpus))
    if replay_factor > 1.0:
        # The floor keeps a longer replay from collapsing the window to a
        # single sample, but it must not raise a budget the caller (or the
        # deployment) set below it.
        floor = min(_MIN_GPUS_MIN_TRIALS, max_trials)
        max_trials = max(floor, int(max_trials / replay_factor))
    parallelism = min(_min_gpus_parallelism(), max_trials)
    return max_trials, parallelism, _min_gpus_candidate_timeout_seconds()


#: Pareto sweeps are synchronous and can outlive the request that started them.
#: Bound how many run at once per worker process so abandoned sweeps cannot
#: occupy an unbounded number of threadpool slots. The limit is read lazily so
#: a deployment (or a test) can change it without a restart.
_PARETO_SLOT_LOCK = threading.Lock()
_PARETO_SLOTS: threading.BoundedSemaphore | None = None
_PARETO_SLOTS_SIZE = 0


def _pareto_slots() -> threading.BoundedSemaphore:
    global _PARETO_SLOTS, _PARETO_SLOTS_SIZE
    size = _positive_int_env("PARETO_MAX_CONCURRENCY", 2)
    with _PARETO_SLOT_LOCK:
        if _PARETO_SLOTS is None or _PARETO_SLOTS_SIZE != size:
            _PARETO_SLOTS = threading.BoundedSemaphore(size)
            _PARETO_SLOTS_SIZE = size
        return _PARETO_SLOTS


#: Deployment modes as the public contract names them. The SDK spells them
#: "aggregated"/"disaggregated"; those names never reach the API payload. The
#: literal tuple is what makes the accumulators type-check against `SweepMeta`.
_DEPLOYMENT_MODES: tuple[Literal["agg"], Literal["disagg"]] = ("agg", "disagg")
_SDK_DEPLOYMENT_MODES: dict[Literal["agg", "disagg"], str] = {
    "agg": "aggregated",
    "disagg": "disaggregated",
}


def _aisimulate_search_modes(
    req: RecommendRequest,
    window: tuple[int, int],
) -> list[Literal["agg", "disagg"]]:
    """Deployment modes one AISim GPU window searches.

    A one-GPU total window cannot contain a disaggregated deployment: it needs
    at least one prefill and one decode GPU. An aggregated serving mode searches
    that deployment only. A Pareto sweep keeps both modes; request validation
    rejects a mode with Pareto, so that guard only protects configs a test
    builds directly.
    """
    window_max_gpus = window[1]
    aggregate_only = req.mode == "agg" and req.objective != "pareto"
    return ["agg"] if window_max_gpus == 1 or aggregate_only else ["agg", "disagg"]


def _merge_search_modes(
    covered: list[Literal["agg", "disagg"]],
    window: list[Literal["agg", "disagg"]],
) -> list[Literal["agg", "disagg"]]:
    """Union of modes searched, in contract order, across a window ladder."""
    return [mode for mode in _DEPLOYMENT_MODES if mode in covered or mode in window]


def _reported_search_modes(reported: Any) -> list[Literal["agg", "disagg"]] | None:
    """Normalise a simulator's own search-mode report into contract values.

    A simulator that reports an unknown spelling gets no field rather than a
    guessed one, so a client can tell "not reported" from "searched one mode".
    """
    if not isinstance(reported, (list, tuple)):
        return None
    modes = [mode for mode in _DEPLOYMENT_MODES if any(item == mode for item in reported)]
    return modes or None


def _count_or_none(*counts: Any) -> int | None:
    """The sum of the counts a summary reported, or None when it reported none."""
    reported = [count for count in counts if isinstance(count, int) and not isinstance(count, bool)]
    return sum(reported) if reported else None


def _reported_evaluated_gpus(reported: Any) -> list[int] | None:
    """Normalise a simulator's own evaluated-GPU report into ascending sizes.

    A simulator that reports nothing gets no field rather than an empty list,
    so a client can tell "no search" from "searched no GPUs".
    """
    if not isinstance(reported, (list, tuple)):
        return None
    sizes = {
        int(item)
        for item in reported
        if isinstance(item, (int, float)) and not isinstance(item, bool) and item > 0
    }
    return sorted(sizes) or None


#: Candidate topologies name a deployment mode the way the SDK configures it.
_MODE_FROM_TOPOLOGY: dict[str, Literal["agg", "disagg"]] = {
    "agg": "agg",
    "disagg": "disagg",
    "aggregated": "agg",
    "disaggregated": "disagg",
}


def _evaluated_search_modes(
    result: Any,
    configured: list[Literal["agg", "disagg"]],
) -> list[Literal["agg", "disagg"]]:
    """Deployment modes the SDK's candidate ledger shows it evaluated.

    A window can be configured for both modes and still run one: the SDK skips
    a deployment mode with no viable configuration and evaluates the other.
    Every candidate records the mode it was built for in
    ``provenance.topology``, so the ledger is the evidence of coverage. A ledger
    with no topology reports nothing about modes, so the configured list is the
    only statement available in that case.
    """
    evaluated: set[str] = set()
    for record in getattr(result, "candidates", None) or []:
        topology = getattr(getattr(record, "provenance", None), "topology", None)
        if not isinstance(topology, dict):
            continue
        mode = _MODE_FROM_TOPOLOGY.get(str(topology.get("deployment_mode")))
        if mode is not None:
            evaluated.add(mode)
    if not evaluated:
        return list(configured)
    return [mode for mode in _DEPLOYMENT_MODES if mode in evaluated]


def _aisimulate_recommendation_config(
    req: RecommendRequest,
    *,
    window: tuple[int, int] | None = None,
    model_path: str | None = None,
    max_trials_override: int | None = None,
    parallelism_override: int | None = None,
    candidate_timeout_override: int | None = None,
) -> Any:
    from aisim.config.cli import CoreRecommendationConfig

    context_length = req.max_seq_len or req.isl + req.osl
    window_min_gpus, window_max_gpus = window or _effective_gpu_window(req)
    if window_min_gpus > window_max_gpus:
        raise ValueError("The resolved GPU window is empty.")
    # A one-GPU total window cannot contain a disaggregated deployment: it
    # requires at least one prefill and one decode GPU. Narrow windows also
    # need a small trial budget so a window ladder does not spend its full
    # per-window timeout on redundant optimizer trials.
    is_pareto = req.objective == "pareto"
    is_demand = req.objective == "throughput_demand"
    modes = [
        _SDK_DEPLOYMENT_MODES[mode]
        for mode in _aisimulate_search_modes(req, (window_min_gpus, window_max_gpus))
    ]
    max_trials, parallelism, candidate_timeout_seconds = _recommendation_trial_budget(
        req.objective,
        window_max_gpus,
        sla_enforced=req.sla_mode == "enforce",
    )
    # A demand ladder shares one wall-clock budget across several windows and
    # shrinks each window's trial budget to fit the time that remains.
    if max_trials_override is not None:
        max_trials = max(1, max_trials_override)
    if parallelism_override is not None:
        parallelism = max(1, parallelism_override)
    # The SDK requires at least one trial per active deployment branch, and a
    # per-window budget must not disagree with the parallelism it is paired
    # with. Clamp both together so an override cannot make the config invalid.
    max_trials = max(len(modes), max_trials)
    parallelism = min(parallelism, max_trials)
    if candidate_timeout_override is not None:
        candidate_timeout_seconds = max(1, candidate_timeout_override)
    concurrency = _configured_concurrency(req)
    has_rate = req.target_request_rate is not None
    if is_pareto:
        load: dict[str, Any] = {
            "type": "kv_capacity_fraction",
            "fraction": deepcopy(_PARETO_SLA_LOAD if req.sla_mode == "enforce" else _PARETO_LOAD),
        }
        stop: dict[str, Any] = {"requests_per_load_unit": _demand_requests_per_load_unit()}
    elif has_rate:
        # Open-loop traffic: the request count must scale with the offered
        # rate. A concurrency-derived stop sends a fixed handful of requests,
        # which measures almost nothing at production rates.
        load = {"type": "constant_rate", "requests_per_second": req.target_request_rate}
        stop = {"requests_per_load_unit": _demand_requests_per_load_unit()}
    else:
        load = {"type": "concurrency", "concurrency": concurrency}
        # The request count scales with the slots, so a target above the old
        # fixed ceiling is actually simulated at that concurrency.
        stop = {"requests": _closed_loop_stop_requests(concurrency)}
    workers: dict[str, Any] = {
        "aggregated": {"parallelism": {"preset": "default"}},
    }
    if "disaggregated" in modes:
        workers.update({
            "prefill": {
                "parallelism": {"preset": "default"},
                **({"context_length": req.prefill_max_seq_len} if req.prefill_max_seq_len else {}),
            },
            "decode": {
                "parallelism": {"preset": "default"},
                **({"context_length": req.decode_max_seq_len} if req.decode_max_seq_len else {}),
            },
        })
    engine: dict[str, Any] = {
        "model": model_path or req.model_path,
        "hardware": req.system,
        "backend": _sdk_backend_id(req.backend),
        "backend_version": req.backend_version,
        "database_mode": req.database_mode,
        "context_length": context_length,
        "mode": {"choices": modes},
        "workers": workers,
    }
    # Omission means AISim models no P/D transfer delay. Only add the
    # engine block when the caller explicitly chose a bandwidth; never invent a
    # fabric default.
    if is_pareto and req.kv_transfer_bandwidth_gb_per_second is not None:
        engine["kv_transfer"] = {
            "bandwidth_gb_per_second": req.kv_transfer_bandwidth_gb_per_second,
            "timing_mode": "destination_missing",
        }
    optimization: dict[str, Any]
    if is_pareto:
        optimization = {
            "target": "pareto",
            # SLO-mode frontiers only contain candidates that clear the SLA;
            # demand-mode frontiers sweep capacity and must not filter on one.
            "strict_sla": req.sla_mode == "enforce",
            "constraints": {
                "min_candidate_gpus": window_min_gpus,
                "max_candidate_gpus": window_max_gpus,
            },
        }
    elif is_demand:
        optimization = {
            # A fixed offered rate is explored best by efficiency: compliant
            # configs all report the offered throughput, so treating GPUs as the
            # denominator ranks the smallest compliant cluster first. The
            # service still filters the ledger by achieved rate before picking.
            "target": "throughput_per_gpu",
            "strict_sla": False,
            "constraints": {
                "min_candidate_gpus": window_min_gpus,
                "max_candidate_gpus": window_max_gpus,
            },
        }
    else:
        optimization = {
            "target": "min_gpus",
            "strict_sla": True,
            "constraints": {
                "min_candidate_gpus": window_min_gpus,
                "max_candidate_gpus": window_max_gpus,
                **({"min_goodput_rps": req.target_request_rate} if req.target_request_rate is not None else {}),
            },
        }
    evaluation: dict[str, Any] = {}
    if req.sla_mode == "enforce":
        evaluation["sla"] = (
            {"e2e_ms": req.request_latency}
            if req.request_latency is not None
            else {"ttft_ms": req.ttft, "itl_ms": req.tpot}
        )
    raw: dict[str, Any] = {
        "traffic": {
            "source": {
                "type": "synthetic",
                "input_tokens": req.isl,
                "output_tokens": req.osl,
                "cached_prefix_tokens": req.prefix,
            },
            "load": load,
            "stop": stop,
        },
        "engine": engine,
        "evaluation": evaluation,
        "optimization": optimization,
        "optimizer": {
            "algorithm": _sweep_algorithm(),
            "seed": _sweep_seed(),
            "max_trials": max_trials,
            "parallelism": parallelism,
            "candidate_timeout_seconds": candidate_timeout_seconds,
        },
    }
    recorder = active_recorder()
    if recorder is not None:
        recorder.recommendation(
            raw,
            # The response reports the window the whole ladder resolved; each
            # attempt's own config is what reproduces that attempt.
            label=f"GPU window {window_min_gpus}-{window_max_gpus}",
            group="Search windows",
        )
    return CoreRecommendationConfig.model_validate(raw)


def _resolve_moe_widths(
    tp: int | None,
    attention_dp: int | None,
    moe_tp: int | None,
    moe_ep: int | None,
) -> tuple[int, int]:
    """Resolve the FFN/expert width pair for one worker role.

    AISim requires ``tp * attention_dp * cp == moe_tp * moe_ep`` for every
    model family that can host MoE layers, including dense variants of those
    families (dense Gemma 4 is one). Treating two omitted widths as ``1 x 1``
    therefore fails at any attention width greater than one.

    When the caller supplies neither width, state the default layout
    explicitly: tensor-shard the FFN/expert block across the attention group
    with no expert parallelism. Explicit values are preserved. When only one
    width is supplied, derive the other when it divides the attention width;
    otherwise keep 1 so the SDK reports the precise invariant error rather than
    a validation failure.
    """
    attention_width = (tp or 1) * (attention_dp or 1)
    if moe_tp is None and moe_ep is None:
        return attention_width, 1
    if moe_tp is None:
        assert moe_ep is not None
        return (
            attention_width // moe_ep if attention_width % moe_ep == 0 else 1,
            moe_ep,
        )
    if moe_ep is None:
        return (
            moe_tp,
            attention_width // moe_tp if attention_width % moe_tp == 0 else 1,
        )
    return moe_tp, moe_ep


def _validate_quant_modes(req: EstimateRequest) -> None:
    """Refuse a quantization mode the simulator's SDK does not name.

    The SDK resolves each mode with ``Enum[name]``, whose ``KeyError`` the
    shared handler reports as an incomplete ``model_config``. That sends a
    caller to fix the model when the setting they chose is the problem, so name
    the field and the values the SDK accepts instead of letting the lookup
    fail.
    """
    from aisim_core.quantization import (
        GEMMQuantMode,
        KVCacheQuantMode,
        MoEQuantMode,
    )

    for field, value, modes in (
        ("gemm_quant_mode", req.gemm_quant_mode, GEMMQuantMode),
        ("moe_quant_mode", req.moe_quant_mode, MoEQuantMode),
        ("kvcache_quant_mode", req.kvcache_quant_mode, KVCacheQuantMode),
    ):
        if value is None:
            continue
        supported = sorted(member.name for member in modes)
        if value not in supported:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"Unsupported {field}={value!r}; this simulator accepts: "
                    f"{', '.join(supported)}. Omit it to use the model's own format."
                ),
            )


def _aisimulate_prediction_config(req: EstimateRequest) -> dict[str, Any]:
    _validate_quant_modes(req)

    from aisim.config.cli import CorePredictionConfig

    def worker(role: str) -> dict[str, Any]:
        if role == "agg":
            tp, pp, dp, moe_tp, moe_ep, batch = (
                req.tp_size, req.pp_size, req.attention_dp_size, req.moe_tp_size, req.moe_ep_size, req.batch_size
            )
            context = req.max_seq_len or req.isl + req.osl
        else:
            tp = req.prefill_tp_size if role == "prefill" else req.decode_tp_size
            pp = req.prefill_pp_size if role == "prefill" else req.decode_pp_size
            dp = req.attention_dp_size
            moe_tp = (
                req.prefill_moe_tp_size if role == "prefill" else req.decode_moe_tp_size
            ) or req.moe_tp_size
            moe_ep = (
                req.prefill_moe_ep_size if role == "prefill" else req.decode_moe_ep_size
            ) or req.moe_ep_size
            batch = req.prefill_batch_size if role == "prefill" else req.decode_batch_size
            context = (
                req.prefill_max_seq_len if role == "prefill" else req.decode_max_seq_len
            ) or req.max_seq_len or req.isl + req.osl
        tp = tp or req.tp_size
        dp = dp or req.attention_dp_size
        moe_tp, moe_ep = _resolve_moe_widths(tp, dp, moe_tp, moe_ep)
        result = {
            "parallelism": {
                "replicas": (req.prefill_num_workers if role == "prefill" else req.decode_num_workers) or 1,
                "tensor": tp,
                "pipeline": pp or req.pp_size,
                "attention_data": dp,
                "moe_tensor": moe_tp,
                "moe_expert": moe_ep,
            },
            "scheduler": {"max_sequences": req.max_num_seqs or batch or req.batch_size},
        }
        if req.prefix_caching is not None:
            result["kv_cache"] = {"prefix_caching": req.prefix_caching}
        memory_fraction = req.gpu_memory_utilization
        if role == "prefill" and req.prefill_gpu_memory_utilization is not None:
            memory_fraction = req.prefill_gpu_memory_utilization
        elif role == "decode" and req.decode_gpu_memory_utilization is not None:
            memory_fraction = req.decode_gpu_memory_utilization
        if memory_fraction is not None:
            result["kv_cache"] = {
                **(result.get("kv_cache") or {}),
                "capacity": {"type": "default", "memory_fraction": memory_fraction},
            }
        if role != "agg":
            result["context_length"] = context
        return result

    mode = "disaggregated" if req.mode == "disagg" else "aggregated"
    workers = {"prefill": worker("prefill"), "decode": worker("decode")} if req.mode == "disagg" else {
        "aggregated": worker("agg")
    }
    raw = {
        "traffic": {
            "source": {
                "type": "synthetic",
                "input_tokens": req.isl,
                "output_tokens": req.osl,
                "cached_prefix_tokens": req.prefix,
            },
            "load": {"type": "concurrency", "concurrency": req.batch_size},
            "stop": (
                {"requests": 1}
                if req.requests_per_load_unit is None
                else {"requests_per_load_unit": req.requests_per_load_unit}
            ),
        },
        "engine": {
            "mode": mode,
            "model": req.model_path,
            "hardware": req.system,
            "backend": _sdk_backend_id(req.backend),
            "backend_version": req.backend_version,
            "database_mode": req.database_mode,
            "context_length": req.max_seq_len or req.isl + req.osl,
            "workers": workers,
            "gemm_quant_mode": req.gemm_quant_mode,
            "moe_quant_mode": req.moe_quant_mode,
            "kvcache_quant_mode": req.kvcache_quant_mode,
            "enable_chunked_prefill": req.enable_chunked_prefill,
        },
    }
    return CorePredictionConfig.model_validate(raw)


def _recorded_prediction_document(config: Any) -> dict[str, Any]:
    """The validated prediction config as plain JSON data.

    The runner consumes the SDK model, but the recorder writes the document
    before the run, so the record needs a serializable copy. The model itself
    is not JSON-serializable and made every `include=debug` prediction fail.
    """
    return config.model_dump(mode="json")


def _metric(metrics: dict[str, Any], *names: str) -> float | None:
    for name in names:
        value = metrics.get(name)
        if value is not None:
            return _coerce_float(value)
    return None


def _measured_concurrency(metrics: dict[str, Any], *, open_loop: bool = False) -> int | None:
    """In-flight requests the replay actually sustained.

    A runner that publishes the field wins. Otherwise the value is derived with
    Little's law from the measured request rate and mean latency. A missing
    measurement returns None: the requested target is never echoed back as an
    observation, or a configuration that never ran at that concurrency would
    look like one that did.
    """
    reported = _coerce_int(metrics.get("concurrency") or metrics.get("concurrent_users"))
    if reported is not None:
        return reported

    request_rate = _measured_request_rate(metrics, open_loop=open_loop)
    request_latency = _metric(metrics, "mean_e2e_latency_ms", "e2e_latency_ms", "request_latency")
    if request_rate is not None and request_latency is not None:
        return max(0, round(request_rate * request_latency / 1000.0))
    return None


def _recommendation_concurrency(metrics: dict[str, Any], req: RecommendRequest) -> int | None:
    """Return reported concurrency, or derive it from Little's law."""
    return _measured_concurrency(metrics, open_loop=req.target_request_rate is not None)


def _concurrency_target(req: RecommendRequest) -> int | None:
    """The closed-loop concurrency a min-GPU request must actually fill.

    Absent for open-loop traffic, for objectives that do not simulate a fixed
    concurrency, and when the caller left the load to the service.
    """
    if req.objective != "min_gpus" or req.sla_mode != "enforce":
        return None
    if req.target_request_rate is not None or req.target_concurrency is None:
        return None
    return _configured_concurrency(req)


def _concurrency_allowance(target: int) -> int:
    """Ramp/drain allowance for the mean in-flight measurement.

    A closed-loop replay starts every slot at once and then drains the final
    wave, so a run that fills every slot still averages below the cap. With `k`
    waves the shortfall is about `target / (2k)`. This allowance is not a
    relaxation of the target: a configuration the engine cannot admit falls
    short by far more than the drain explains.
    """
    waves = max(_closed_loop_stop_requests(target) / max(target, 1), 1.0)
    return max(1, math.ceil(target / (2 * waves)))


def _meets_concurrency_target(target: int, achieved: int | None) -> bool:
    if achieved is None:
        return False
    # A replay capped below the target cannot generate the requested
    # concurrency, so no ramp/drain allowance can make it a pass. The target is
    # rejected before the search; this guard keeps a direct helper call honest
    # too.
    if _closed_loop_stop_requests(target) < target:
        return False
    return achieved >= target - _concurrency_allowance(target)


def _concurrency_qualified_candidates(result: Any, req: RecommendRequest) -> list[Any]:
    """Feasible candidates that filled the requested closed-loop concurrency.

    Returns the SDK's ranked selection unchanged when the request states no
    concurrency target, so callers can use it unconditionally. When one is
    stated, the whole feasible ledger is considered: the SDK's smallest-GPU
    pick may be a shape the engine cannot admit at that concurrency, while a
    larger one can. Fewest GPUs still wins among the candidates that qualify.
    """
    selected = list(getattr(result, "selected_candidates", None) or [])
    target = _concurrency_target(req)
    if target is None:
        return selected
    pool = getattr(result, "feasible_candidates", None)
    if pool is None:
        pool = selected
    qualified = [
        candidate
        for candidate in pool
        if (
            # A candidate the simulator could not measure is not evidence of a
            # shortfall; only a measured value below the target disqualifies it.
            (observed := _measured_concurrency(
                getattr(candidate, "metrics", None) or {}, open_loop=False
            )) is None
            or _meets_concurrency_target(target, observed)
        )
    ]
    return sorted(qualified, key=lambda candidate: getattr(candidate, "used_gpus", 0) or 0)


def _per_gpu_throughput(metrics: dict[str, Any], total_gpus: int | None) -> float | None:
    reported = _metric(metrics, "output_throughput_tok_s_per_gpu")
    if reported is not None:
        return reported
    throughput = _metric(metrics, "output_throughput_tok_s", "tokens_per_second")
    if throughput is None or not total_gpus or total_gpus <= 0:
        return None
    return throughput / total_gpus


def _per_user_throughput(metrics: dict[str, Any], concurrency: int | None) -> float | None:
    reported = _metric(
        metrics,
        "output_throughput_tok_s_per_user",
        "tokens_per_second_per_user",
        "mean_output_token_throughput_per_user",
    )
    if reported is not None:
        return reported
    throughput = _metric(metrics, "output_throughput_tok_s", "tokens_per_second")
    if throughput is None or not concurrency or concurrency <= 0:
        return None
    return throughput / concurrency


def _prediction_total_gpus(summary: dict[str, Any], req: EstimateRequest) -> int | None:
    reported = _coerce_int(summary.get("num_total_gpus"))
    if reported is not None and reported > 0:
        return reported
    if req.mode == "agg":
        return req.tp_size * req.pp_size * req.attention_dp_size
    prefill_gpus = (
        (req.prefill_tp_size or req.tp_size)
        * (req.prefill_pp_size or req.pp_size)
        * req.attention_dp_size
        * (req.prefill_num_workers or 1)
    )
    decode_gpus = (
        (req.decode_tp_size or req.tp_size)
        * (req.decode_pp_size or req.pp_size)
        * req.attention_dp_size
        * (req.decode_num_workers or 1)
    )
    return prefill_gpus + decode_gpus


def _aisimulate_worker_config(raw: dict[str, Any], role: str, req: RecommendRequest) -> WorkerConfig | None:
    worker = (raw.get("engine") or {}).get("workers", {}).get(role)
    if not isinstance(worker, dict):
        return None
    parallel = worker.get("parallelism") or {}
    scheduler = worker.get("scheduler") or {}
    return WorkerConfig(
        tp=parallel.get("tensor"), pp=parallel.get("pipeline"), dp=parallel.get("attention_data"),
        cp=parallel.get("context") or 1,
        moe_tp=parallel.get("moe_tensor"), moe_ep=parallel.get("moe_expert"),
        num_workers=parallel.get("replicas"), batch_size=scheduler.get("max_sequences"),
        backend_version=(raw.get("engine") or {}).get("backend_version") or req.backend_version,
    )


def _aisimulate_candidate_config(
    candidate: Any, req: RecommendRequest, *, include: set[str] | None = None
) -> RecommendConfig:
    prediction = candidate.prediction_config or {}
    engine = prediction.get("engine") or {}
    workers = engine.get("workers") or {}
    metrics = candidate.metrics or {}
    mode = "disagg" if engine.get("mode") == "disaggregated" else "agg"
    agg = workers.get("aggregated") or {}
    parallel = agg.get("parallelism") or {}
    concurrency = _recommendation_concurrency(metrics, req)
    replicas = int(parallel.get("replicas") or 1)
    # candidate.used_gpus is cluster-wide. num_total_gpus is the size of one
    # aggregated replica/worker, which consumers use as their scalable unit.
    # Keeping these distinct avoids multiplying a multi-replica deployment a
    # second time downstream.
    gpus_per_agg_replica = math.prod(
        int(parallel.get(dimension) or 1)
        for dimension in ("tensor", "pipeline", "attention_data", "context")
    )
    config = RecommendConfig(
        total_gpus_needed=candidate.used_gpus,
        replicas_needed=replicas,
        num_total_gpus=(gpus_per_agg_replica if mode == "agg" else candidate.used_gpus),
        tp=parallel.get("tensor"), pp=parallel.get("pipeline"), dp=parallel.get("attention_data"),
        cp=parallel.get("context"),
        moe_tp=parallel.get("moe_tensor"), moe_ep=parallel.get("moe_expert"),
        bs=(agg.get("scheduler") or {}).get("max_sequences"),
        ttft=_metric(metrics, "ttft_ms", "mean_ttft_ms"),
        tpot=_metric(metrics, "tpot_ms", "mean_tpot_ms", "itl_ms"),
        request_latency=_metric(metrics, "e2e_latency_ms", "mean_e2e_latency_ms"),
        tokens_per_second=_metric(metrics, "output_throughput_tok_s", "tokens_per_second"),
        tokens_per_second_per_gpu=_per_gpu_throughput(metrics, candidate.used_gpus),
        tokens_per_second_per_user=_per_user_throughput(metrics, concurrency),
        memory=_metric(metrics, "memory_gb", "memory", "peak_memory_gb"),
        concurrency=concurrency,
        request_rate=_measured_request_rate(metrics, open_loop=req.target_request_rate is not None),
        power_w=_metric(metrics, "power_w", "mean_power_w"),
        gemm=metrics.get("gemm") or engine.get("gemm_quant_mode"),
        kvcache=metrics.get("kvcache") or engine.get("kvcache_quant_mode"),
        model=req.model_path, system=engine.get("hardware", req.system),
        backend=engine.get("backend", req.backend), backend_version=engine.get("backend_version", req.backend_version),
        mode=mode,
    )
    if mode == "disagg":
        config.prefill_config = _aisimulate_worker_config(prediction, "prefill", req)
        config.decode_config = _aisimulate_worker_config(prediction, "decode", req)
    if include and "engine" in include:
        # The candidate carries the config it was evaluated with. Compiling it
        # is the same step the prediction path runs, so the limits below are the
        # ones the reported metrics depend on. Compilation keeps the raw saved
        # config, including any capture path the run was handed; the public
        # engine and config identity stays the model the caller requested, as
        # on the prediction and Pareto rows.
        config.engine = _engine_section_from_config(prediction, model=req.model_path)
    return config


def _demand_config_from_record(
    record: Any, req: RecommendRequest, *, include: set[str] | None = None
) -> RecommendConfig:
    """Convert a demand winner from the SDK candidate ledger into a config.

    `result.selected_candidates` is ranked by the SDK's own objective, so the
    service's demand winner is not necessarily in that list. Ledger records
    carry the deployment shape as a flat `provenance.topology` plus measured
    metrics; every value below is copied from that record.
    """
    topology = (
        dict(record.provenance.topology)
        if record.provenance is not None and record.provenance.topology
        else {}
    )
    metrics = record.metrics or {}
    mode = "disagg" if topology.get("deployment_mode") == "disagg" else "agg"
    replay = _aisim_demand_replay(metrics)
    concurrency = round(replay.concurrency) if replay.concurrency is not None else None
    evaluated_engine = (
        _engine_section_from_config(record.prediction_config, model=req.model_path)
        if mode == "agg" or (include and "engine" in include)
        else None
    )
    scheduler_limit = evaluated_engine.agg.max_num_seqs.value if evaluated_engine and evaluated_engine.agg else None
    replicas = int(topology.get("replicas") or 1)
    config = RecommendConfig(
        total_gpus_needed=record.used_gpus,
        replicas_needed=replicas,
        # One aggregate replica's GPU count; a disaggregated candidate is one
        # complete multi-pool deployment, so its cluster total is the unit.
        num_total_gpus=(
            math.prod(
                int(topology.get(key) or 1)
                for key in ("tp", "pp", "attention_dp", "context")
            )
            if mode == "agg"
            else record.used_gpus
        ),
        tp=topology.get("tp"),
        pp=topology.get("pp"),
        dp=topology.get("attention_dp"),
        cp=topology.get("context"),
        moe_tp=topology.get("moe_tp"),
        moe_ep=topology.get("moe_ep"),
        bs=_coerce_int(scheduler_limit),
        ttft=_metric(metrics, "ttft_ms", "mean_ttft_ms"),
        tpot=_metric(metrics, "tpot_ms", "mean_tpot_ms", "itl_ms"),
        request_latency=_metric(metrics, "e2e_latency_ms", "mean_e2e_latency_ms"),
        tokens_per_second=_metric(metrics, "output_throughput_tok_s", "tokens_per_second"),
        tokens_per_second_per_gpu=_per_gpu_throughput(metrics, record.used_gpus),
        tokens_per_second_per_user=_per_user_throughput(metrics, None),
        memory=_metric(metrics, "memory_gb", "memory", "peak_memory_gb"),
        concurrency=concurrency,
        request_rate=_measured_request_rate(metrics, open_loop=req.target_request_rate is not None),
        power_w=_metric(metrics, "power_w", "mean_power_w"),
        model=req.model_path,
        system=req.system,
        backend=req.backend,
        backend_version=req.backend_version,
        mode=mode,
    )
    if mode == "disagg":
        config.prefill_config = WorkerConfig(
            tp=topology.get("prefill_tp"),
            pp=topology.get("prefill_pp"),
            dp=topology.get("prefill_attention_dp"),
            cp=topology.get("prefill_context") or 1,
            moe_tp=topology.get("prefill_moe_tp"),
            moe_ep=topology.get("prefill_moe_ep"),
            num_workers=topology.get("prefill_replicas"),
            backend_version=req.backend_version,
        )
        config.decode_config = WorkerConfig(
            tp=topology.get("decode_tp"),
            pp=topology.get("decode_pp"),
            dp=topology.get("decode_attention_dp"),
            cp=topology.get("decode_context") or 1,
            moe_tp=topology.get("decode_moe_tp"),
            moe_ep=topology.get("decode_moe_ep"),
            num_workers=topology.get("decode_replicas"),
            backend_version=req.backend_version,
        )
    if include and "engine" in include:
        config.engine = evaluated_engine
    return config


def _sampled_concurrency(record: Any) -> int | None:
    """The in-flight requests one sweep trial was run at.

    The resolved configuration the SDK keeps on the record names the load the
    trial replayed. A record that never got that far (a failed or
    resource-limited trial) has none, and no value may be invented for it.
    """
    config = getattr(record, "prediction_config", None)
    if not isinstance(config, dict):
        return None
    load = ((config.get("traffic") or {}).get("load")) or {}
    value = load.get("concurrency")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = int(value)
    return number if number >= 1 else None


def _candidate_record_to_response(
    record: Any,
    *,
    transfer_delay_modeled: bool,
    include: set[str] | None = None,
    model: str | None = None,
    display_id: str | None = None,
) -> CandidateResponse:
    topology = dict(record.provenance.topology) if record.provenance and record.provenance.topology else {}
    mode = topology.get("deployment_mode", "agg")
    perf_data = []
    if record.provenance and record.provenance.performance_data:
        perf_data = record.provenance.performance_data
    # Preserve first-seen order; a set would make the response non-deterministic.
    provenance_sources = list(dict.fromkeys(
        str(entry.get("source", "")) for entry in perf_data if entry.get("source")
    ))
    return CandidateResponse(
        candidate_id=display_id or record.candidate_id,
        status=str(record.status.value) if hasattr(record.status, "value") else str(record.status),
        reason_category=str(record.reason_category.value) if record.reason_category and hasattr(record.reason_category, "value") else (str(record.reason_category) if record.reason_category else None),
        mode=mode,
        topology=topology,
        used_gpus=record.used_gpus,
        metrics=dict(record.metrics) if record.metrics else {},
        objectives=dict(record.objectives) if record.objectives else None,
        transfer_delay_modeled=transfer_delay_modeled,
        provenance_sources=provenance_sources,
        engine=(
            _engine_section_from_config(
                getattr(record, "prediction_config", None),
                model=model or "",
            )
            if include and "engine" in include
            else None
        ),
    )


def _finite_metric(metrics: dict[str, float | None], *names: str) -> float | None:
    """Return the first finite numeric metric, ignoring booleans and nulls."""
    for name in names:
        value = metrics.get(name)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        number = float(value)
        if math.isfinite(number):
            return number
    return None


def _demand_sustained_rate(metrics: dict[str, Any]) -> float | None:
    """Offered request rate a replay sustained, excluding the final drain tail.

    A replay is timed from the first arrival to the last completion, so a
    cluster that keeps up still appends one request's latency to the measured
    window. `completed / duration` consequently reports a rate below the
    offered one for every candidate with a non-zero latency, and comparing that
    value with the target can mark correctly sized clusters unmet. Removing one
    mean latency estimates the arrival window.

    The correction assumes that drain tail is about one latency. In a short
    overloaded replay the mean latency is dominated by queue growth, so
    subtracting it can shorten the window enough to report a rate at or above
    the target even though the cluster's capacity is lower. The effect shrinks
    as the replay lengthens but does not vanish. A caller should read the
    reported window and completed count beside the rate rather than treat a
    near-target result as a capacity proof.
    """
    achieved = _finite_metric(
        metrics, "request_throughput_rps", "requests_per_second", "request_rate"
    )
    completed = _finite_metric(metrics, "completed_requests")
    if completed is not None and completed <= 0:
        return None
    duration_ms = _demand_replay_duration_ms(metrics)
    if achieved is None or completed is None or duration_ms is None:
        return achieved
    e2e_ms = _finite_metric(
        metrics, "mean_e2e_latency_ms", "e2e_latency_ms", "request_latency"
    ) or 0.0
    arrival_ms = duration_ms - e2e_ms
    if arrival_ms <= 0:
        return achieved
    return completed * 1000.0 / arrival_ms


def _measured_request_rate(metrics: dict[str, Any], *, open_loop: bool) -> float | None:
    """Request rate for reported configs, preferring the arrival window.

    `completed / duration` includes the final response drain, so using it for
    the config's `request_rate` would understate a cluster that kept up.
    The correction only holds for open-loop
    traffic, where arrivals are spread over a window; a closed-loop replay
    starts every request together, so its duration is roughly one wave and
    subtracting a mean latency would inflate the rate.
    """
    if open_loop:
        sustained = _demand_sustained_rate(metrics)
        if sustained is not None:
            return sustained
    return _metric(
        metrics, "request_rate", "requests_per_second", "request_throughput_rps"
    )


def _demand_replay_duration_ms(metrics: dict[str, Any]) -> float | None:
    duration_ms = _finite_metric(metrics, "duration_ms")
    if duration_ms is None:
        duration_s = _finite_metric(metrics, "vllm_estimated_duration_s")
        duration_ms = duration_s * 1000.0 if duration_s is not None else None
    return duration_ms if duration_ms is not None and duration_ms > 0 else None


def _demand_window_seconds(metrics: dict[str, Any]) -> float | None:
    """Return the window used by the demand sizing estimate."""
    duration_ms = _demand_replay_duration_ms(metrics)
    if duration_ms is None:
        return None
    e2e_ms = _finite_metric(
        metrics, "mean_e2e_latency_ms", "e2e_latency_ms", "request_latency"
    ) or 0.0
    arrival_ms = duration_ms - e2e_ms
    return (arrival_ms if arrival_ms > 0 else duration_ms) / 1000.0


def _aisim_demand_replay(metrics: dict[str, Any]) -> DemandReplayMetrics:
    duration_ms = _demand_replay_duration_ms(metrics)
    return demand_replay_metrics(
        duration_s=duration_ms / 1000.0 if duration_ms is not None else None,
        completed=_finite_metric(metrics, "completed_requests"),
        mean_latency_ms=_finite_metric(metrics, "mean_e2e_latency_ms", "e2e_latency_ms", "request_latency"),
    )


def _gpu_count_for_ranking(record: Any) -> float:
    """GPU count for ordering; an unknown count must not look cheapest."""
    used = getattr(record, "used_gpus", None)
    if isinstance(used, bool) or not isinstance(used, (int, float)) or used <= 0:
        return math.inf
    return float(used)


def _evaluated_gpu_sizes(records: list[Any]) -> list[int] | None:
    """GPU counts the ledger actually evaluated, ascending and deduplicated.

    Coverage is reported from the candidates that ran, not from the window the
    search was allowed to use: a budget stop or a skipped window can leave the
    window wider than the answer. None when nothing was evaluated, so a client
    can tell "no search" from "searched these sizes".
    """
    sizes = {
        int(used)
        for record in records
        if isinstance((used := getattr(record, "used_gpus", None)), int)
        and not isinstance(used, bool)
        and used > 0
    }
    return sorted(sizes) or None


def _demand_record_signature(record: Any) -> str:
    """Stable identity for a candidate shape across separate demand windows."""
    topology = getattr(getattr(record, "provenance", None), "topology", None) or {}
    return json.dumps(
        [getattr(record, "used_gpus", None), topology], sort_keys=True, default=str
    )


def _candidate_status(record: Any) -> str:
    status = getattr(record, "status", "")
    return str(getattr(status, "value", status))


def _select_demand_record(
    records: list[Any],
    target_rps: float,
) -> tuple[Any | None, bool, float | None, int]:
    """Pick the demand winner from the SDK candidate ledger.

    Compliant candidates are ranked by fewest GPUs (matching the SDK's
    `min_gpus` ordering), then highest sustained rate, then lowest E2E latency.
    When nothing meets the target, the highest sustained rate is returned
    instead so the caller can report the shortfall at 200 rather than a bare
    422. `met` is the best of the evaluated configurations, not a guarantee.

    Compliance uses the sustained arrival-window rate rather than
    `completed / duration`, which includes the final response drain and would
    mark every candidate with a non-zero latency as unmet. A record must also
    have served every request the replay generated: a run that completed fewer
    is not a valid throughput measurement, whatever its rate says.
    """
    offered = _demand_offered_requests(target_rps)
    measured: list[tuple[Any, float]] = []
    for record in records:
        if _candidate_status(record) != "feasible":
            continue
        metrics = record.metrics or {}
        completed = _finite_metric(metrics, "completed_requests")
        if completed is None or completed < offered:
            continue
        sustained = _demand_sustained_rate(metrics)
        if sustained is None:
            continue
        measured.append((record, sustained))
    if not measured:
        return None, False, None, 0

    # A small relative tolerance absorbs float noise from an exactly-served rate.
    tolerance = max(target_rps * 1e-3, 1e-9)
    compliant = [(record, rps) for record, rps in measured if rps + tolerance >= target_rps]
    if compliant:
        winner, _ = min(
            compliant,
            key=lambda item: (
                _gpu_count_for_ranking(item[0]),
                -item[1],
                _finite_metric(item[0].metrics or {}, "mean_e2e_latency_ms") or math.inf,
                getattr(item[0], "candidate_id", ""),
            ),
        )
        best = max(rps for _, rps in compliant)
        return winner, True, best, len(measured)

    winner, best = min(
        measured,
        key=lambda item: (
            -item[1],
            _gpu_count_for_ranking(item[0]),
            getattr(item[0], "candidate_id", ""),
        ),
    )
    return winner, False, best, len(measured)


def _demand_outcome(
    record: Any,
    *,
    target_rps: float,
    met: bool,
    best_observed_rps: float | None,
    evaluated: int,
) -> DemandOutcome:
    """Build the demand block from the selected candidate's replay metrics.

    `achieved_rps` is the rate used for sizing, generally over an estimate of
    the arrival window. Replay completion rate includes the final drain.
    """
    metrics = record.metrics or {}
    achieved = _demand_sustained_rate(metrics)
    completed = _finite_metric(metrics, "completed_requests")
    replay = _aisim_demand_replay(metrics)
    window_seconds = _demand_window_seconds(metrics)
    return DemandOutcome(
        target_rps=float(target_rps),
        achieved_rps=round(achieved, 3) if achieved is not None else None,
        met=met,
        observed_concurrency=round(replay.concurrency, 1) if replay.concurrency is not None else None,
        concurrency_basis=replay.concurrency_basis,
        window_seconds=round(window_seconds, 3) if window_seconds is not None else None,
        replay_window_seconds=replay.window_seconds,
        replay_completion_rps=replay.completion_rps,
        decode_tokens_per_second_per_request=_per_user_throughput(metrics, None),
        completed_requests=int(completed) if completed is not None else None,
        evaluated_configurations=evaluated,
        best_observed_rps=(
            round(best_observed_rps, 3)
            if best_observed_rps is not None
            else (round(achieved, 3) if achieved is not None else None)
        ),
        simulator="aisim",
    )


def _sweep_meta(result: Any, req: RecommendRequest, *, window: tuple[int, int]) -> SweepMeta:
    """Summarise a sweep's run control from SDK counts/provenance."""
    counts = getattr(result, "counts", None)
    provenance = getattr(result, "provenance", None)
    evaluated = getattr(counts, "evaluated", None)
    ledger = getattr(result, "candidates", []) or []
    if not isinstance(evaluated, int):
        evaluated = len(ledger)
    window_min_gpus, window_max_gpus = window
    configured_max_gpus = _max_candidate_gpus()
    max_trials, _, _ = _recommendation_trial_budget(
        req.objective,
        window_max_gpus,
        sla_enforced=req.sla_mode == "enforce",
    )
    return SweepMeta(
        run_id=getattr(provenance, "run_id", None),
        algorithm=_sweep_algorithm(),
        seed=_sweep_seed(),
        max_trials=max_trials,
        evaluated=evaluated,
        feasible=getattr(counts, "feasible", None),
        timed_out=getattr(counts, "timed_out", None),
        # This sampled sweep is bounded by trials, not wall-clock time. Trial
        # spend stays visible in `max_trials` and `evaluated`; only a budget
        # that actually stopped the run on time sets `budget_exhausted`.
        budget_exhausted=False,
        strict_sla=req.sla_mode == "enforce",
        window_min_gpus=window_min_gpus,
        window_max_gpus=window_max_gpus,
        evaluated_gpus=_evaluated_gpu_sizes(ledger),
        configured_max_gpus=configured_max_gpus,
        # The sweep started at the fit floor, so the ceiling it was allowed to
        # reach follows the same policy the resolver used.
        effective_max_gpus=_effective_search_ceiling(configured_max_gpus, window_min_gpus),
        # The configured modes are a request; the ledger says which ones the
        # SDK actually evaluated.
        modes_searched=_evaluated_search_modes(
            result, _aisimulate_search_modes(req, window)
        ),
    )


def _run_demand_windows(
    req: RecommendRequest,
    *,
    deadline: float | None = None,
    effective_path: str | None = None,
) -> tuple[list[Any], SweepMeta]:
    """Run the demand GPU-window ladder and merge the measured ledger.

    A window that cannot hold the model is skipped, and the ladder stops as
    soon as a measured candidate sustains the offered rate or the search budget
    is spent. Trial and timeout overrides keep each window inside the remaining
    wall-clock budget, because the SDK's own budget covers one call only.
    ``deadline`` lets a version-fallback retry share the request-wide budget.
    """
    windows = _demand_gpu_windows(req)
    fallback_max_trials = _recommendation_trial_budget(req.objective, windows[0][1])[0]
    if deadline is None:
        deadline = time.monotonic() + _demand_search_budget_seconds()
    target_rps = float(req.target_request_rate or 0.0)
    records: list[Any] = []
    seen: set[str] = set()
    attempted: list[tuple[int, int]] = []
    searched = False
    offered_trials = 0
    evaluated = 0
    feasible = 0
    timed_out = 0
    budget_exhausted = False
    run_id: str | None = None
    modes_searched: list[Literal["agg", "disagg"]] = []
    recorder = active_recorder()
    for lower, upper in windows:
        remaining = deadline - time.monotonic()
        if attempted and remaining < _DEMAND_MIN_WINDOW_S:
            budget_exhausted = True
            break
        attempted.append((lower, upper))
        window_max_trials, window_parallelism, candidate_timeout = (
            _recommendation_trial_budget(req.objective, upper)
        )
        # Honour the window's own trial budget when time allows, and stretch
        # the per-wave timeout across the remaining time instead of shrinking
        # the sample count on a pessimistic timeout assumption.
        waves = max(1, math.ceil(window_max_trials / window_parallelism))
        window_timeout = max(1, min(candidate_timeout, int(remaining // waves)))
        window_trials = max(
            1,
            min(
                window_max_trials,
                max(1, int(remaining // window_timeout)) * window_parallelism,
            ),
        )
        offered_trials += window_trials
        mark = recorder.checkpoint() if recorder is not None else 0
        try:
            result = _run_aisimulate_recommendation(
                req,
                window=(lower, upper),
                max_trials_override=window_trials,
                parallelism_override=window_parallelism,
                candidate_timeout_override=window_timeout,
                **_evaluation_kwargs(effective_path),
            )
        except Exception as exc:
            # The window is simply below the model's fit; the next, larger
            # window is the point of the ladder.
            if _is_no_viable_config(exc):
                # A window that evaluated nothing is not part of the answer, so
                # its command must not reach the replay script: `run.sh` stops
                # at the first failure and would never reach the window that
                # produced the result.
                if recorder is not None:
                    recorder.rollback(mark)
                continue
            raise
        searched = True
        # A window that returned a result is the smallest unit of evidence: a
        # skipped window below the model's fit evaluated no candidate, so it
        # must not report a deployment mode the simulator never searched. The
        # ledger then narrows the configured modes to the ones it evaluated.
        modes_searched = _merge_search_modes(
            modes_searched,
            _evaluated_search_modes(result, _aisimulate_search_modes(req, (lower, upper))),
        )
        counts = getattr(result, "counts", None)
        window_evaluated = getattr(counts, "evaluated", None)
        if not isinstance(window_evaluated, int):
            window_evaluated = len(getattr(result, "candidates", []) or [])
        evaluated += window_evaluated
        feasible += int(getattr(counts, "feasible", 0) or 0)
        timed_out += int(getattr(counts, "timed_out", 0) or 0)
        run_id = getattr(getattr(result, "provenance", None), "run_id", None) or run_id
        for record in getattr(result, "candidates", []) or []:
            signature = _demand_record_signature(record)
            if signature in seen:
                continue
            seen.add(signature)
            records.append(record)
        # Stop growing the window once a measured candidate sustains the rate.
        if _select_demand_record(records, target_rps)[1]:
            break
    last = attempted[-1] if attempted else windows[0]
    return records, SweepMeta(
        run_id=run_id,
        algorithm=_sweep_algorithm(),
        seed=_sweep_seed(),
        max_trials=offered_trials or fallback_max_trials,
        evaluated=evaluated,
        feasible=feasible if searched else None,
        timed_out=timed_out if searched else None,
        # Coverage comes from the merged ledger so a shape remeasured in a
        # later band is counted once.
        evaluated_gpus=_evaluated_gpu_sizes(records),
        # Only the wall-clock ladder budget can set this flag. Trial spend is
        # reported by `max_trials` and `evaluated`.
        budget_exhausted=budget_exhausted,
        strict_sla=False,
        # The ladder's floor and the furthest band it attempted. The floor is
        # the first band's lower bound, not the last band's: with contiguous
        # bands that value would read as "we searched from 9 GPUs", which is
        # false.
        window_min_gpus=windows[0][0],
        window_max_gpus=last[1],
        configured_max_gpus=_max_candidate_gpus(),
        effective_max_gpus=windows[-1][1],
        modes_searched=modes_searched or None,
    )


def _run_min_gpus_windows(
    req: RecommendRequest,
    *,
    deadline: float | None = None,
    effective_path: str | None = None,
) -> tuple[Any | None, SweepMeta]:
    """Run the min-GPU search over a service-resolved window ladder.

    The first window starts at the model's single-sequence fit floor and reaches
    at least 16 GPUs (or twice a larger floor), so both aggregated and
    disaggregated shapes have room. The SDK orders candidates smallest-first;
    a returned candidate above the floor narrows the range below it, while a
    window with no qualifying candidate doubles the upper bound. Each window
    draws its trial budget from its own upper bound.

    Both the fit floor and the ceiling are resolved here, so the caller sends
    workload intent only. The configured candidate ceiling is a soft budget:
    it rises to twice the fit floor when a very large model needs the headroom.
    A discovery failure starts from the wide one-GPU fallback window; it is
    logged rather than returned as a separate result.
    """
    target = _concurrency_target(req)
    cap = _closed_loop_max_requests()
    if target is not None and target > cap:
        # One replay cannot generate more requests than the cap, so the service
        # could never measure this target. Reject it up front instead of
        # spending the search budget and reporting an unverifiable answer.
        raise HTTPException(
            status_code=422,
            detail=(
                f"target_concurrency {target} exceeds the {cap}-request closed-loop "
                "replay cap (CLOSED_LOOP_MAX_REQUESTS); lower the target or raise the cap "
                "to measure it."
            ),
        )
    configured = _max_candidate_gpus()
    if deadline is None:
        deadline = time.monotonic() + _min_gpus_search_budget_seconds()
    discovered = _discover_fit_floor(
        req,
        configured=configured,
        deadline=min(deadline, time.monotonic() + _fit_discovery_budget_seconds()),
        effective_path=effective_path,
    )
    floor = 1 if discovered is None else discovered
    ceiling = _effective_search_ceiling(configured, floor)

    lower = floor
    upper = min(ceiling, max(_AUTO_WINDOW_MIN_GPUS, floor * 2))
    refining = False
    attempted: list[tuple[int, int]] = []
    offered_trials = 0
    evaluated = 0
    feasible = 0
    timed_out = 0
    searched = False
    budget_exhausted = False
    run_id: str | None = None
    result: Any | None = None
    best_gpus: int | None = None
    #: Highest mean in-flight count any evaluated candidate reached. It explains
    #: a rejection: the requested concurrency was never filled, whatever the
    #: latency bounds allowed.
    best_concurrency: int | None = None
    modes_searched: list[Literal["agg", "disagg"]] = []

    recorder = active_recorder()
    while lower <= upper <= ceiling:
        if attempted and deadline - time.monotonic() < _MIN_GPUS_MIN_WINDOW_S:
            budget_exhausted = True
            break
        remaining = max(1.0, deadline - time.monotonic())
        window_max_trials, window_parallelism, candidate_timeout = (
            _recommendation_trial_budget(
                req.objective,
                upper,
                replay_factor=_closed_loop_replay_factor(req),
            )
        )
        attempted.append((lower, upper))
        # Honour this window's own trial budget when time allows. The per-wave
        # timeout absorbs the remaining time rather than shrinking the sample
        # count, so a wide window is not under-sampled by a pessimistic
        # worst-case replay assumption.
        waves = max(1, math.ceil(window_max_trials / window_parallelism))
        window_timeout = max(1, min(candidate_timeout, int(remaining // waves)))
        window_trials = max(
            1,
            min(
                window_max_trials,
                max(1, int(remaining // window_timeout)) * window_parallelism,
            ),
        )
        offered_trials += window_trials
        mark = recorder.checkpoint() if recorder is not None else 0
        try:
            window_result = _run_aisimulate_recommendation(
                req,
                window=(lower, upper),
                max_trials_override=window_trials,
                parallelism_override=window_parallelism,
                candidate_timeout_override=window_timeout,
                **_evaluation_kwargs(effective_path),
            )
        except Exception as exc:
            # A window below the model's fit is the point of the ladder; any
            # other error (perf-data gap included) must reach the caller so
            # version fallback can retry it.
            if not _is_no_viable_config(exc):
                raise
            # The skipped window evaluated nothing, so the command it would
            # have run does not belong in the record: `run.sh` stops at the
            # first failure and would never reach the window that answered.
            if recorder is not None:
                recorder.rollback(mark)
            window_result = None
            if refining:
                # No shape fits below the known-good candidate, so that
                # candidate is the minimum. Growing past it could replace it
                # with a larger shape.
                break

        if window_result is not None:
            searched = True
            # Only a window that returned a result searched its modes; a window
            # below the model's fit evaluated nothing, so it contributes none.
            # The ledger then narrows the configured modes to the ones evaluated.
            modes_searched = _merge_search_modes(
                modes_searched,
                _evaluated_search_modes(
                    window_result, _aisimulate_search_modes(req, (lower, upper))
                ),
            )
            counts = getattr(window_result, "counts", None)
            window_evaluated = getattr(counts, "evaluated", None)
            if not isinstance(window_evaluated, int):
                window_evaluated = len(getattr(window_result, "candidates", []) or [])
            evaluated += window_evaluated
            feasible += int(getattr(counts, "feasible", 0) or 0)
            timed_out += int(getattr(counts, "timed_out", 0) or 0)
            run_id = getattr(getattr(window_result, "provenance", None), "run_id", None) or run_id

            # Only candidates that filled the requested concurrency can narrow
            # the window: a smaller shape the engine cannot admit at that load
            # is not a valid minimum. When none qualify, the window is treated
            # as having no answer and the ladder grows past it.
            selected = _concurrency_qualified_candidates(window_result, req)
            measured_pool = getattr(window_result, "feasible_candidates", None)
            if measured_pool is None:
                measured_pool = getattr(window_result, "selected_candidates", None) or []
            for candidate in measured_pool:
                observed = _measured_concurrency(
                    getattr(candidate, "metrics", None) or {}, open_loop=False
                )
                if observed is not None:
                    best_concurrency = (
                        observed if best_concurrency is None else max(best_concurrency, observed)
                    )
            candidate_gpus = getattr(selected[0], "used_gpus", None) if selected else None
            if candidate_gpus is not None:
                # Keep the smallest candidate: a later window can return an
                # out-of-window shape (for example disaggregation rounding)
                # that is larger than the minimum already found.
                if best_gpus is None or candidate_gpus < best_gpus:
                    result = window_result
                    best_gpus = candidate_gpus
                if candidate_gpus <= lower:
                    break
                refinement_max = candidate_gpus - 1
                # A candidate can only narrow the range when it lies inside it.
                # An out-of-window shape (for example disaggregation rounding)
                # cannot be refined further, so keep the result as observed.
                if refinement_max < lower or candidate_gpus > upper:
                    break
                upper = refinement_max
                refining = True
                continue

            # The window held the model but nothing cleared the SLA. A
            # refinement below a known-good candidate is already the minimum,
            # so keep that result; otherwise the SLA may be reachable higher up
            # and the ladder continues.
            if refining:
                break

        # No qualifying configuration in this window: grow past it, bounded by
        # the ceiling.
        if upper >= ceiling:
            break
        lower = upper + 1
        upper = min(ceiling, max(lower, upper * 2))

    if result is None:
        # Only wall-clock time sets `budget_exhausted`; a spent trial budget is
        # reported through `max_trials` and `evaluated` instead.
        target = _concurrency_target(req)
        if target is not None and best_concurrency is not None:
            # A measured shortfall is the reason nothing qualified. Without a
            # measurement there is nothing to blame on concurrency, so fall
            # through to the budget/no-configuration messages that explain the
            # search itself.
            detail = (
                f"No configuration between {floor} and {ceiling} GPUs on {req.system} "
                f"sustained {target} concurrent users within the latency SLA: "
                f"the best evaluated configuration filled {best_concurrency} in flight. "
                "Raise the GPU ceiling or lower the target concurrency."
            )
        elif budget_exhausted:
            detail = (
                f"The recommendation search reached its time budget after "
                f"{len(attempted)} GPU window(s) (up to {attempted[-1][1]} GPUs) "
                "without a feasible configuration."
            )
        else:
            detail = (
                f"No GPU configuration on {req.system} meets the requested workload "
                f"between {floor} and {ceiling} GPUs."
            )
        raise HTTPException(status_code=422, detail=detail)

    return result, SweepMeta(
        run_id=run_id,
        algorithm=_sweep_algorithm(),
        seed=_sweep_seed(),
        max_trials=offered_trials,
        evaluated=evaluated if searched else None,
        feasible=feasible if searched else None,
        timed_out=timed_out if searched else None,
        budget_exhausted=budget_exhausted,
        strict_sla=req.sla_mode == "enforce",
        window_min_gpus=floor,
        window_max_gpus=max(upper for _, upper in attempted),
        configured_max_gpus=configured,
        effective_max_gpus=ceiling,
        modes_searched=modes_searched or None,
    )


def _capacity_context_tokens(req: RecommendRequest) -> int:
    """Peak context one sequence occupies: ``max_seq_len`` or ``ISL + OSL``.

    Capacity is a residency question, so this stays the full sequence length: a
    shorter average prompt does not reduce the KV one sequence can grow to.
    A shared prefix does not shorten this peak either. It is credited once per
    attention-DP rank, so an *additional* resident sequence needs only its own
    suffix; see :func:`_capacity_prefix_credit` and ``_CapacityCandidate``.
    """
    return int(req.max_seq_len or (req.isl + req.osl))


def _capacity_prefix_credit(req: RecommendRequest, context_tokens: int) -> int:
    """Prefix tokens each attention-DP rank caches for its resident sequences.

    A rank has its own KV budget and caches the shared prefix once for all the
    sequences it holds, so each resident sequence then needs only the suffix
    after it. Credit nothing when no prefix is requested, or when the prefix is
    not shorter than the peak context: such a prefix cannot reduce the space an
    additional sequence needs.
    """
    if req.prefix <= 0 or req.prefix >= context_tokens:
        return 0
    return int(req.prefix)


def _gpu_window_label(lower: int, upper: int) -> str:
    return str(lower) if lower == upper else f"{lower}-{upper}"


#: Capacity comparisons share a wall-clock budget across all performance
#: simulations. Capacity itself is already known from the KV estimate, so an
#: option that misses this budget stays promotable with an explicit reason.
_CAPACITY_OPTION_SIMULATION_BUDGET_S = 40
_CAPACITY_OPTION_SIMULATION_WORKERS = 2
#: One process-wide budget for capacity simulations. A simulation that outlives
#: its request keeps its slot until it actually returns, so abandoned work
#: cannot multiply across requests and saturate the CPU.
_CAPACITY_SIMULATION_SLOTS = threading.BoundedSemaphore(_CAPACITY_OPTION_SIMULATION_WORKERS)
_CAPACITY_OPTION_DEFAULT_COUNT = 8
_CAPACITY_OPTION_DEFAULT_COUNT_NO_DISAGG = 6


@dataclass(frozen=True)
class _CapacityShape:
    """One aggregated worker shape and its per-rank KV token capacity."""

    tp: int
    dp: int
    moe_tp: int
    moe_ep: int
    per_rank_tokens: int

    @property
    def gpus_per_worker(self) -> int:
        return self.tp * self.dp

    @property
    def tokens_per_replica(self) -> int:
        # Each attention-DP rank has its own KV budget, so a replica holds
        # per-rank tokens on every DP rank. TP splits each token across ranks
        # and is already reflected in the per-rank figure.
        return self.per_rank_tokens * self.dp


@dataclass(frozen=True)
class _CapacityCandidate:
    """A worker shape plus the replica count needed to reach a token target."""

    shape: _CapacityShape
    replicas: int
    context_tokens: int
    #: Shared prefix tokens each engine rank caches once for its sequences.
    prefix_tokens: int = 0

    @property
    def total_gpus(self) -> int:
        return self.shape.gpus_per_worker * self.replicas

    @property
    def capacity_tokens(self) -> int:
        return self.shape.tokens_per_replica * self.replicas

    @property
    def suffix_tokens(self) -> int:
        """KV an additional resident sequence needs after the shared prefix."""
        return self.context_tokens - self.prefix_tokens

    @property
    def capacity_sequences(self) -> int:
        # Each attention-DP rank has its own KV budget, and a sequence cannot
        # use KV space from another rank or replica. Count whole sequences per
        # rank, then scale by attention DP and the replica count instead of
        # dividing the pooled token total.
        #
        # Prefix caching stores the shared prefix once on each rank, so only
        # the suffix is charged per additional sequence:
        # (per-rank tokens - prefix) // (context - prefix). Holding one
        # sequence still costs the full context, because the prefix alone is
        # not a whole resident sequence.
        available = max(0, self.shape.per_rank_tokens - self.prefix_tokens)
        return (available // self.suffix_tokens) * self.shape.dp * self.replicas


@dataclass(frozen=True)
class _DisaggCapacityCandidate:
    """A prefill/decode pair whose decode pool holds the requested sequences.

    Prefill holds one sequence transiently, so it contributes GPUs but not
    resident capacity. The decode pool is the capacity-bearing side.
    """

    prefill: _CapacityCandidate
    decode: _CapacityCandidate

    @property
    def total_gpus(self) -> int:
        return self.prefill.total_gpus + self.decode.total_gpus

    @property
    def capacity_tokens(self) -> int:
        return self.decode.capacity_tokens

    @property
    def capacity_sequences(self) -> int:
        return self.decode.capacity_sequences

    @property
    def prefix_tokens(self) -> int:
        """Shared prefix tokens each decode rank caches for its sequences."""
        return self.decode.prefix_tokens

    @property
    def suffix_tokens(self) -> int:
        """KV an additional resident decode sequence needs after the prefix."""
        return self.decode.suffix_tokens


def _capacity_shapes(
    req: RecommendRequest,
    model_path: str,
    *,
    backend: str,
    backend_version: str,
    context_tokens: int,
    gpu_budget: int,
    target_concurrency: int | None = None,
    max_num_tokens: int | None = None,
    max_batch_size: int | None = None,
    memory_fraction: float | None = None,
) -> list[_CapacityShape]:
    """Enumerate every aggregated shape the SDK's search space allows.

    This mirrors ``parallel_configs_for(..., deployment_mode="agg")`` — the
    same worker-shape ladder, backend filters, wideEP heuristic, and
    KV-feasibility filter — but keeps the per-shape token capacity that
    function discards. Replica counts are added by the caller: they only
    multiply capacity, so the search does not need one entry per replica.

    ``target_concurrency`` reserves KV for that many resident sequences at full
    context. Omit it to use the workload's own bound. Callers discovering the
    one-sequence fit floor pass ``1`` explicitly so a high-concurrency request
    does not inflate the universal lower bound.

    Aggregated only: a disaggregated deployment replicates the full weights in
    each pool, so it cannot need fewer GPUs to hold weights plus KV than an
    aggregated deployment with the same worker shape.
    """
    from aisim.sweeper.kv_estimate import feasible_shape_tokens
    from aisim.sweeper.model_hw import resolve_model_hardware
    from aisim.sweeper.parallel_enum import enumerate_parallel_configs

    facts = resolve_model_hardware(model_path, req.system, backend=backend)
    replica_configs = enumerate_parallel_configs(
        is_moe=facts.is_moe,
        backend=backend,
        gpu_budget=gpu_budget,
        min_gpus_per_worker=1,
        enable_wideep=facts.enable_wideep,
        allow_moe_pure_tp=True,
    )
    # `feasible_shape_tokens` estimates each distinct shape once, so collapse
    # the replica ladder first and preserve its deterministic first-seen order.
    worker_shapes = list(dict.fromkeys(config.shape for config in replica_configs))
    capacities = feasible_shape_tokens(
        worker_shapes,
        model_name=model_path,
        hardware_sku=req.system,
        backend=backend,
        backend_version=backend_version,
        max_seq_len=context_tokens,
        # Reserve for one sequence at full context and the requested number of
        # resident sequences. Both are the workload's own bounds, not invented
        # defaults; they match the memory breakdown the response reports.
        # Callers that need the SDK sweep's own envelope pass explicit values.
        max_num_tokens=context_tokens if max_num_tokens is None else max_num_tokens,
        max_batch_size=(
            int(target_concurrency if target_concurrency is not None else (req.target_concurrency or 1))
            if max_batch_size is None
            else max_batch_size
        ),
        memory_fraction=(
            _backend_memory_fraction(req.backend, backend_version)
            if memory_fraction is None
            else memory_fraction
        ),
    )
    return [
        _CapacityShape(
            tp=shape.tp,
            dp=shape.dp,
            moe_tp=shape.moe_tp,
            moe_ep=shape.moe_ep,
            per_rank_tokens=tokens,
        )
        for shape, tokens in capacities.items()
        if shape.gpus_per_worker <= gpu_budget
    ]


def _discover_fit_floor(
    req: RecommendRequest,
    *,
    configured: int,
    deadline: float,
    effective_path: str | None = None,
) -> int | None:
    """Smallest aggregated worker shape that holds one full-context sequence.

    Discovery starts at the configured candidate ceiling and doubles the
    enumeration budget when no shape fits, so a model whose single-replica
    footprint is above the configured value is still discovered. The loop is
    bounded by wall-clock time, not a GPU count.

    Feasibility uses the same runtime envelope as the sweep itself (engine
    ``max_num_tokens`` / ``max_num_seqs`` and the backend's default memory
    fraction). A different envelope would make discovery report a floor the
    sweep cannot reproduce.

    Returns ``None`` when discovery cannot resolve a floor: a preflight failure
    or an exhausted budget is logged and the caller starts from the wide
    one-GPU fallback window. The fit floor is a search-start hint, so a
    discovery problem must not block a real search.
    """
    budget = configured
    context_tokens = _capacity_context_tokens(req)
    max_num_tokens, max_batch_size, memory_fraction = _sweep_runtime_envelope(req.backend)
    while True:
        try:
            with _model_config_context(req, effective_path) as model_path:
                shapes = _capacity_shapes(
                    req,
                    model_path,
                    backend=_sdk_backend_id(req.backend),
                    backend_version=req.backend_version,
                    context_tokens=context_tokens,
                    gpu_budget=budget,
                    # One sequence is the universal lower bound for any
                    # deployment that can serve the workload.
                    target_concurrency=1,
                    max_num_tokens=max_num_tokens,
                    max_batch_size=max_batch_size,
                    memory_fraction=memory_fraction,
                )
        except Exception as error:  # a failed preflight must not mask the search's own error
            logger.warning(
                "Fit-floor discovery failed for %s on %s (%s); starting from the "
                "wide fallback window: %s",
                req.model_path,
                req.system,
                req.backend,
                error,
            )
            return None
        if shapes:
            return min(shape.gpus_per_worker for shape in shapes)
        if time.monotonic() >= deadline:
            logger.warning(
                "Fit-floor discovery reached its budget for %s on %s (%s): no "
                "aggregated parallel configuration holds a %d-token sequence "
                "within %d GPUs; starting from the wide fallback window",
                req.model_path,
                req.system,
                req.backend,
                context_tokens,
                budget,
            )
            return None
        budget *= 2


def _pareto_auto_window(
    req: RecommendRequest,
    *,
    effective_path: str | None = None,
) -> tuple[int, int]:
    """Pick a Pareto GPU window from the model's own fit floor.

    A sweep should not start at one GPU and should not reach the server ceiling:
    both waste trials on shapes the model cannot run. This reuses the
    aggregated KV-feasibility enumeration to find the smallest shape that holds
    one sequence at the workload context, then searches from that floor up to
    twice the floor, at least 16 GPUs, and never past the effective search
    ceiling.

    Aggregated is a valid floor for both deployment modes: a disaggregated
    deployment replicates the full weights in the prefill and decode pools, so
    it cannot need fewer GPUs than the aggregated shape.

    A discovery failure falls back to the wide one-GPU window, so the sweep
    still runs and can report its own no-result response.
    """
    configured = _max_candidate_gpus()
    discovered = _discover_fit_floor(
        req,
        configured=configured,
        deadline=time.monotonic() + _fit_discovery_budget_seconds(),
        effective_path=effective_path,
    )
    floor = 1 if discovered is None else discovered
    ceiling = _effective_search_ceiling(configured, floor)
    upper = min(ceiling, max(_AUTO_WINDOW_MIN_GPUS, floor * 2))
    return floor, max(floor, upper)


def _capacity_aggregate_candidates(
    shapes: list[_CapacityShape],
    *,
    target_concurrency: int,
    context_tokens: int,
    lower_gpus: int,
    upper_gpus: int,
    prefix_tokens: int = 0,
) -> tuple[list[_CapacityCandidate], list[_CapacityCandidate], int | None]:
    """Enumerate aggregate deployments around the minimum for each shape.

    Returns ``(fitting, best_effort, minimum_gpus)``. ``fitting`` includes the
    smallest deployment that holds the target plus nearby larger ones, so the
    comparison keeps same-GPU ties and larger alternatives without enumerating
    every replica count. ``best_effort`` is the largest deployment of each
    shape inside the window, used only when nothing holds the target.
    """
    minimum_gpus: int | None = None
    fitting: list[_CapacityCandidate] = []
    best_effort: list[_CapacityCandidate] = []

    for shape in shapes:
        per_worker = shape.gpus_per_worker
        if per_worker <= 0 or per_worker > upper_gpus:
            continue
        min_replicas = max(1, math.ceil(lower_gpus / per_worker))
        if per_worker * min_replicas > upper_gpus:
            continue
        # Sequences cannot span replicas, so only whole per-replica sequences
        # count. A shape that cannot hold one sequence is not a candidate. The
        # probe applies the shared-prefix credit exactly as the candidates do.
        per_replica_sequences = _CapacityCandidate(
            shape, 1, context_tokens, prefix_tokens
        ).capacity_sequences
        if per_replica_sequences < 1:
            continue
        single_gpus = per_worker * min_replicas
        if minimum_gpus is None or single_gpus < minimum_gpus:
            minimum_gpus = single_gpus

        max_replicas = upper_gpus // per_worker
        needed_replicas = max(1, math.ceil(target_concurrency / per_replica_sequences))
        first_fitting = max(min_replicas, needed_replicas)
        if first_fitting <= max_replicas:
            # Keep the minimum and the next two replica counts, plus the largest
            # deployment in the window. This gives larger options even when a
            # single shape is feasible.
            for replicas in sorted({first_fitting, first_fitting + 1, first_fitting + 2, max_replicas}):
                if first_fitting <= replicas <= max_replicas:
                    fitting.append(
                        _CapacityCandidate(shape, replicas, context_tokens, prefix_tokens)
                    )
        if max_replicas >= min_replicas:
            best_effort.append(
                _CapacityCandidate(shape, max_replicas, context_tokens, prefix_tokens)
            )

    # Collapse duplicate shape/replica pairs while preserving deterministic order.
    fitting = list(dict.fromkeys(fitting))
    best_effort = list(dict.fromkeys(best_effort))
    return fitting, best_effort, minimum_gpus


def _capacity_disagg_candidates(
    req: RecommendRequest,
    model_path: str,
    *,
    backend: str,
    backend_version: str,
    context_tokens: int,
    target_concurrency: int,
    lower_gpus: int,
    upper_gpus: int,
    minimum_gpus: int | None,
) -> list[_DisaggCapacityCandidate]:
    """Enumerate disaggregated options from the SDK's P/D search space.

    The SDK enumerates prefill/decode shapes and replica counts together; this
    keeps the pairs whose decode pool holds the requested resident sequences.
    Prefill only needs to hold one sequence transiently, so its KV capacity is
    estimated at batch size 1. Weights are replicated per pool, so a P/D pair is
    only offered as an option larger than the aggregated minimum.
    """
    from aisim.sweeper.kv_estimate import feasible_shape_tokens
    from aisim.sweeper.model_hw import resolve_model_hardware
    from aisim.sweeper.parallel_enum import enumerate_disagg_configs

    try:
        facts = resolve_model_hardware(model_path, req.system, backend=backend)
        pairs = enumerate_disagg_configs(
            is_moe=facts.is_moe,
            backend=backend,
            gpu_budget=upper_gpus,
            min_gpu_budget=lower_gpus,
            min_gpus_per_worker=1,
            enable_wideep=facts.enable_wideep,
            allow_moe_pure_tp=True,
        )
        if not pairs:
            return []
        prefill_shapes = list(dict.fromkeys(pair.prefill.shape for pair in pairs))
        decode_shapes = list(dict.fromkeys(pair.decode.shape for pair in pairs))
        memory_fraction = _backend_memory_fraction(req.backend, backend_version)
        prefill_tokens = feasible_shape_tokens(
            prefill_shapes,
            model_name=model_path,
            hardware_sku=req.system,
            backend=backend,
            backend_version=backend_version,
            max_seq_len=context_tokens,
            max_num_tokens=context_tokens,
            # Prefill only needs to hold one sequence transiently.
            max_batch_size=1,
            memory_fraction=memory_fraction,
        )
        decode_tokens = feasible_shape_tokens(
            decode_shapes,
            model_name=model_path,
            hardware_sku=req.system,
            backend=backend,
            backend_version=backend_version,
            max_seq_len=context_tokens,
            max_num_tokens=context_tokens,
            max_batch_size=max(1, target_concurrency),
            memory_fraction=memory_fraction,
        )
    except Exception as error:  # disagg is an optional comparison set
        logger.warning(
            "Disaggregated capacity options unavailable for %s on %s: %s",
            req.model_path,
            req.system,
            error,
        )
        return []

    if not prefill_tokens or not decode_tokens:
        return []

    def candidate_for(
        worker: Any,
        tokens: dict[Any, int],
        *,
        prefix_tokens: int = 0,
    ) -> _CapacityCandidate:
        shape = worker.shape
        return _CapacityCandidate(
            shape=_CapacityShape(
                tp=shape.tp,
                dp=shape.dp,
                moe_tp=shape.moe_tp,
                moe_ep=shape.moe_ep,
                per_rank_tokens=tokens[shape],
            ),
            replicas=worker.replicas,
            context_tokens=context_tokens,
            prefix_tokens=prefix_tokens,
        )

    # The decode pool holds the resident sequences, so it is the side that
    # credits the shared prefix. Prefill only holds one sequence transiently.
    prefix_tokens = _capacity_prefix_credit(req, context_tokens)
    candidates: list[_DisaggCapacityCandidate] = []
    seen: set[tuple[int, int, int, int, int, int]] = set()
    for pair in pairs:
        if pair.prefill.shape not in prefill_tokens or pair.decode.shape not in decode_tokens:
            continue
        prefill = candidate_for(pair.prefill, prefill_tokens)
        decode = candidate_for(pair.decode, decode_tokens, prefix_tokens=prefix_tokens)
        if decode.capacity_sequences < target_concurrency:
            continue
        total = prefill.total_gpus + decode.total_gpus
        if total > upper_gpus or total < lower_gpus:
            continue
        if minimum_gpus is not None and total <= minimum_gpus:
            continue
        key = (
            prefill.shape.tp,
            prefill.shape.dp,
            prefill.replicas,
            decode.shape.tp,
            decode.shape.dp,
            decode.replicas,
        )
        if key in seen:
            continue
        seen.add(key)
        candidates.append(_DisaggCapacityCandidate(prefill, decode))
    return candidates


def _disagg_capacity_order(candidate: _DisaggCapacityCandidate) -> tuple[int, ...]:
    prefill = candidate.prefill.shape
    decode = candidate.decode.shape
    return (
        candidate.total_gpus,
        -candidate.capacity_sequences,
        -decode.per_rank_tokens,
        candidate.prefill.total_gpus,
        prefill.tp,
        prefill.dp,
        decode.tp,
        decode.dp,
        candidate.decode.replicas,
    )


def _agg_candidate_signature(candidate: _CapacityCandidate) -> tuple[int, int, int, int, int]:
    shape = candidate.shape
    return (shape.tp, shape.dp, shape.moe_tp, shape.moe_ep, candidate.replicas)


def _disagg_candidate_signature(
    candidate: _DisaggCapacityCandidate,
) -> tuple[int, int, int, int, int, int, int]:
    prefill = candidate.prefill.shape
    decode = candidate.decode.shape
    return (
        prefill.tp,
        prefill.dp,
        prefill.moe_tp,
        prefill.moe_ep,
        decode.tp,
        decode.dp,
        candidate.decode.replicas,
    )


def _select_disagg_representatives(
    candidates: list[_DisaggCapacityCandidate],
    *,
    limit: int = 2,
) -> list[_DisaggCapacityCandidate]:
    """Pick the smallest P/D option plus one at a larger GPU count."""
    if not candidates or limit <= 0:
        return []
    ordered = sorted(candidates, key=_disagg_capacity_order)
    selected = [ordered[0]]
    for candidate in ordered[1:]:
        if len(selected) >= limit:
            break
        if candidate.total_gpus > selected[0].total_gpus:
            selected.append(candidate)
    if len(selected) < limit:
        for candidate in ordered[1:]:
            if len(selected) >= limit:
                break
            if candidate not in selected:
                selected.append(candidate)
    return selected[:limit]


def _select_capacity_options(
    *,
    aggregate_fitting: list[_CapacityCandidate],
    aggregate_best_effort: list[_CapacityCandidate],
    disagg_candidates: list[_DisaggCapacityCandidate],
    option_count: int,
) -> list[tuple[str, _CapacityCandidate | _DisaggCapacityCandidate]]:
    """Build the ranked option list: minimum, ties, larger, then P/D."""
    if option_count <= 0:
        return []
    if not aggregate_fitting:
        ordered = sorted(aggregate_best_effort, key=_capacity_shortfall_order)
        return [("shortfall", candidate) for candidate in ordered[:option_count]]

    minimum = min(aggregate_fitting, key=_capacity_order)
    selected: list[tuple[str, _CapacityCandidate | _DisaggCapacityCandidate]] = [
        ("minimum", minimum)
    ]
    chosen_agg = {_agg_candidate_signature(minimum)}
    minimum_gpus = minimum.total_gpus

    ties = [
        candidate
        for candidate in aggregate_fitting
        if candidate.total_gpus == minimum_gpus
        and _agg_candidate_signature(candidate) not in chosen_agg
    ]
    for candidate in sorted(ties, key=_capacity_order)[:3]:
        selected.append(("same_gpus", candidate))
        chosen_agg.add(_agg_candidate_signature(candidate))

    larger_source = sorted(
        (
            candidate
            for candidate in aggregate_fitting
            if candidate.total_gpus > minimum_gpus
            and _agg_candidate_signature(candidate) not in chosen_agg
        ),
        key=_capacity_order,
    )
    larger: list[_CapacityCandidate] = []
    seen_gpu_counts: set[int] = set()
    for candidate in larger_source:
        if len(larger) >= 2:
            break
        if candidate.total_gpus in seen_gpu_counts:
            continue
        larger.append(candidate)
        seen_gpu_counts.add(candidate.total_gpus)
    if len(larger) < 2:
        for candidate in larger_source:
            if len(larger) >= 2:
                break
            if candidate in larger:
                continue
            larger.append(candidate)
    for candidate in larger:
        selected.append(("larger", candidate))
        chosen_agg.add(_agg_candidate_signature(candidate))

    disagg_selected = _select_disagg_representatives(disagg_candidates)
    for candidate in disagg_selected:
        selected.append(("disaggregated", candidate))

    if len(selected) < option_count:
        for candidate in sorted(aggregate_fitting, key=_capacity_order):
            if len(selected) >= option_count:
                break
            signature = _agg_candidate_signature(candidate)
            if signature in chosen_agg:
                continue
            role = "same_gpus" if candidate.total_gpus == minimum_gpus else "larger"
            selected.append((role, candidate))
            chosen_agg.add(signature)
    if len(selected) < option_count:
        chosen_disagg = {_disagg_candidate_signature(candidate) for candidate in disagg_selected}
        for candidate in sorted(disagg_candidates, key=_disagg_capacity_order):
            if len(selected) >= option_count:
                break
            if _disagg_candidate_signature(candidate) in chosen_disagg:
                continue
            selected.append(("disaggregated", candidate))
            chosen_disagg.add(_disagg_candidate_signature(candidate))
    return selected[:option_count]


def _capacity_option_id(
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
    *,
    used: set[str],
) -> str:
    if isinstance(candidate, _DisaggCapacityCandidate):
        prefill = candidate.prefill.shape
        decode = candidate.decode.shape
        base = (
            f"disagg-pt{prefill.tp}-pd{prefill.dp}-pr{candidate.prefill.replicas}"
            f"-dt{decode.tp}-dd{decode.dp}-dr{candidate.decode.replicas}"
            f"-me{decode.moe_ep}"
        )
    else:
        shape = candidate.shape
        base = f"agg-t{shape.tp}-d{shape.dp}-mt{shape.moe_tp}-me{shape.moe_ep}-r{candidate.replicas}"
    option_id = base
    suffix = 2
    while option_id in used:
        option_id = f"{base}-{suffix}"
        suffix += 1
    used.add(option_id)
    return option_id



def _capacity_order(candidate: _CapacityCandidate) -> tuple[int, ...]:
    shape = candidate.shape
    return (
        candidate.total_gpus,
        -candidate.capacity_sequences,
        -shape.per_rank_tokens,
        candidate.shape.gpus_per_worker,
        shape.tp,
        shape.dp,
        shape.moe_tp,
        shape.moe_ep,
        candidate.replicas,
    )


def _capacity_shortfall_order(candidate: _CapacityCandidate) -> tuple[int, ...]:
    shape = candidate.shape
    return (
        -candidate.capacity_sequences,
        candidate.total_gpus,
        -shape.per_rank_tokens,
        candidate.shape.gpus_per_worker,
        shape.tp,
        shape.dp,
        shape.moe_tp,
        shape.moe_ep,
        candidate.replicas,
    )


def _capacity_prediction(
    req: RecommendRequest,
    model_path: str,
    *,
    backend_version: str,
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
    target_concurrency: int,
    include: set[str] | None = None,
) -> tuple[Any | None, str | None]:
    """Simulate one capacity option at the requested concurrency.

    Capacity does not depend on this replay, so a coverage gap in the timing
    data must not fail the sizing answer. The caller reports the capacity block
    with ``performance_available=false`` and a reason instead.
    """
    if isinstance(candidate, _DisaggCapacityCandidate):
        prefill = candidate.prefill
        decode = candidate.decode
        prediction_req = EstimateRequest(
            model_path=model_path,
            system=req.system,
            backend=req.backend,
            backend_version=backend_version,
            isl=req.isl,
            osl=req.osl,
            prefix=req.prefix,
            max_seq_len=req.max_seq_len,
            max_num_seqs=max(1, math.ceil(target_concurrency / decode.replicas)),
            mode="disagg",
            prefill_tp_size=prefill.shape.tp,
            prefill_pp_size=1,
            prefill_moe_tp_size=prefill.shape.moe_tp,
            prefill_moe_ep_size=prefill.shape.moe_ep,
            prefill_num_workers=prefill.replicas,
            prefill_batch_size=max(1, math.ceil(target_concurrency / prefill.replicas)),
            decode_tp_size=decode.shape.tp,
            decode_pp_size=1,
            decode_moe_tp_size=decode.shape.moe_tp,
            decode_moe_ep_size=decode.shape.moe_ep,
            decode_num_workers=decode.replicas,
            decode_batch_size=max(1, math.ceil(target_concurrency / decode.replicas)),
            attention_dp_size=decode.shape.dp,
            batch_size=target_concurrency,
            requests_per_load_unit=_demand_requests_per_load_unit(),
            database_mode=req.database_mode,
            gpu_memory_utilization=_backend_memory_fraction(req.backend, backend_version),
            simulator="aisim",
        )
    else:
        replicas = candidate.replicas
        per_replica = max(1, math.ceil(target_concurrency / replicas))
        prediction_req = EstimateRequest(
            model_path=model_path,
            system=req.system,
            backend=req.backend,
            backend_version=backend_version,
            isl=req.isl,
            osl=req.osl,
            prefix=req.prefix,
            max_seq_len=req.max_seq_len,
            max_num_seqs=per_replica,
            tp_size=candidate.shape.tp,
            pp_size=1,
            attention_dp_size=candidate.shape.dp,
            moe_tp_size=candidate.shape.moe_tp,
            moe_ep_size=candidate.shape.moe_ep,
            batch_size=per_replica,
            # One request per concurrency slot is enough to measure steady state;
            # the /predict default stops after a single total request instead.
            requests_per_load_unit=_demand_requests_per_load_unit(),
            database_mode=req.database_mode,
            gpu_memory_utilization=_backend_memory_fraction(req.backend, backend_version),
            simulator="aisim",
        )
    try:
        return _run_aisimulate_prediction(
            prediction_req, {"engine"} if include and "engine" in include else set()
        ), None
    except Exception as error:  # capacity does not gate on timing data
        logger.warning(
            "Capacity performance simulation unavailable for %s on %s: %s",
            req.model_path,
            req.system,
            error,
        )
        reason = str(error) or error.__class__.__name__
        return None, reason[:500]


def _capacity_config(
    req: RecommendRequest,
    *,
    backend_version: str,
    candidate: _CapacityCandidate,
    target_concurrency: int,
    prediction: Any | None,
) -> RecommendConfig:
    summary = prediction.summary if prediction is not None else {}
    replicas = candidate.replicas
    total_gpus = candidate.total_gpus
    worker_throughput = _metric(summary, "output_throughput_tok_s", "tokens_per_second")
    cluster_throughput = worker_throughput * replicas if worker_throughput is not None else None
    worker_power = _metric(summary, "power_w", "mean_power_w")
    gemm = summary.get("gemm") or summary.get("gemm_quant_mode")
    kvcache = summary.get("kvcache") or summary.get("kvcache_quant_mode")
    return RecommendConfig(
        total_gpus_needed=total_gpus,
        replicas_needed=replicas,
        # One replica's GPU count is the scalable unit; total_gpus_needed is
        # the cluster total. The two stay distinct so a cost calculator does
        # not multiply the deployment a second time.
        num_total_gpus=candidate.shape.gpus_per_worker,
        tp=candidate.shape.tp,
        pp=1,
        dp=candidate.shape.dp,
        cp=1,
        moe_tp=candidate.shape.moe_tp,
        moe_ep=candidate.shape.moe_ep,
        bs=target_concurrency,
        ttft=_metric(summary, "ttft_ms", "mean_ttft_ms"),
        tpot=_metric(summary, "tpot_ms", "mean_tpot_ms", "itl_ms"),
        request_latency=_metric(summary, "e2e_latency_ms", "mean_e2e_latency_ms"),
        concurrency=target_concurrency,
        tokens_per_second=cluster_throughput,
        tokens_per_second_per_gpu=(
            cluster_throughput / total_gpus
            if cluster_throughput is not None and total_gpus > 0
            else None
        ),
        tokens_per_second_per_user=(
            cluster_throughput / target_concurrency
            if cluster_throughput is not None and target_concurrency > 0
            else None
        ),
        memory=_metric(summary, "memory_gb", "memory", "peak_memory_gb"),
        power_w=worker_power * replicas if worker_power is not None else None,
        model=req.model_path,
        system=req.system,
        backend=req.backend,
        backend_version=backend_version,
        gemm=str(gemm) if gemm is not None else None,
        kvcache=str(kvcache) if kvcache is not None else None,
        mode="agg",
        simulator="aisim",
    )


def _capacity_disagg_config(
    req: RecommendRequest,
    *,
    backend_version: str,
    candidate: _DisaggCapacityCandidate,
    target_concurrency: int,
    prediction: Any | None,
) -> RecommendConfig:
    summary = prediction.summary if prediction is not None else {}
    total_gpus = candidate.total_gpus
    throughput = _metric(summary, "output_throughput_tok_s", "tokens_per_second")
    power = _metric(summary, "power_w", "mean_power_w")
    gemm = summary.get("gemm") or summary.get("gemm_quant_mode")
    kvcache = summary.get("kvcache") or summary.get("kvcache_quant_mode")
    prefill_batch = max(1, math.ceil(target_concurrency / candidate.prefill.replicas))
    decode_batch = max(1, math.ceil(target_concurrency / candidate.decode.replicas))
    return RecommendConfig(
        total_gpus_needed=total_gpus,
        # A P/D deployment is one scalable unit; its prefill and decode pools
        # are sized independently and are not replicated as a single block.
        replicas_needed=1,
        num_total_gpus=total_gpus,
        bs=target_concurrency,
        ttft=_metric(summary, "ttft_ms", "mean_ttft_ms"),
        tpot=_metric(summary, "tpot_ms", "mean_tpot_ms", "itl_ms"),
        request_latency=_metric(summary, "e2e_latency_ms", "mean_e2e_latency_ms"),
        concurrency=target_concurrency,
        tokens_per_second=throughput,
        tokens_per_second_per_gpu=(
            throughput / total_gpus if throughput is not None and total_gpus > 0 else None
        ),
        tokens_per_second_per_user=(
            throughput / target_concurrency
            if throughput is not None and target_concurrency > 0
            else None
        ),
        memory=_metric(summary, "memory_gb", "memory", "peak_memory_gb"),
        power_w=power,
        model=req.model_path,
        system=req.system,
        backend=req.backend,
        backend_version=backend_version,
        gemm=str(gemm) if gemm is not None else None,
        kvcache=str(kvcache) if kvcache is not None else None,
        mode="disagg",
        prefill_config=WorkerConfig(
            tp=candidate.prefill.shape.tp,
            pp=1,
            dp=candidate.prefill.shape.dp,
            cp=1,
            moe_tp=candidate.prefill.shape.moe_tp,
            moe_ep=candidate.prefill.shape.moe_ep,
            num_workers=candidate.prefill.replicas,
            batch_size=prefill_batch,
            backend_version=backend_version,
        ),
        decode_config=WorkerConfig(
            tp=candidate.decode.shape.tp,
            pp=1,
            dp=candidate.decode.shape.dp,
            cp=1,
            moe_tp=candidate.decode.shape.moe_tp,
            moe_ep=candidate.decode.shape.moe_ep,
            num_workers=candidate.decode.replicas,
            batch_size=decode_batch,
            backend_version=backend_version,
        ),
        simulator="aisim",
    )


def _engine_with_option_replicas(
    engine: EngineSection,
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
) -> EngineSection:
    """The probe's limits, with the replica counts the capacity option selected.

    The performance probe simulates one worker, so the engine section it
    returns reports the probe's replica count, not the option's. Capacity chose
    how many workers hold the target concurrency, and that is what a deployment
    renders.
    """

    def with_replicas(role: EngineRole | None, replicas: int) -> EngineRole | None:
        if role is None:
            return None
        return role.model_copy(
            update={"replicas": EngineField(value=replicas, source="evaluated")}
        )

    if isinstance(candidate, _DisaggCapacityCandidate):
        return engine.model_copy(
            update={
                "prefill": with_replicas(engine.prefill, candidate.prefill.replicas),
                "decode": with_replicas(engine.decode, candidate.decode.replicas),
            }
        )
    return engine.model_copy(
        update={"agg": with_replicas(engine.agg, candidate.replicas)}
    )


def _capacity_option_config(
    req: RecommendRequest,
    *,
    backend_version: str,
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
    target_concurrency: int,
    prediction: Any | None,
) -> RecommendConfig:
    if isinstance(candidate, _DisaggCapacityCandidate):
        config = _capacity_disagg_config(
            req,
            backend_version=backend_version,
            candidate=candidate,
            target_concurrency=target_concurrency,
            prediction=prediction,
        )
    else:
        config = _capacity_config(
            req,
            backend_version=backend_version,
            candidate=candidate,
            target_concurrency=target_concurrency,
            prediction=prediction,
        )
    if prediction is not None:
        config.warnings.extend(str(w) for w in getattr(prediction, "warnings", []) or [])
        # The prediction carries its compiled spec only when the caller asked
        # for engine limits; when it does, they belong to this option. The probe
        # ran one worker, so replace its replica count with the option's.
        engine = _prediction_engine(prediction, model=req.model_path)
        if engine is not None:
            config.engine = _engine_with_option_replicas(engine, candidate)
    if req.inclusive_tpot:
        config.tpot = _inclusive_tpot(config.ttft, config.tpot, req.osl)
    return config


def _capacity_option_outcome(
    *,
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
    context_tokens: int,
    target_concurrency: int,
    minimum_gpus: int | None,
    evaluated_shapes: int,
    feasible_shapes: int,
    prediction: Any | None,
    unavailable_reason: str | None,
) -> CapacityOutcome:
    fits = candidate.capacity_sequences >= target_concurrency
    short_by = max(0, target_concurrency - candidate.capacity_sequences)
    common = {
        "target_concurrency": target_concurrency,
        "context_per_sequence_tokens": context_tokens,
        # The credit actually applied per rank. Zero when no prefix was
        # requested or it was not shorter than the peak context.
        "shared_prefix_tokens": candidate.prefix_tokens,
        "capacity_tokens": candidate.capacity_tokens,
        "capacity_sequences": candidate.capacity_sequences,
        "fits": fits,
        "shortfall_sequences": None if fits else short_by,
        # Tokens belonging to the sequences that do not fit. With a shared
        # prefix, each missing sequence needs only its suffix, so the shortfall
        # is measured in suffix tokens. The aggregate pool can exceed
        # `target * context_tokens` while still not holding whole sequences,
        # because unused KV in one replica cannot serve another.
        "shortfall_tokens": None if fits else short_by * candidate.suffix_tokens,
        "minimum_gpus": minimum_gpus,
        "evaluated_shapes": evaluated_shapes,
        "feasible_shapes": feasible_shapes,
        "exhaustive": True,
        "performance_available": prediction is not None,
        "performance_unavailable_reason": unavailable_reason,
        "simulator": "aisim",
    }
    if isinstance(candidate, _DisaggCapacityCandidate):
        return CapacityOutcome(
            **common,
            mode="disagg",
            # The decode pool holds resident sequences; the prefill pool only
            # holds one sequence transiently.
            per_rank_tokens=candidate.decode.shape.per_rank_tokens,
            replicas=candidate.decode.replicas,
            attention_dp=candidate.decode.shape.dp,
            prefill_replicas=candidate.prefill.replicas,
            decode_replicas=candidate.decode.replicas,
            prefill_gpus=candidate.prefill.total_gpus,
            decode_gpus=candidate.decode.total_gpus,
        )
    return CapacityOutcome(
        **common,
        per_rank_tokens=candidate.shape.per_rank_tokens,
        replicas=candidate.replicas,
        attention_dp=candidate.shape.dp,
    )


def _attach_capacity_config_extras(
    req: RecommendRequest,
    model_path: str,
    *,
    config: RecommendConfig,
    candidate: _CapacityCandidate | _DisaggCapacityCandidate,
    backend_version: str,
    target_concurrency: int,
    include: set[str],
) -> None:
    """Add optional serving-config and memory detail to one capacity option."""
    if isinstance(candidate, _DisaggCapacityCandidate):
        if "memory" in include:
            for worker, context_length in (
                (config.prefill_config, req.prefill_max_seq_len or req.max_seq_len),
                (config.decode_config, req.decode_max_seq_len or req.max_seq_len),
            ):
                if worker and worker.tp:
                    worker.memory_breakdown = _build_memory_breakdown(
                        model_path,
                        req.system,
                        req.backend,
                        backend_version,
                        worker.tp,
                        worker.pp or 1,
                        req.isl,
                        req.osl,
                        worker.batch_size or 1,
                        moe_tp=worker.moe_tp,
                        moe_ep=worker.moe_ep,
                        max_seq_len=context_length,
                        memory_fraction=_backend_memory_fraction(req.backend, backend_version),
                        attention_dp=worker.dp or 1,
                    )
            if config.memory is None:
                config.memory = max(
                    (
                        memory_gb
                        for worker in (config.prefill_config, config.decode_config)
                        if worker is not None
                        for memory_gb in [_memory_breakdown_gb(worker.memory_breakdown)]
                        if memory_gb is not None
                    ),
                    default=None,
                )
        return

    if "config" in include:
        config.serving_config = _build_serving_config(
            req.backend,
            candidate.shape.tp,
            req.isl,
            req.osl,
            target_concurrency,
            config.gemm,
            req.prefix,
            max_seq_len=req.max_seq_len,
            backend_version=backend_version,
            max_num_seqs=target_concurrency,
        )
    if "memory" in include:
        config.memory_breakdown = _build_memory_breakdown(
            model_path,
            req.system,
            req.backend,
            backend_version,
            candidate.shape.tp,
            1,
            req.isl,
            req.osl,
            target_concurrency,
            moe_tp=candidate.shape.moe_tp,
            moe_ep=candidate.shape.moe_ep,
            max_seq_len=req.max_seq_len,
            attention_dp=candidate.shape.dp,
        )
        if config.memory is None:
            config.memory = _memory_breakdown_gb(config.memory_breakdown)


def _simulate_capacity_option_predictions(
    req: RecommendRequest,
    model_path: str,
    *,
    backend_version: str,
    candidates: list[_CapacityCandidate | _DisaggCapacityCandidate],
    target_concurrency: int,
    include: set[str] | None = None,
) -> dict[int, tuple[Any | None, str | None]]:
    """Simulate options in priority order under one shared wall-clock budget.

    Capacity is already decided, so missing a simulation is not an error. The
    primary option is submitted first, then the P/D representatives, then the
    remaining alternatives. At most two simulations run concurrently.
    """
    if not candidates:
        return {}
    deadline = time.monotonic() + _CAPACITY_OPTION_SIMULATION_BUDGET_S
    results: dict[int, tuple[Any | None, str | None]] = {}
    executor = concurrent.futures.ThreadPoolExecutor(
        max_workers=_CAPACITY_OPTION_SIMULATION_WORKERS
    )
    pending: dict[concurrent.futures.Future[tuple[Any | None, str | None]], int] = {}
    next_index = 0
    try:
        while next_index < len(candidates) or pending:
            while next_index < len(candidates) and len(pending) < _CAPACITY_OPTION_SIMULATION_WORKERS:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                # Hold a process-wide slot until this simulation actually
                # finishes, even if the response budget expires first. New
                # requests cannot start work the abandoned simulation is still
                # consuming CPU for.
                if not _CAPACITY_SIMULATION_SLOTS.acquire(timeout=remaining):
                    break
                index = next_index
                next_index += 1
                try:
                    future = executor.submit(
                        _capacity_prediction,
                        req,
                        model_path,
                        backend_version=backend_version,
                        candidate=candidates[index],
                        target_concurrency=target_concurrency,
                        include=include,
                    )
                except BaseException:
                    _CAPACITY_SIMULATION_SLOTS.release()
                    raise
                future.add_done_callback(
                    lambda _future: _CAPACITY_SIMULATION_SLOTS.release()
                )
                pending[future] = index
            if not pending:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            done, _ = concurrent.futures.wait(
                pending,
                timeout=remaining,
                return_when=concurrent.futures.FIRST_COMPLETED,
            )
            for future in done:
                index = pending.pop(future)
                try:
                    results[index] = future.result()
                except Exception as error:  # a failed option must not fail the run
                    reason = str(error) or error.__class__.__name__
                    results[index] = (None, reason[:500])
    finally:
        # Do not block the response on a simulation that outlived the budget.
        executor.shutdown(wait=False, cancel_futures=True)
    for index in range(len(candidates)):
        results.setdefault(
            index,
            (None, "The shared performance-simulation budget ended before this option ran."),
        )
    return results


def _run_capacity_recommendation(
    req: RecommendRequest,
    *,
    include: set[str],
    effective_path: str | None = None,
) -> tuple[RecommendConfig, CapacityOutcome, SweepMeta, list[CapacityOption]]:
    """Size a deployment for ``target_concurrency`` sequences and rank options.

    Selection is a deterministic enumeration of the SDK's search space
    (``algorithm="enumerate"``), not a sampled sweep: an SLA-free residency
    question has no sweep objective, and sampling could miss the true minimum.
    ``configs[0]`` remains the primary recommendation; the comparison set is
    returned separately as ``capacity_options``.
    """
    from aisim.sweeper.kv_estimate import resolve_backend_version

    backend = _sdk_backend_id(req.backend)
    target_concurrency = int(req.target_concurrency or 0)
    context_tokens = _capacity_context_tokens(req)
    lower_gpus, upper_gpus = _effective_gpu_window(req)
    explicit_top_n = "top_n" in getattr(req, "model_fields_set", set())
    option_count = int(req.top_n) if explicit_top_n else _CAPACITY_OPTION_DEFAULT_COUNT

    with _model_config_context(req, effective_path) as model_path:
        backend_version = req.backend_version or resolve_backend_version(req.system, backend)
        shapes = _capacity_shapes(
            req,
            model_path,
            backend=backend,
            backend_version=backend_version,
            context_tokens=context_tokens,
            gpu_budget=upper_gpus,
        )
        if not shapes:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{req.model_path} on {req.system}: no aggregated parallel configuration "
                    f"holds a {context_tokens}-token sequence within "
                    f"{_gpu_window_label(lower_gpus, upper_gpus)} GPUs "
                    f"({req.backend} KV-cache estimate)."
                ),
            )
        aggregate_fitting, aggregate_best_effort, minimum_gpus = _capacity_aggregate_candidates(
            shapes,
            target_concurrency=target_concurrency,
            context_tokens=context_tokens,
            lower_gpus=lower_gpus,
            upper_gpus=upper_gpus,
            prefix_tokens=_capacity_prefix_credit(req, context_tokens),
        )
        if minimum_gpus is None:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{req.model_path} on {req.system}: no aggregated parallel configuration "
                    f"holds even one {context_tokens}-token sequence within "
                    f"{_gpu_window_label(lower_gpus, upper_gpus)} GPUs "
                    f"({req.backend} KV-cache estimate)."
                ),
            )

        disagg_candidates = _capacity_disagg_candidates(
            req,
            model_path,
            backend=backend,
            backend_version=backend_version,
            context_tokens=context_tokens,
            target_concurrency=target_concurrency,
            lower_gpus=lower_gpus,
            upper_gpus=upper_gpus,
            minimum_gpus=minimum_gpus,
        )
        if not explicit_top_n and not disagg_candidates:
            option_count = min(option_count, _CAPACITY_OPTION_DEFAULT_COUNT_NO_DISAGG)
        selected = _select_capacity_options(
            aggregate_fitting=aggregate_fitting,
            aggregate_best_effort=aggregate_best_effort,
            disagg_candidates=disagg_candidates,
            option_count=option_count,
        )
        if not selected:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{req.model_path} on {req.system}: no capacity deployment fits within "
                    f"{_gpu_window_label(lower_gpus, upper_gpus)} GPUs "
                    f"({req.backend} KV-cache estimate)."
                ),
            )

        # Simulate the primary first, then the P/D representatives, then the
        # remaining alternatives, under one shared budget. The response keeps
        # the comparison ranking; only simulation priority changes.
        priority = (
            [0]
            + [index for index, (role, _candidate) in enumerate(selected) if role == "disaggregated"]
            + [
                index
                for index, (role, _candidate) in enumerate(selected)
                if index != 0 and role != "disaggregated"
            ]
        )
        priority_results = _simulate_capacity_option_predictions(
            req,
            model_path,
            backend_version=backend_version,
            candidates=[selected[index][1] for index in priority],
            target_concurrency=target_concurrency,
            include=include,
        )
        predictions = {
            selected_index: priority_results[position]
            for position, selected_index in enumerate(priority)
        }

        options: list[CapacityOption] = []
        used_ids: set[str] = set()
        # Rank 1 is the fewest-GPU option that holds the target, which can need
        # more GPUs than the fewest that hold a single sequence. Measure "over
        # minimum" from rank 1 when the target fits, so the primary reports 0.
        # A shortfall still measures from the single-sequence minimum.
        baseline_gpus = selected[0][1].total_gpus if aggregate_fitting else minimum_gpus
        for index, (role, candidate) in enumerate(selected):
            prediction, unavailable_reason = predictions[index]
            config = _capacity_option_config(
                req,
                backend_version=backend_version,
                candidate=candidate,
                target_concurrency=target_concurrency,
                prediction=prediction,
            )
            if unavailable_reason is not None:
                config.warnings.append(
                    "Performance simulation was unavailable for this configuration; "
                    "the capacity result does not depend on it."
                )
            _attach_capacity_config_extras(
                req,
                model_path,
                config=config,
                candidate=candidate,
                backend_version=backend_version,
                target_concurrency=target_concurrency,
                include=include,
            )
            outcome = _capacity_option_outcome(
                candidate=candidate,
                context_tokens=context_tokens,
                target_concurrency=target_concurrency,
                minimum_gpus=minimum_gpus,
                evaluated_shapes=len(shapes),
                feasible_shapes=len(shapes),
                prediction=prediction,
                unavailable_reason=unavailable_reason,
            )
            options.append(
                CapacityOption(
                    option_id=_capacity_option_id(candidate, used=used_ids),
                    rank=index + 1,
                    role=role,  # type: ignore[arg-type]
                    gpus_over_minimum=max(0, candidate.total_gpus - baseline_gpus),
                    config=config,
                    capacity=outcome,
                )
            )

        primary = options[0]
        sweep = SweepMeta(
            algorithm="enumerate",
            # Every enumerated shape was evaluated by the KV estimate; the
            # budget cannot be "exhausted" because the search is exhaustive.
            max_trials=len(shapes),
            evaluated=len(shapes),
            feasible=len(shapes),
            timed_out=0,
            budget_exhausted=False,
            strict_sla=False,
            window_min_gpus=lower_gpus,
            window_max_gpus=upper_gpus,
            configured_max_gpus=_max_candidate_gpus(),
            effective_max_gpus=upper_gpus,
            # Capacity enumerates aggregated shapes, then the disaggregated
            # comparison set. Coverage follows the enumeration that ran, not
            # the options a top-N cut keeps: truncation can hide a P/D option
            # that was still searched. Performance-simulation availability is
            # reported separately on each option.
            modes_searched=(["agg", "disagg"] if disagg_candidates else ["agg"]),
        )
        return primary.config, primary.capacity, sweep, options


def _run_aisimulate_recommendation(
    req: RecommendRequest,
    *,
    window: tuple[int, int] | None = None,
    max_trials_override: int | None = None,
    parallelism_override: int | None = None,
    candidate_timeout_override: int | None = None,
    effective_path: str | None = None,
):
    from aisim.recommend import run_recommendation

    with _model_config_context(req, effective_path) as model_path:
        return run_recommendation(
            _aisimulate_recommendation_config(
                req,
                window=window,
                model_path=model_path,
                max_trials_override=max_trials_override,
                parallelism_override=parallelism_override,
                candidate_timeout_override=candidate_timeout_override,
            ),
            stack="engine",
            runner_factory=_aisimulate_runner_factory(),
            show_progress=False,
        )


def _run_pareto_recommendation(
    req: RecommendRequest, *, effective_path: str | None = None
) -> tuple[Any, tuple[int, int]]:
    """Run a Pareto sweep from the model's own fit floor.

    The window is resolved inside the version-fallback closure so the preflight
    estimates KV capacity with the same backend version the sweep will use.
    Resolution is service-owned: the request carries no GPU bounds.
    """
    window = _pareto_auto_window(req, **_evaluation_kwargs(effective_path))
    return (
        _run_aisimulate_recommendation(
            req, window=window, **_evaluation_kwargs(effective_path)
        ),
        window,
    )


def _run_aisimulate_prediction(
    req: EstimateRequest, include: set[str], *, effective_path: str | None = None
):
    from aisim.compiler import prediction_to_replay_spec
    from aisim.sweeper.replay import ReplayOutputRequirements

    with _model_config_context(req, effective_path) as model_path:
        prediction_req = req.model_copy(update={"model_path": model_path})
        config = _aisimulate_prediction_config(prediction_req)
        recorder = active_recorder()
        if recorder is not None:
            recorder.prediction(
                _recorded_prediction_document(config),
                label="Prediction",
                include_memory_detail="memory" in include,
            )
        spec = prediction_to_replay_spec(config)
        runner = _aisimulate_runner_factory().create(worker_id=0)
        report = runner.run(
            spec,
            output_requirements=ReplayOutputRequirements(
                include_raw_report=True,
                capture_memory_diagnostics="memory" in include,
            ),
        )
        result = _PredictionResult(dict(report.metrics))
        if "engine" in include:
            result.spec = spec
            result.spec_config = config
        return result


#: One cached fallback per request shape, so a blank-version request pays the
#: failed attempt once instead of on every call. The shape is part of the key:
#: a version can cover one shape and miss another, and a cached fallback must
#: not skip a default that works for a different request. Least-recently-used
#: entries are evicted so sustained traffic cannot grow it without bound.
#: Synchronous handlers run in a threadpool, so cache access is locked.
_VERSION_FALLBACK_CACHE_LOCK = threading.Lock()
_VERSION_FALLBACK_CACHE: OrderedDict[tuple[str, str, str, str, str], str] = OrderedDict()
_VERSION_FALLBACK_CACHE_MAX = 512

#: Bound the extra replay work: the system default plus the two newest versions.
_VERSION_FALLBACK_ATTEMPTS = 3

#: The SDK slot alias that means "the system default" (see
#: ``resolve_query_version``). ``previous`` and ``next`` name specific slots.
_DEFAULT_VERSION_ALIAS = "current"


def _clear_version_fallback_cache() -> None:
    """Drop the resolved-version cache (used by tests and after data reloads)."""
    with _VERSION_FALLBACK_CACHE_LOCK:
        _VERSION_FALLBACK_CACHE.clear()


def _fallback_cache_key(req: Any, default: str | None) -> tuple[str, str, str, str, str]:
    """Model, system, backend, resolved default, and the request shape.

    Coverage gaps depend on the compute shape, so keying on the model alone
    would let a fallback for one workload skip the default for another. The
    resolved default is part of the key too: when the SDK moves its ``current``
    slot, a cached fallback must not bypass the new default. The shape is
    hashed so a large ``model_config`` does not stay resident.
    """
    shape = req.model_dump(mode="json", exclude={"backend_version"})
    digest = hashlib.sha256(
        json.dumps(shape, sort_keys=True, default=str, separators=(",", ":")).encode()
    ).hexdigest()
    return (req.model_path, req.system, _sdk_backend_id(req.backend), default or "", digest)


def _fallback_cache_get(cache_key: tuple[str, str, str, str, str]) -> str | None:
    """Read a cached fallback and mark it most recently used."""
    with _VERSION_FALLBACK_CACHE_LOCK:
        cached = _VERSION_FALLBACK_CACHE.get(cache_key)
        if cached is not None:
            _VERSION_FALLBACK_CACHE.move_to_end(cache_key)
        return cached


def _fallback_cache_put(cache_key: tuple[str, str, str, str, str], version: str) -> bool:
    """Store a resolved fallback, evicting least-recently-used entries.

    Returns whether this was a new entry, so the caller logs each model once
    rather than on every request that hits the cache.
    """
    with _VERSION_FALLBACK_CACHE_LOCK:
        is_new = cache_key not in _VERSION_FALLBACK_CACHE
        _VERSION_FALLBACK_CACHE[cache_key] = version
        _VERSION_FALLBACK_CACHE.move_to_end(cache_key)
        while len(_VERSION_FALLBACK_CACHE) > _VERSION_FALLBACK_CACHE_MAX:
            _VERSION_FALLBACK_CACHE.popitem(last=False)
        return is_new


def _run_with_version_fallback(
    req: Any,
    run: Callable[[], Any],
    *,
    deadline: float | None = None,
) -> tuple[Any, str | None]:
    """Resolve an omitted ``backend_version`` to a version that can serve the model.

    A blank version (or the ``current`` alias, which means the same thing) is
    resolved to a literal version. The system default is right for most models,
    but a model can be missing from that version's op-level data while a newer
    version covers it (dense Gemma-4 31B is absent on vLLM 0.24.0 and present on
    0.31.0). Retry only on a performance-data gap, and never for a version the
    caller pinned literally: ``previous`` and ``next`` name specific slots.

    ``deadline`` is a ``time.monotonic()`` instant shared by every attempt, so a
    retry does not restart a request-wide search budget. The run itself must
    also honour it; this function only avoids starting a retry after it passes.

    Returns ``(result, version_the_default_could_not_serve)``.
    """
    requested = (req.backend_version or "").strip() or None
    # ``current`` is an alias for the system default, not a pin on a literal
    # version; ``previous`` and ``next`` name specific slots and are honoured.
    open_version = requested is None or requested == _DEFAULT_VERSION_ALIAS
    if not open_version:
        try:
            return run(), None
        except Exception as error:
            if _is_perf_data_gap(error):
                raise _PerfDataGap(
                    model=req.model_path,
                    system=req.system,
                    backend=req.backend,
                    requested_version=requested,
                    attempted=[requested],
                    cause=error,
                ) from error
            raise

    declared = _declared_versions(req.system, req.backend)
    default = _system_default_version(req.system, req.backend)
    cache_key = _fallback_cache_key(req, default)
    # Ignore a cached fallback that a data update no longer declares: replaying
    # it would fail as an unlisted version instead of finding coverage again.
    cached = _fallback_cache_get(cache_key)
    first = cached if cached in declared else default
    ordered = [first] + [version for version in reversed(declared) if version != first]

    attempted: list[str | None] = []
    cause: BaseException | None = None
    recorder = active_recorder()
    for index, version in enumerate(ordered[:_VERSION_FALLBACK_ATTEMPTS]):
        # The first attempt always runs; a retry must fit in what is left of
        # the request-wide budget instead of restarting it.
        if index > 0 and deadline is not None and time.monotonic() >= deadline:
            break
        req.backend_version = version
        attempted.append(version)
        mark = recorder.checkpoint() if recorder is not None else 0
        try:
            result = run()
        except Exception as error:
            # A failed attempt is not part of the answer. Drop its artifacts so
            # the record holds the command that worked, not the one that did not.
            if recorder is not None:
                recorder.rollback(mark)
            if not _is_perf_data_gap(error):
                raise
            cause = error
            continue
        if version and default and version != default:
            if _fallback_cache_put(cache_key, version):
                logger.warning(
                    "No performance data for %s with %s %s on %s; resolved to %s",
                    req.model_path, req.backend, default, req.system, version,
                )
            return result, default
        return result, None

    raise _PerfDataGap(
        model=req.model_path,
        system=req.system,
        backend=req.backend,
        requested_version=None,
        attempted=attempted,
        cause=cause or RuntimeError("no performance data for this model"),
    )


def _worker_config_from_row(row: pd.Series, prefix: str, req: RecommendRequest) -> WorkerConfig | None:
    def g(col: str) -> Any:
        v = row.get(f"({prefix}){col}")
        return None if v is None or (isinstance(v, float) and pd.isna(v)) else v

    tp = _coerce_int(g("tp"))
    if tp is None:
        return None
    return WorkerConfig(
        tp=tp,
        pp=_coerce_int(g("pp")),
        dp=_coerce_int(g("dp")),
        cp=_coerce_int(g("cp")),
        moe_tp=_coerce_int(g("moe_tp")),
        moe_ep=_coerce_int(g("moe_ep")),
        num_workers=_coerce_int(g("workers")),
        batch_size=_coerce_int(g("bs")),
        memory_gb=_coerce_float(g("memory")),
        gemm=g("gemm"),
        kvcache=g("kvcache"),
        fmha=g("fmha"),
        moe=g("moe"),
        comm=g("comm"),
        backend_version=row.get(f"({prefix})version") or req.backend_version,
    )


def _row_to_config(row: pd.Series, req: RecommendRequest) -> RecommendConfig:
    is_disagg = "(p)tp" in row.index

    d: dict[str, Any] = {}
    for col, val in row.items():
        if val is None or (isinstance(val, float) and pd.isna(val)):
            continue
        col_str = str(col)
        if col_str.startswith(("(p)", "(d)", "(e)")):
            continue
        key = _COLUMN_MAP.get(col_str, col_str)
        if isinstance(val, float) and val == int(val) and key in _INT_FIELDS:
            val = int(val)
        d[key] = val

    d.setdefault("system", req.system)
    d.setdefault("backend", req.backend)
    d.setdefault("backend_version", req.backend_version)

    cfg = RecommendConfig.model_validate(d)

    if is_disagg:
        cfg.prefill_config = _worker_config_from_row(row, "p", req)
        cfg.decode_config = _worker_config_from_row(row, "d", req)
        if cfg.memory is None:
            # (p)/(d)/(e)memory are each per-GPU peak usage (GB) for that worker
            # type — each is checked against a single GPU's capacity, so they are
            # NOT additive. The meaningful single figure is the worst-case
            # per-GPU across all pools (prefill, decode, and encode).
            phase_mems = [
                m for m in (
                    _coerce_float(row.get("(p)memory")),
                    _coerce_float(row.get("(d)memory")),
                    _coerce_float(row.get("(e)memory")),
                )
                if m is not None
            ]
            if phase_mems:
                cfg.memory = max(phase_mems)

    return cfg


def _build_serving_config(
    backend: str,
    tp: int,
    isl: int,
    osl: int,
    concurrency: int,
    gemm: str | None,
    prefix: int = 0,
    max_seq_len: int | None = None,
    gpu_memory_utilization: float | None = None,
    backend_version: str | None = None,
    max_num_seqs: int | None = None,
    enable_chunked_prefill: bool | None = None,
    prefix_caching: bool | None = None,
) -> ServingConfig:
    quant_map = {"fp8": "fp8", "fp8_block": "fp8", "int8": "int8"}
    quantization = quant_map.get(gemm or "", "auto")
    return ServingConfig(
        backend=backend,
        tensor_parallel_size=tp,
        max_model_len=max_seq_len or isl + osl,
        max_num_seqs=max_num_seqs if max_num_seqs is not None else min(concurrency, 256),
        gpu_memory_utilization=gpu_memory_utilization or _backend_memory_fraction(backend, backend_version),
        enable_chunked_prefill=enable_chunked_prefill if enable_chunked_prefill is not None else isl >= 4096 or concurrency >= 64,
        enable_prefix_caching=prefix_caching if prefix_caching is not None else prefix > 0,
        quantization=quantization,
        memory_fraction=gpu_memory_utilization or _backend_memory_fraction(backend, backend_version),
        memory_fraction_kind=_backend_memory_fraction_kind(backend),
        runtime_memory_field=_backend_runtime_memory_field(backend),
    )


# ─── Engine limits (include=engine) ─────────────────────────────────────────

#: Where each role's evaluated engine limits live on the compiled replay spec.
_ENGINE_ROLE_ARGS = {
    "agg": "agg_engine_args",
    "prefill": "prefill_engine_args",
    "decode": "decode_engine_args",
}


def _engine_field(value: Any, source: EngineSource = "evaluated") -> EngineField:
    """An engine limit, marked unmodeled when there is no value to report."""
    if value is None:
        return EngineField(value=None, source="not-modeled")
    return EngineField(value=value, source=source)


def _engine_role_args(spec: Any, role: str) -> dict[str, Any]:
    deployment = getattr(spec, "backend_deployment", None)
    args = getattr(deployment, _ENGINE_ROLE_ARGS[role], None)
    return args if isinstance(args, dict) else {}


def _engine_timing_config(args: dict[str, Any]) -> dict[str, Any]:
    timing = args.get("timing_model")
    config = timing.get("config") if isinstance(timing, dict) else None
    return config if isinstance(config, dict) else {}


def _engine_pick(*values: Any) -> Any:
    for value in values:
        if value is not None:
            return value
    return None


def _engine_role_aisim(
    args: dict[str, Any],
    config: Any,
    role: str,
    *,
    backend: str,
) -> EngineRole:
    """Read one role's limits from the engine arguments the simulator ran.

    The compiled spec is the only place these values are stated: the request
    may leave a limit unset and the SDK then resolves its own default (block
    size from the backend, scheduler limits from the engine model). Reading the
    request instead would report a guess.
    """
    timing = _engine_timing_config(args)
    memory_field = _backend_runtime_memory_field(backend)
    chunked = config.engine.enable_chunked_prefill
    if chunked is None:
        # Neither the caller nor the simulator states it. The artifact omits
        # the flag rather than claiming a backend default the run never used.
        chunked_field = _engine_field(None)
    elif role == "decode":
        # The compiler only forwards this control to prefill and aggregated
        # workers, so a decode value rides along without being evaluated.
        chunked_field = _engine_field(chunked, "requested")
    else:
        chunked_field = _engine_field(chunked)
    quant = config.engine.gemm_quant_mode
    kvcache = config.engine.kvcache_quant_mode
    worker = getattr(config.engine.workers, "aggregated" if role == "agg" else role, None)
    replicas = worker.parallelism.replicas if worker is not None else 1
    return EngineRole(
        replicas=_engine_field(replicas),
        tensor_parallel_size=_engine_field(
            _engine_pick(timing.get("tp"), args.get("tensor_parallel_size"), args.get("aic_tp_size"), 1)
        ),
        pipeline_parallel_size=_engine_field(
            _engine_pick(timing.get("pp"), args.get("pp"), args.get("aic_pp_size"), 1)
        ),
        data_parallel_size=_engine_field(
            _engine_pick(timing.get("attention_dp"), args.get("dp_size"), args.get("aic_attention_dp_size"), 1)
        ),
        context_parallel_size=_engine_field(
            _engine_pick(timing.get("cp_size"), args.get("aic_cp_size"), 1)
        ),
        decode_context_parallel_size=_engine_field(
            _engine_pick(timing.get("dcp"), args.get("aic_dcp_size"), 1)
        ),
        moe_tensor_parallel_size=_engine_field(
            _engine_pick(timing.get("moe_tp_size"), args.get("aic_moe_tp_size"), 1)
        ),
        moe_expert_parallel_size=_engine_field(
            _engine_pick(timing.get("moe_ep_size"), args.get("aic_moe_ep_size"), 1)
        ),
        max_model_len=_engine_field(args.get("max_model_len")),
        max_num_seqs=_engine_field(args.get("max_num_seqs")),
        max_num_batched_tokens=_engine_field(args.get("max_num_batched_tokens")),
        block_size=_engine_field(args.get("block_size")),
        gpu_memory_utilization=_engine_field(args.get(memory_field)),
        enable_prefix_caching=_engine_field(args.get("enable_prefix_caching")),
        enable_chunked_prefill=chunked_field,
        # "auto" is the value both the simulator and the backend apply when no
        # dtype is requested; the artifact states it instead of omitting the
        # limit, so the rendered command and the evaluated run agree.
        kv_cache_dtype=_engine_field(kvcache, "evaluated" if kvcache else "backend-default"),
        quantization=_engine_field(quant, "evaluated" if quant else "backend-default"),
    )


def _engine_section_aisim(spec: Any, config: Any, *, model: str) -> EngineSection:
    """The engine limits an AISim run evaluated."""
    engine = config.engine
    roles = ("prefill", "decode") if engine.mode == "disaggregated" else ("agg",)
    resolved_version = _engine_pick(
        _engine_timing_config(_engine_role_args(spec, roles[0])).get("backend_version"),
        engine.backend_version,
    )
    kwargs: dict[str, Any] = {}
    for role in roles:
        kwargs[role] = _engine_role_aisim(
            _engine_role_args(spec, role), config, role, backend=_sdk_backend_id(engine.backend)
        )
    return EngineSection(
        model=model,
        backend=engine.backend,
        backend_version=resolved_version,
        mode="disagg" if engine.mode == "disaggregated" else "agg",
        **kwargs,
    )


def _engine_section_blis(prediction: Any, *, model: str) -> EngineSection:
    """The engine limits a BLIS run reported.

    BLIS states the limits its scenario holds and nothing else. Fields it does
    not report (block size, prefix-cache geometry) stay `not-modeled` rather
    than being filled from a backend default, so a target that needs them
    refuses instead of shipping a different configuration. A disaggregated
    BLIS run states no aggregate serving config at all, only the two pools.
    """
    serving = getattr(prediction, "serving_config", None) or {}
    prefill = getattr(prediction, "prefill_config", None)
    decode = getattr(prediction, "decode_config", None)

    def pool_role(worker: dict[str, Any]) -> EngineRole:
        return EngineRole(
            replicas=_engine_field(worker.get("num_workers")),
            tensor_parallel_size=_engine_field(worker.get("tp")),
            pipeline_parallel_size=_engine_field(worker.get("pp")),
            data_parallel_size=_engine_field(worker.get("dp")),
            context_parallel_size=_engine_field(worker.get("cp")),
            decode_context_parallel_size=_engine_field(None),
            moe_tensor_parallel_size=_engine_field(worker.get("moe_tp")),
            moe_expert_parallel_size=_engine_field(worker.get("moe_ep")),
            # A pool config carries no context window of its own; BLIS states
            # one only through the aggregate serving config.
            max_model_len=_engine_field(None),
            max_num_seqs=_engine_field(worker.get("batch_size")),
            max_num_batched_tokens=_engine_field(None),
            block_size=_engine_field(None),
            gpu_memory_utilization=_engine_field(None),
            enable_prefix_caching=_engine_field(None),
            enable_chunked_prefill=_engine_field(None),
            kv_cache_dtype=_engine_field(None),
            quantization=_engine_field(None),
        )

    def aggregate_role() -> EngineRole:
        return EngineRole(
            replicas=_engine_field(None),
            tensor_parallel_size=_engine_field(serving.get("tensor_parallel_size")),
            pipeline_parallel_size=_engine_field(None),
            data_parallel_size=_engine_field(None),
            context_parallel_size=_engine_field(None),
            decode_context_parallel_size=_engine_field(None),
            moe_tensor_parallel_size=_engine_field(None),
            moe_expert_parallel_size=_engine_field(None),
            max_model_len=_engine_field(
                None if serving.get("max_model_len_policy") else serving.get("max_model_len")
            ),
            max_num_seqs=_engine_field(serving.get("max_num_seqs")),
            max_num_batched_tokens=_engine_field(serving.get("max_num_batched_tokens")),
            block_size=_engine_field(None),
            gpu_memory_utilization=_engine_field(serving.get("gpu_memory_utilization")),
            enable_prefix_caching=_engine_field(serving.get("enable_prefix_caching")),
            enable_chunked_prefill=_engine_field(serving.get("enable_chunked_prefill")),
            kv_cache_dtype=_engine_field(None),
            quantization=_engine_field(serving.get("quantization")),
        )

    if prefill is not None or decode is not None:
        return EngineSection(
            model=model,
            backend=serving.get("backend") or "vllm",
            backend_version=serving.get("backend_version")
            or (decode or prefill or {}).get("backend_version"),
            mode="disagg",
            prefill=pool_role(prefill or {}),
            decode=pool_role(decode or {}),
        )
    return EngineSection(
        model=model,
        backend=serving.get("backend") or "vllm",
        backend_version=serving.get("backend_version"),
        mode="agg",
        agg=aggregate_role(),
    )


def _engine_section_from_config(raw: dict[str, Any] | None, *, model: str) -> EngineSection | None:
    """Compile one saved prediction config to read its evaluated limits.

    Recommendation results carry the config they were evaluated with, not the
    compiled spec, so the same compiler step the prediction path runs is applied
    here. A config the current SDK cannot compile yields no engine section
    rather than a reconstructed one.
    """
    if not raw:
        return None
    from aisim.compiler import prediction_to_replay_spec
    from aisim.config.cli import CorePredictionConfig

    try:
        config = CorePredictionConfig.model_validate(raw)
        spec = prediction_to_replay_spec(config)
    except Exception:
        logger.warning("engine limits unavailable: the saved prediction config did not compile")
        return None
    return _engine_section_aisim(spec, config, model=model)


def _prediction_engine(prediction: Any | None, *, model: str) -> EngineSection | None:
    """The engine limits a prediction carried, when it evaluated any.

    Only a real run sets both the compiled spec and the config it was compiled
    from. A stand-in result (an unavailable simulation, or a test double) has
    neither, and reporting invented limits would be worse than reporting none.
    """
    spec = getattr(prediction, "spec", None)
    config = getattr(prediction, "spec_config", None)
    if spec is None or config is None:
        return None
    if not isinstance(getattr(getattr(config, "engine", None), "backend", None), str):
        return None
    return _engine_section_aisim(spec, config, model=model)
def _memory_pool(pool: BlisPoolMemory) -> MemoryPool:
    """Validate one reported pool record into its API shape."""
    return MemoryPool.model_validate(asdict(pool))


def _blis_pool_breakdown(pool: MemoryPool) -> MemoryBreakdown:
    """Fold a pool's own terms into the four-bucket breakdown clients draw.

    The buckets partition the kernel's fixed occupancy exactly: a redundant
    expert copy is weight memory, CUDA graphs, non-torch allocations, and engine
    buffers are runtime overhead, and communication buffers are their own term.
    No figure is derived from a fraction or a total.
    """
    fixed = pool.fixed
    return MemoryBreakdown(
        weights_bytes=fixed.weights + fixed.eplb_redundant,
        activations_bytes=fixed.activation_peak,
        runtime_overhead_bytes=fixed.cuda_graph + fixed.non_torch + fixed.engine_buffers,
        comm_overhead_bytes=fixed.comm_buffers,
        kv_cache_bytes=pool.kv.bytes_per_rank,
    )


def _build_memory_breakdown(
    model_path: str,
    system: str,
    backend: str,
    backend_version: str | None,
    tp: int,
    pp: int,
    isl: int,
    osl: int,
    concurrency: int,
    gemm_quant: str | None = None,
    kvcache_quant: str | None = None,
    moe_tp: int | None = None,
    moe_ep: int | None = None,
    max_seq_len: int | None = None,
    memory_fraction: float | None = None,
    attention_dp: int = 1,
    replay_label: str | None = None,
    replay_group: str | None = None,
    replay_recorder: ReplayRecorder | None = None,
) -> MemoryBreakdown | None:
    kwargs = {
        "model_path": model_path,
        "system": system,
        "backend": _sdk_backend_id(backend),
        "backend_version": backend_version,
        "max_num_tokens": max_seq_len or isl + osl,
        "max_batch_size": concurrency,
        "memory_fraction_kind": _backend_memory_fraction_kind(backend),
        "memory_fraction_value": memory_fraction or _backend_memory_fraction(backend, backend_version),
        "tp_size": tp,
        "pp_size": pp,
        "attention_dp_size": attention_dp,
        "moe_tp_size": moe_tp,
        "moe_ep_size": moe_ep,
        "gemm_quant_mode": gemm_quant if gemm_quant and gemm_quant != "half" else None,
        "kvcache_quant_mode": kvcache_quant if kvcache_quant and kvcache_quant != "half" else None,
    }
    # Only the calls whose numbers the reader needs recorded ask for it; the
    # capacity path simulates many options and records nothing.
    try:
        raw = estimate_kv_cache(**kwargs)
    except Exception:
        logger.debug("memory breakdown unavailable for %s on %s", model_path, system)
        return None
    # Recorded only once the estimate succeeded: an invocation whose snippet
    # would fail is not part of the answer, and `run.sh` stops at the first
    # failure, so a best-effort miss must leave no memory step behind.
    if replay_recorder is not None and replay_label is not None:
        replay_recorder.memory(kwargs, label=replay_label, group=replay_group)

    breakdown = raw.get("memory_breakdown") or {}
    return MemoryBreakdown(
        weights_bytes=int(breakdown.get("weights_bytes", 0)),
        activations_bytes=int(breakdown.get("activations_bytes", 0)),
        runtime_overhead_bytes=int(breakdown.get("runtime_overhead_bytes", 0)),
        comm_overhead_bytes=int(breakdown.get("comm_overhead_bytes", 0)),
        kv_cache_bytes=int(raw.get("total_kv_size_bytes", 0)),
    )


def _memory_breakdown_gb(breakdown: MemoryBreakdown | None) -> float | None:
    if breakdown is None:
        return None
    total_bytes = sum((
        breakdown.weights_bytes,
        breakdown.activations_bytes,
        breakdown.runtime_overhead_bytes,
        breakdown.comm_overhead_bytes,
        breakdown.kv_cache_bytes,
    ))
    return total_bytes / (1024 ** 3)


#: Version rejections the engine runner wraps as RuntimeError("ValueError: ..."),
#: so they arrive by text rather than by exception type. An unsupported
#: model/backend/GPU combination is likewise a client-actionable rejection, not
#: a service failure, and SDK wording varies in case.
_UNSERVABLE_MESSAGE = re.compile(
    r"is not a queryable version|no queryable versions defined|no timing data for"
    r"|unsupported model/backend/gpu",
    re.IGNORECASE,
)

#: A replay that reaches a compute shape the selected performance data never
#: measured. The runner wraps these in "AISim replay failed: engine error:
#: ...", so they are matched by text (and by exception type) rather than class.
#: This is a coverage gap for this model/version, not a service failure: a 500
#: told users the API was down when another backend_version would have worked.
_PERF_DATA_GAP_MESSAGE = re.compile(
    r"EmpiricalNotImplementedError"
    r"|empirical estimation not implemented"
    r"|No empirical utilisation data"
    r"|no own-shape, cross-shape, or sibling transfer reference"
    r"|perf database error: (?:data missing|data empty|data unavailable|no rows in"
    r"|has no compatible data|has data for|no data to anchor)",
    re.IGNORECASE,
)

_PERF_DATA_GAP_TYPES = frozenset({"EmpiricalNotImplementedError", "PerfDataNotAvailableError"})

#: The SDK's expected resource refusals: the model does not fit in GPU memory
#: for any parallel config, or the requested batch exceeds KV-cache capacity
#: for all of them. They are ``NoResultsError`` subclasses, so an in-process
#: call carries the type. The supervised worker re-raises one as a generic
#: ``RuntimeError`` whose message starts with the class name, and the sweep can
#: embed only its own sentence, so the text is matched as well.
_RESOURCE_REFUSAL_MESSAGE = re.compile(
    r"\bInsufficientMemoryError\b"
    r"|\bKVCacheCapacityError\b"
    r"|does not fit in GPU memory for any"
    r"|model does not fit in GPU memory"
    r"|exceeds KV[- ]cache capacity",
    re.IGNORECASE,
)

#: The KV-cache half of a resource refusal names the resource it ran out of.
_KV_CACHE_REFUSAL_MESSAGE = re.compile(
    r"\bKVCacheCapacityError\b|KV[- ]cache capacity",
    re.IGNORECASE,
)

#: The op query the estimator could not price, e.g. ``[32.0, 2048.0, 1.0]``.
_SHAPE_QUERY = re.compile(r"at query=\[([^\]]*)\]")


class _ClientError(HTTPException):
    """An HTTP error that also carries a stable, machine-readable code.

    FastAPI's default handler returns only ``detail``, so a client that needs
    to act on the cause (add GPUs, reduce the batch) would have to match the
    English diagnostic. ``code`` names the condition and ``gpu_retriable``
    says whether more GPUs can resolve it.
    """

    def __init__(
        self,
        *,
        status_code: int,
        detail: str,
        code: str,
        gpu_retriable: bool | None = None,
    ) -> None:
        super().__init__(status_code=status_code, detail=detail)
        self.code = code
        self.gpu_retriable = gpu_retriable


def _exception_chain_text(error: BaseException) -> str:
    """Every message in an exception's cause chain, innermost text included."""
    parts: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen and len(parts) < 6:
        seen.add(id(current))
        parts.append(str(current))
        current = current.__cause__ or current.__context__
    return " | ".join(parts)


def _is_perf_data_gap(error: BaseException) -> bool:
    """Whether an error means "this data set has no measurement", not "we broke"."""
    if error.__class__.__name__ in _PERF_DATA_GAP_TYPES:
        return True
    return bool(_PERF_DATA_GAP_MESSAGE.search(_exception_chain_text(error)))


def _perf_gap_shape(error: BaseException) -> str:
    """Name the missing coverage in the estimator's own terms, without the noise."""
    text = _exception_chain_text(error)
    match = _SHAPE_QUERY.search(text)
    if match is not None:
        shape = ", ".join(
            part.strip().removesuffix(".0") or part.strip()
            for part in match.group(1).split(",")
        )
        return f"no measurement for compute shape [{shape}]"
    if "no own-shape, cross-shape, or sibling transfer reference" in text:
        return "no measurement, and no transferable reference shape"
    return "no measurement for a compute shape this model needs"


class _PerfDataGap(Exception):
    """No empirical performance data for this model on the selected backend."""

    def __init__(
        self,
        *,
        model: str,
        system: str,
        backend: str,
        requested_version: str | None,
        attempted: list[str | None],
        cause: BaseException,
    ) -> None:
        self.model = model
        self.system = system
        self.backend = backend
        self.requested_version = requested_version
        self.attempted = attempted
        self.cause = cause
        super().__init__(self.detail())

    def detail(self) -> str:
        shape = _perf_gap_shape(self.cause)
        declared = _declared_versions(self.system, self.backend)
        listed = ", ".join(declared) if declared else "none"
        if self.requested_version:
            return (
                f"No empirical performance data for model={self.model} with "
                f"{self.backend} {self.requested_version} on {self.system}: {shape}. "
                f"Versions the SDK ships for {self.system}: {listed}. Retry with one of "
                "those, or omit backend_version to let the service choose."
            )
        tried = ", ".join(version or "the system default" for version in self.attempted)
        return (
            f"No empirical performance data for model={self.model} with {self.backend} on "
            f"{self.system}: {shape}. Tried {tried or 'the system default'}. The estimator "
            "has no coverage for this model on this system; try another backend or GPU system."
        )


def _unwrapped_detail(msg: str) -> str:
    return re.sub(r"^[A-Za-z_][A-Za-z0-9_]*Error: ", "", msg, count=1)


def _resource_refusal(e: Exception) -> _ClientError:
    """Classify an expected resource refusal, keeping the SDK's diagnostic.

    Both conditions mean the same thing to a caller — this workload does not
    fit the selected hardware — and both are GPU-retriable: more GPUs means
    more aggregate memory and KV-cache capacity. The code still distinguishes
    which pool ran out, so a client can name it without parsing the message.
    """
    text = _exception_chain_text(e)
    kv_cache = e.__class__.__name__ == "KVCacheCapacityError" or (
        _KV_CACHE_REFUSAL_MESSAGE.search(text) is not None
    )
    return _ClientError(
        status_code=422,
        detail=_unwrapped_detail(str(e)),
        code="KV_CACHE_CAPACITY" if kv_cache else "INSUFFICIENT_MEMORY",
        gpu_retriable=True,
    )


#: The SDK's offline refusal, which a ValueError wrapper or the supervised
#: process boundary can carry as text without the exception's name.
_MODEL_CONFIG_UNAVAILABLE_MESSAGE = re.compile(
    r"ModelFileMissingError|offline \(AISIM_DATA_OFFLINE=1\):.*?(?:has no pinned commit|is not cached)"
)


def _is_model_config_unavailable(e: BaseException) -> bool:
    """Whether the SDK refused for want of a model config in its offline cache.

    The refusal crosses the supervised-process boundary as text, so match the
    exception's name through its chain as well as its type.
    """
    return (
        any(cls.__name__ == "ModelFileMissingError" for cls in type(e).__mro__)
        or _MODEL_CONFIG_UNAVAILABLE_MESSAGE.search(_exception_chain_text(e)) is not None
    )


def _common_error_handler(e: Exception, op: str, model_path: str, backend: str, system: str) -> None:
    # A handler that already chose a status and detail (for example the
    # capacity enumeration's no-fit 422) must keep it; re-wrapping it as a 500
    # would report a client-actionable answer as a server failure.
    if isinstance(e, HTTPException):
        raise e
    msg = str(e)
    # A pinned version that the performance data cannot serve, or a blank
    # version that no declared version can serve. Both are client-actionable.
    if isinstance(e, _PerfDataGap):
        raise HTTPException(status_code=422, detail=e.detail())
    # The deployment reads model configs from an offline cache, so a model it
    # did not cache is the caller's to resolve: send the config with the request
    # or choose a model the catalog lists. The SDK's own hint (a fetch command)
    # is for an operator, so name the caller's options instead.
    if _is_model_config_unavailable(e):
        raise HTTPException(
            status_code=422,
            detail=(
                f"The Hugging Face config for model={model_path} is not available in this "
                "deployment's offline model cache. Send it as model_config, or choose a model "
                f"the catalog lists. SDK detail: {_unwrapped_detail(msg)}"
            ),
        )
    # The model does not fit in GPU memory for any parallel config, or the
    # requested batch exceeds KV-cache capacity for all of them. Both are
    # expected `NoResultsError` outcomes that more GPUs or a smaller batch can
    # resolve, so they are a client answer, never a service failure.
    if isinstance(e, (InsufficientMemoryError, KVCacheCapacityError)) or (
        _RESOURCE_REFUSAL_MESSAGE.search(_exception_chain_text(e))
    ):
        raise _resource_refusal(e)
    # aisim's recommendation stack uses NoViableParallelConfig when a
    # bounded GPU window is too small to hold the model. That is an expected
    # no-result response (the caller may try a larger window), not a server
    # failure. Avoid a hard import of this optimizer-internal exception so the
    # wrapper remains compatible across SDK releases.
    if isinstance(e, NoFeasibleConfigError) or e.__class__.__name__ == "NoViableParallelConfig":
        raise HTTPException(status_code=422, detail=msg)
    # Some SDK versions wrap NoViableParallelConfig while crossing the
    # supervised-process boundary. It still means this GPU window is
    # infeasible and must not terminate an incremental search.
    if "NoViableParallelConfig" in msg or "no deployment_mode has a viable parallel config" in msg:
        raise HTTPException(status_code=422, detail=msg)
    # The engine runner reports the same two rejections as RuntimeError
    # ("ValueError: ..."), so they are matched by text as well as by type.
    if _UNSERVABLE_MESSAGE.search(msg):
        raise HTTPException(status_code=422, detail=_unwrapped_detail(msg))
    # Defence for call sites that do not run the version-fallback wrapper
    # (/memory, legacy callers). Predict and recommend raise _PerfDataGap,
    # which carries the versions already tried.
    if _is_perf_data_gap(e):
        declared = _declared_versions(system, backend)
        listed = (
            f" Versions the SDK ships for {system}: {', '.join(declared)}."
            if declared
            else ""
        )
        raise HTTPException(
            status_code=422,
            detail=(
                f"No empirical performance data for model={model_path} with {backend} "
                f"on {system}: {_perf_gap_shape(e)}.{listed} Try another backend_version, "
                "backend or GPU system."
            ),
        )
    if isinstance(e, KeyError):
        # A bare KeyError here almost always means a supplied model_config is
        # incomplete (e.g. missing 'architectures'); str(KeyError('x')) is "'x'".
        detail = (
            f"Invalid or incomplete model_config for model={model_path}: missing key {msg}. "
            "Send a complete model_config, or omit it (or send null) to use the deployment's "
            "offline model cache; a model the cache does not hold needs a valid inline config."
        )
        raise HTTPException(status_code=422, detail=detail)
    if isinstance(e, (ValueError, AttributeError)):
        if "system_spec" in msg or "NoneType" in msg or "unsupported model" in msg.lower():
            detail = f"No performance data available for model={model_path}, backend={backend}, system={system}."
            raise HTTPException(status_code=422, detail=detail)
        raise HTTPException(status_code=422, detail=msg)
    logger.exception("%s failed", op)
    raise HTTPException(status_code=500, detail=msg)


def _architecture_from_sm(sm_version: int) -> str:
    sm_arch = _SM_ARCHITECTURE.get(sm_version, f"sm_{sm_version}")
    if sm_arch == f"sm_{sm_version}":
        return "Other"
    return sm_arch


# Cache of system_id -> vendor device name, populated at startup from the
# aisim SDK (via configiq.systems). aicostings loads the same map from
# the same source so the two services never drift on GPU naming.
# Only systems with genuine perf-data display names appear here; systems without
# perf data are absent and get hidden from /systems (see get_systems). Startup
# fails outright if this ends up empty, so the map is never empty at request time.
_DEVICE_DISPLAY_NAMES: dict[str, str] = {}


def _parse_include(include: str | None) -> set[str]:
    if not include:
        return set()
    return {s.strip().lower() for s in include.split(",")}


@dataclass(frozen=True)
class _ModelCapture:
    """The one model config a request evaluates with, resolved once.

    ``path`` is the exact model path the simulator is handed: the caller's model
    id, or one config directory holding the caller's ``model_config_data``.
    ``info`` is classified from that path before the run starts, and evaluation
    receives the same path, so the answer's facts cannot drift from a later
    input change or a second lookup.
    """

    model: str
    path: str
    info: ModelInfo
    directory: Any = None

    def close(self) -> None:
        if self.directory is not None:
            self.directory.cleanup()


def _unavailable_model_info(model: str, reason: str) -> ModelInfo:
    """An explicit unknown answer; never a dense default."""
    return ModelInfo(model=model, available=False, reason=reason)


def _model_info_from_path(model: str, path: str, source: str) -> ModelInfo:
    """Classify one already-chosen config source into ``ModelInfo``.

    The config is resolved here once and handed to ``resolve_model_facts``
    as-is, so the SDK's MoE verdict is applied to this config rather than to a
    fresh lookup of the model id.
    """
    try:
        config = get_model_config_from_model_path(path)
    except Exception as exc:
        return _unavailable_model_info(model, str(exc))
    try:
        facts = resolve_model_facts(model, model_info=config)
    except DeployModelFactsError as exc:
        return _unavailable_model_info(model, str(exc))
    except Exception as exc:  # pragma: no cover - reported as an explicit answer
        logger.exception("model-info resolution failed for %s", model)
        return _unavailable_model_info(
            model, f"the model facts resolver failed: {exc}"
        )
    return ModelInfo(
        model=model,
        available=True,
        is_moe=bool(facts.is_moe),
        architecture=facts.architecture,
        source=source,
    )


def _capture_model(req: Any, includes: set[str], simulator: str) -> _ModelCapture | None:
    """Capture ``include=model_info`` facts before evaluation, once.

    The facts are bound only when the evaluated config is an immutable input
    this request controls:

    * a caller-supplied ``model_config_data``, written to the one directory the
      simulator and the facts both read;
    * a model id whose config ships inside the simulator package, so every
      process in the image reads the same packaged file.

    A local checkpoint directory is not treated as immutable: its files can be
    edited between the metadata read and the evaluation, and a forked worker
    can read a different snapshot. A model id whose config is fetched from the
    model hub during evaluation is not bound for the same reason. Both answer
    "unavailable" with a reason asking for ``model_config_data``, rather than
    claiming facts this request cannot pin to the run. A simulator that prices
    its own embedded catalog graph, ignoring the request's model config, is
    likewise unbound.
    """
    if "model_info" not in includes:
        return None
    if simulator == "blis":
        return _ModelCapture(
            model=req.model_path,
            path=req.model_path,
            info=_unavailable_model_info(
                req.model_path,
                "The selected simulator prices its own catalog model; the "
                "request's model config was not its input, so architecture "
                "facts cannot be bound to this run.",
            ),
        )
    if req.model_config_data:
        # Built exactly as ``_tempdir_context`` builds the evaluation directory,
        # and handed to the evaluation as its model path, so both read the same
        # files rather than resolving the model id a second time.
        directory = tempfile.TemporaryDirectory()
        path = directory.name
        (Path(path) / "config.json").write_text(json.dumps(req.model_config_data))
        return _ModelCapture(
            model=req.model_path,
            path=path,
            info=_model_info_from_path(req.model_path, path, "supplied-config"),
            directory=directory,
        )
    if req.model_path in _bundled_model_ids():
        # The packaged config is part of this image, so it is the same file in
        # every process and cannot change under the evaluation.
        return _ModelCapture(
            model=req.model_path,
            path=req.model_path,
            info=_model_info_from_path(req.model_path, req.model_path, "resolved"),
        )
    # Whether the path names a directory or an identifier to fetch is decided
    # by the simulator at evaluation time. Deciding it here would mean probing
    # a path the caller chose, which turns this answer into a filesystem oracle;
    # either way the config is not a file this service ships or was handed, so
    # it cannot be pinned to these facts.
    return _ModelCapture(
        model=req.model_path,
        path=req.model_path,
        info=_unavailable_model_info(
            req.model_path,
            "This model path is a local directory whose files can change, or an "
            "identifier whose config is fetched at evaluation time, so the config "
            "cannot be pinned to these facts. Supply model_config_data to bind "
            "them to a config this service hands the simulator.",
        ),
    )


def _bundled_model_ids() -> set[str]:
    """Model ids whose config file ships inside the simulator package.

    Those ids resolve to the same packaged ``config.json`` in every process, so
    facts resolved before evaluation describe the config the run evaluated. Any
    other id is fetched from the model hub at evaluation time, which cannot be
    pinned. This is the SDK's own set: ``get_model_config_from_model_path`` uses
    it to choose the packaged file, so the gate cannot drift from the loader.
    """
    from aisim_core.sdk.utils import DefaultHFModels

    return DefaultHFModels


def _model_info(capture: _ModelCapture | None) -> ModelInfo | None:
    """The facts captured for this request, or None when not requested."""
    return capture.info if capture is not None else None


def _evaluation_kwargs(effective_path: str | None) -> dict[str, str]:
    """``effective_path`` for an evaluation call, only when a config was captured.

    Omitted rather than null so a request that did not ask for model facts keeps
    the historical call shape that replacements and recorders already expect.
    """
    return {} if effective_path is None else {"effective_path": effective_path}


def _replay_versions() -> dict[str, str | None]:
    """Pin the releases and data revisions that shaped a recorded run.

    A command is only reproducible against the same simulator build and the
    same performance data, so the record names every pin it was run with.
    Values this deployment cannot report stay null instead of being guessed.
    """
    return {
        "aisim": _installed_aisimulate_version(),
        "aisimulate_commit": _installed_aisimulate_commit(),
        # The BLIS binary embeds its catalog and coefficient registry, so its
        # build is the only pin a record needs for either.
        "blis": blis_release(),
        "blis_commit": blis_commit(),
    }


def _new_recorder(
    req: Any,
    *,
    endpoint: str,
    simulator: str | None = None,
) -> ReplayRecorder:
    """A recorder for one request.

    ``execution`` comes from the simulator registry rather than from a check on
    the simulator's name here: the registry is the one place that knows how a
    simulator runs.
    """
    entry = _simulator_entry(simulator or req.simulator)
    return ReplayRecorder(
        endpoint=endpoint,
        simulator=entry["id"],
        execution=entry["execution"],
        versions=_replay_versions(),
        model_path=req.model_path,
        model_config=req.model_config_data,
    )


def _replay_record(recorder: ReplayRecorder | None) -> ReplayRecordResponse | None:
    """The artifacts of this request, or None when none were kept.

    Best-effort by design: a simulation that succeeded must not fail because its
    description could not be built. An unbuildable or oversized record leaves
    ``debug`` null, which reads the same as a request that has no single command
    of its own.
    """
    if recorder is None:
        return None
    try:
        record = recorder.build()
    except Exception:
        logger.exception("Could not build a replay record")
        return None
    if record is None:
        return None
    return ReplayRecordResponse(
        endpoint=record.endpoint,
        simulator=record.simulator,
        execution=record.execution,
        created_at=record.created_at,
        versions=dict(record.versions),
        selection=record.selection,
        notes=list(record.notes),
        invocations=[
            ReplayInvocationResponse(
                id=invocation.id,
                label=invocation.label,
                command=invocation.command,
                execution=invocation.execution,
                group=invocation.group,
                candidate_id=invocation.candidate_id,
                notes=list(invocation.notes),
                files=[
                    ReplayFileResponse(path=item.path, contents=item.contents)
                    for item in invocation.files
                ],
            )
            for invocation in record.invocations
        ],
        script=record.script,
    )


def _record_selection(
    recorder: ReplayRecorder | None,
    config: RecommendConfig | None,
    *,
    mode: str,
    detail: str | None = None,
) -> None:
    """Say what the run chose, in the one line a record header can carry."""
    if recorder is None:
        return
    gpus = getattr(config, "total_gpus_needed", None) if config is not None else None
    parts = [f"{gpus} GPUs" if gpus else "GPU count not reported", mode]
    if detail:
        parts.append(detail)
    recorder.select(", ".join(parts))


# ─── App ─────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="AISimulators API",
    description="GPU recommendation, performance estimation, and memory estimation for LLM inference.",
    version="1.0.0",
)


@app.exception_handler(_ClientError)
async def _client_error_response(_request: Request, exc: _ClientError) -> JSONResponse:
    """Keep ``detail`` and add the refusal's code beside it.

    ``detail`` stays the SDK's diagnostic so every existing reader keeps
    working; ``code`` and ``gpu_retriable`` are additive.
    """
    body: dict[str, Any] = {"detail": exc.detail, "code": exc.code}
    if exc.gpu_retriable is not None:
        body["gpu_retriable"] = exc.gpu_retriable
    return JSONResponse(status_code=exc.status_code, content=body, headers=exc.headers)

# Initialize OpenTelemetry (tracing + metrics + HTTP middleware) if the optional
# extra is present.
if _OBS:
    observability.enable(app, service_name="aisimulators", service_version="1.0.0",
                         meter_name="aisimulators.api")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


#: ConfigIQ's control for each engine kind's memory fraction, in the engine's own
#: field name. An engine kind with no shared control reports none.
_BLIS_RUNTIME_FIELDS: dict[str, str] = {
    "vllm": "gpu_memory_utilization",
    "sglang": "mem_fraction_static",
}
def _blis_engines() -> tuple[BlisEngine, ...]:
    """The engines the pinned BLIS build models, or none when it cannot say.

    ``cached_engines`` keeps a successful report for the life of the process, so
    /backends does not spawn a probe per request, and retries a failed one, so a
    transient failure does not leave the catalog reporting no engine until the
    service restarts.
    """
    try:
        return cached_engines(resolve_runtime().binary)
    except BlisCatalogError:
        return ()


def _blis_backends() -> dict[str, Any]:
    """BLIS backend/version support, in the same shape as the AISim branch.

    Every engine kind the build reports becomes one backend entry. Its versions
    and the serving roles it models are read from the build itself, so a client
    can gate a topology on what this build can actually run.

    BLIS versions are properties of the build, not of a GPU system, and BLIS
    takes no version-scoped memory fraction from the SDK. ``systems`` and
    ``system_defaults`` are therefore empty rather than filled with invented
    per-system rows.

    The version a client shows is the upstream tree whose serving behaviour the
    build's kernel prices, read from the build itself. Its identifier can carry a
    commit suffix because the build may price a tree ahead of the last tagged
    release, so it is one build rather than a menu of releases: the entry lists
    that single value and reports it as the default too. A build that predates
    that report lists no versions, and the client must show the version as
    unreported rather than fall back to the build's engine snapshot.
    """
    backends: list[dict[str, Any]] = []
    for engine in _blis_engines():
        version = engine.modeled_version
        disaggregated = "prefill" in engine.roles and "decode" in engine.roles
        backends.append({
            "id": engine.kind,
            "aisimulate_id": engine.kind,
            "versions": [version] if version else [],
            "default_version": version,
            # The build applies the engine's own memory default when the request
            # omits one, so there is no fraction to seed a control with.
            "memory_fraction": None,
            "memory_fraction_kind": "of_total",
            "runtime_field": _BLIS_RUNTIME_FIELDS.get(engine.kind),
            "systems": {},
            "system_defaults": {},
            # A P/D run transfers KV between pools, and BLIS prices that
            # transfer through a named fabric, so the request must choose one.
            "disaggregation_requires_fabric": _simulator_entry("blis")[
                "disaggregation_requires_fabric"
            ],
            # BLIS capacity sizing is aggregate-only for now: it reads the
            # aggregate engine's KV pool and does not model a disaggregated
            # decode-pool capacity, so no comparison options are offered.
            "capacity_options": {"disaggregated": False},
            # What this release of this engine can express, as the build reports
            # its roles. `max_model_len: auto` is a vLLM scenario policy this
            # build does not expose, so it is not claimed here.
            "version_support": (
                {version: {"disaggregated": disaggregated, "max_model_len_auto": False}}
                if version
                else {}
            ),
        })
    return {
        "simulator": "blis",
        "simulator_version": blis_release(),
        # How a client asks for a recommendation: BLIS returns one bounded
        # search result rather than a stream of windowed candidates.
        "recommend_search": _simulator_entry("blis")["recommend_search"],
        # Whether a Pareto answer carries the decision stage's prediction
        # beside the measured frontier.
        "decision_front": _simulator_entry("blis")["decision_front"],
        # The sizing goals this simulator can answer. A client gates its goal
        # selector on this list instead of on the simulator's name.
        "objectives": ["min_gpus", "throughput_demand", "pareto", "concurrency_capacity"],
        "backends": backends,
    }


@app.get("/backends")
def get_backends(
    simulator: str = Query(
        default=_DEFAULT_SIMULATOR,
        description="Simulator whose backend and version support is reported. Discover supported values from GET /simulators.",
    ),
):
    """Return backend/version support and effective memory defaults."""
    simulator = _validate_simulator(simulator)
    if simulator == "blis":
        return _blis_backends()
    supported = get_supported_databases()
    backend_data: dict[str, dict[str, Any]] = {}
    for system, systems_backends in supported.items():
        for sdk_id, versions in systems_backends.items():
            public_id = _BACKEND_PUBLIC_IDS.get(sdk_id, sdk_id)
            entry = backend_data.setdefault(public_id, {
                "id": public_id,
                "aisimulate_id": sdk_id,
                "versions": set(),
                "systems": {},
            })
            entry["versions"].update(versions)
            entry["systems"][system] = sorted(versions)

    result = []
    for public_id, entry in sorted(backend_data.items()):
        backend = get_backend(entry["aisimulate_id"])
        versions = sorted(entry["versions"], key=_version_sort_key)
        system_defaults: dict[str, str | None] = {}
        gate_enabled = bool(entry["systems"])
        any_gate_enabled = False
        for system, system_versions in sorted(entry["systems"].items()):
            slots = get_version_slots(system, entry["aisimulate_id"])
            has_slots = bool(slots)
            gate_enabled = gate_enabled and has_slots
            any_gate_enabled = any_gate_enabled or has_slots
            system_defaults[system] = _current_or_newest(slots, system_versions)
        # Fleet-wide defaults describe the version most systems run, so a single
        # backend-level figure does not silently advertise a version that only
        # one override system declares.
        counts = Counter(version for version in system_defaults.values() if version)
        fleet_version = max(
            counts.items(), key=lambda item: (item[1], _version_sort_key(item[0]))
        )[0] if counts else None
        result.append({
            "id": public_id,
            "aisimulate_id": entry["aisimulate_id"],
            "versions": versions,
            # The alias resolves per system, so it is safe only when every
            # system has slots. Mixed backends use the fleet fallback; with no
            # gate anywhere, retain the newest declared version.
            "default_version": "current" if gate_enabled else (
                fleet_version if any_gate_enabled else (versions[-1] if versions else None)
            ),
            "memory_fraction": backend.get_default_free_gpu_memory_fraction(fleet_version),
            "memory_fraction_kind": "of_free" if backend.memory_fraction_of_free() else "of_total",
            "runtime_field": {
                "vllm": "gpu_memory_utilization",
                "sglang": "mem_fraction_static",
                "trtllm": "free_gpu_memory_fraction",
            }.get(entry["aisimulate_id"]),
            "systems": entry["systems"],
            "system_defaults": {
                system: {
                    "version": version,
                    "memory_fraction": backend.get_default_free_gpu_memory_fraction(version),
                }
                for system, version in system_defaults.items()
            },
            # AISim's P/D search takes no fabric; no extra input is needed.
            "disaggregation_requires_fabric": _simulator_entry("aisim")[
                "disaggregation_requires_fabric"
            ],
            # Capacity runs can compare aggregated and disaggregated options.
            "capacity_options": {"disaggregated": True},
        })
    return {
        "simulator": "aisim",
        "simulator_version": _simulator_entry("aisim")["version"],
        # AISim answers a recommendation with a stream of progressively
        # larger GPU windows, which the client renders as it arrives.
        "recommend_search": _simulator_entry("aisim")["recommend_search"],
        # Whether a Pareto answer carries a decision-stage prediction beside
        # the measured frontier.
        "decision_front": _simulator_entry("aisim")["decision_front"],
        # The sizing goals this simulator can answer. A client gates its goal
        # selector on this list instead of on the simulator's name.
        "objectives": ["min_gpus", "throughput_demand", "pareto", "concurrency_capacity"],
        "backends": result,
    }


@app.on_event("startup")
def startup_event():
    """Load GPU display names from the aisim SDK at startup.

    Systems without a loaded display name (no perf benchmark data) are excluded
    from /systems responses (see get_systems). If no display names load at all,
    startup fails — the API refuses to serve without valid perf data. Logs
    coverage gaps for ops visibility.
    """
    global _DEVICE_DISPLAY_NAMES
    _DEVICE_DISPLAY_NAMES = load_device_names_from_perf_data()
    if not _DEVICE_DISPLAY_NAMES:
        raise RuntimeError(
            "No GPU display names loaded from perf data; refusing to start "
            "without valid performance data."
        )

    # Log which supported systems lack perf data (they are hidden from /systems).
    missing = supported_systems() - set(_DEVICE_DISPLAY_NAMES.keys())
    if missing:
        logger.warning(f"No display names for {len(missing)} GPU systems: {missing}")


@app.post("/recommend")
def post_recommend(
    req: RecommendRequest,
    include: str | None = Query(
        default=None,
        examples=["config,memory"],
        description=(
            "Comma-separated extras: config, memory, engine, model_info, debug. "
            "`engine` returns the exact engine limits this answer evaluated; "
            "`model_info` returns the model's architecture facts, or an explicit "
            "unavailable reason; `debug` returns the commands and input files "
            "that reproduce this answer, inline in the response."
        ),
    ),
):
    """Find optimal GPU configuration for a workload."""
    # Validate against the deployment's simulator registry so an unknown value
    # is an explicit 422, never a silent fall-through to another simulator.
    req.simulator = _validate_simulator(req.simulator)
    _validate_prefix(req)
    includes = _parse_include(include)
    recorder = _new_recorder(req, endpoint="/recommend") if "debug" in includes else None
    # One model capture per request: the facts are classified once, from the
    # same config the evaluation below is handed.
    capture = _capture_model(req, includes, req.simulator)
    effective_path = capture.path if capture is not None else None
    try:
        if req.simulator == "blis":
            pareto_slots = _pareto_slots() if req.objective == "pareto" else None
            if pareto_slots is not None and not pareto_slots.acquire(blocking=False):
                raise HTTPException(
                    status_code=429,
                    detail="A Pareto sweep is already running on this worker; retry shortly.",
                    headers={"Retry-After": "5"},
                )
            try:
                try:
                    # Capacity is an enumeration, not one invocation: its probes are
                    # not a replay anyone would run, so the record stays empty here
                    # as it does for the AISim capacity branch.
                    captured = None if req.objective == "concurrency_capacity" else recorder
                    with capture_into(captured):
                        outcome = _blis_recommend(
                            req,
                            include_memory="memory" in includes,
                            include_engine="engine" in includes,
                        )
                except (BlisUnsupportedRequest, BlisCatalogError, BlisExecutionError) as e:
                    _handle_blis_error(e)
                except Exception as e:
                    _common_error_handler(e, "recommend", req.model_path, req.backend, req.system)
                summary = outcome.search_summary or {}
                # BLIS enumerates its candidate grid instead of sampling it.
                # Reporting that as a sweep keeps `sweep` present for both
                # simulators without inventing a sampler identity.
                sweep = SweepMeta(
                    # Only the Pareto sweep plans which points to run. The sizing
                    # goals' searches still enumerate their candidates in order.
                    algorithm="screened_enumeration" if req.objective == "pareto" else "enumerate",
                    max_trials=summary.get("candidate_configurations"),
                    evaluated=summary.get("evaluated_configurations"),
                    budget_exhausted=bool(summary.get("budget_exhausted")),
                    strict_sla=req.sla_mode == "enforce",
                    window_min_gpus=1,
                    window_max_gpus=summary.get("effective_max_gpus"),
                    # BLIS reports the sizes its candidate grid reached in its own
                    # search summary; mirror them into the shared sweep facts so a
                    # client reads one field for both simulators.
                    evaluated_gpus=_reported_evaluated_gpus(summary.get("evaluated_gpus")),
                    configured_max_gpus=summary.get("configured_max_gpus"),
                    effective_max_gpus=summary.get("effective_max_gpus"),
                    # BLIS reports the modes its candidate grid covered in its own
                    # search summary; mirror it into the shared sweep facts so a
                    # client reads one field for both simulators.
                    modes_searched=_reported_search_modes(summary.get("modes_searched")),
                    skipped_exact=_count_or_none(
                        summary.get("skipped_idle_workers"), summary.get("skipped_sla_ladder")
                    ),
                    skipped_screened=_count_or_none(summary.get("skipped_screened")),
                    skipped_unrun=_count_or_none(summary.get("skipped_unrun")),
                    anchor_concurrency=summary.get("anchor_concurrency"),
                    parallelism=summary.get("parallelism"),
                )
                if req.objective == "pareto":
                    candidates = [
                        CandidateResponse.model_validate(candidate)
                        for candidate in (getattr(outcome, "candidates", None) or [])
                    ]
                    if not candidates:
                        raise HTTPException(
                            status_code=422,
                            detail="No configuration meets the specified requirements.",
                        )
                    configs = [
                        RecommendConfig.model_validate(config)
                        for config in (outcome.configs or [])
                    ]
                    views = getattr(outcome, "views", None) or {
                        "pareto_front": [],
                        "top_n": [],
                    }
                    _record_selection(
                        recorder,
                        configs[0] if configs else None,
                        mode=configs[0].mode if configs else "agg",
                        detail=(
                            f"{len(candidates)} candidates, "
                            f"{len(views.get('pareto_front') or [])} on the frontier"
                        ),
                    )
                    front = getattr(outcome, "front", None)
                    return RecommendResponse(
                        configs=configs,
                        chosen_mode=configs[0].mode if configs else "agg",
                        simulator="blis",
                        search_summary=outcome.search_summary,
                        candidates=candidates,
                        views=CandidateViews.model_validate(views),
                        front=(
                            DecisionFrontReport.model_validate(front)
                            if isinstance(front, dict)
                            else None
                        ),
                        sweep=sweep,
                        debug=_replay_record(recorder),
                        model_info=_model_info(capture),
                    )
                if not outcome.configs:
                    raise HTTPException(
                        status_code=422,
                        detail="No configuration meets the specified requirements.",
                    )
                if req.objective == "concurrency_capacity":
                    capacity = getattr(outcome, "capacity", None)
                    if capacity is None:
                        raise HTTPException(
                            status_code=422,
                            detail="BLIS did not report a capacity outcome.",
                        )
                    capacity_config = RecommendConfig.model_validate(outcome.configs[0])
                    _record_selection(
                        recorder,
                        capacity_config,
                        mode=capacity_config.mode,
                        detail=f"capacity for {req.target_concurrency} concurrent users",
                    )
                    return RecommendResponse(
                        configs=[
                            RecommendConfig.model_validate(config)
                            for config in outcome.configs
                        ],
                        chosen_mode="agg",
                        simulator="blis",
                        search_summary=outcome.search_summary,
                        capacity=CapacityOutcome.model_validate(vars(capacity)),
                        sweep=sweep,
                        debug=_replay_record(recorder),
                        model_info=_model_info(capture),
                    )
                # A non-demand BLIS outcome (or a test double) may not carry a
                # demand block at all.
                blis_demand = getattr(outcome, "demand", None)
                demand = (
                    DemandOutcome(
                        target_rps=blis_demand.target_rps,
                        achieved_rps=blis_demand.achieved_rps,
                        met=blis_demand.met,
                        observed_concurrency=blis_demand.observed_concurrency,
                        concurrency_basis=blis_demand.concurrency_basis,
                        window_seconds=blis_demand.window_seconds,
                        replay_window_seconds=blis_demand.replay_window_seconds,
                        replay_completion_rps=blis_demand.replay_completion_rps,
                        decode_tokens_per_second_per_request=blis_demand.decode_tokens_per_second_per_request,
                        completed_requests=blis_demand.completed_requests,
                        evaluated_configurations=blis_demand.evaluated_configurations,
                        best_observed_rps=blis_demand.best_observed_rps,
                        simulator="blis",
                    )
                    if blis_demand is not None
                    else None
                )
                blis_configs = [
                    RecommendConfig.model_validate(config)
                    for config in outcome.configs
                ]
                _record_selection(
                    recorder,
                    blis_configs[0] if blis_configs else None,
                    mode=str(outcome.configs[0].get("mode", "agg")),
                    detail=(
                        f"{demand.achieved_rps} rps of {demand.target_rps} demanded"
                        if demand is not None
                        else None
                    ),
                )
                return RecommendResponse(
                    configs=blis_configs,
                    chosen_mode=str(outcome.configs[0].get("mode", "agg")),
                    simulator="blis",
                    search_summary=outcome.search_summary,
                    demand=demand,
                    sweep=sweep,
                    debug=_replay_record(recorder),
                    model_info=_model_info(capture),
                )
            finally:
                if pareto_slots is not None:
                    pareto_slots.release()

        # A client abort cannot stop a synchronous sweep, so bound how many Pareto
        # sweeps can occupy threadpool slots at once. Reject rather than queue: a
        # queued request still holds its own worker thread.
        pareto_slots = _pareto_slots() if req.objective == "pareto" else None
        if pareto_slots is not None and not pareto_slots.acquire(blocking=False):
            raise HTTPException(
                status_code=429,
                detail="A Pareto sweep is already running on this worker; retry shortly.",
                headers={"Retry-After": "5"},
            )
        demand: DemandOutcome | None = None
        capacity: CapacityOutcome | None = None
        capacity_options: list[CapacityOption] = []
        result = None
        window: tuple[int, int] | None = None
        capacity_result: tuple[RecommendConfig, CapacityOutcome, SweepMeta, list[CapacityOption]] | None = None
        fell_back_from: str | None = None
        demand_records: list[Any] = []
        sweep: SweepMeta | None = None
        try:
            if req.objective == "throughput_demand":
                # Demand sizing cannot rely on the SDK's smallest-first search
                # (min_gpus is rejected without an SLA), so the service walks a
                # growing GPU window and stops at the first one that sustains
                # the offered rate. One deadline covers every version attempt.
                deadline = time.monotonic() + _demand_search_budget_seconds()
                with capture_into(recorder):
                    (demand_records, sweep), fell_back_from = _run_with_version_fallback(
                        req,
                        lambda: _run_demand_windows(
                            req, deadline=deadline, effective_path=effective_path
                        ),
                        deadline=deadline,
                    )
            elif req.objective == "concurrency_capacity":
                # Capacity is a deterministic enumeration over the aggregated
                # search space: no SLA-free min-GPU sweep objective exists, so
                # there is no window ladder or sampler to drive.
                capacity_result, fell_back_from = _run_with_version_fallback(
                    req,
                    lambda: _run_capacity_recommendation(
                        req, include=includes, effective_path=effective_path
                    ),
                )
            elif req.objective == "pareto":
                with capture_into(recorder):
                    (result, window), fell_back_from = _run_with_version_fallback(
                        req,
                        lambda: _run_pareto_recommendation(
                            req, effective_path=effective_path
                        ),
                    )
            else:
                # The service resolves the whole min-GPU window ladder from the
                # model's fit floor; the request carries workload intent only. One
                # deadline covers fit discovery, every window, and every version
                # attempt, so a retry cannot exceed the gateway timeout.
                deadline = time.monotonic() + _min_gpus_search_budget_seconds()
                with capture_into(recorder):
                    (result, sweep), fell_back_from = _run_with_version_fallback(
                        req,
                        lambda: _run_min_gpus_windows(
                            req, deadline=deadline, effective_path=effective_path
                        ),
                        deadline=deadline,
                    )
        except Exception as e:
            _common_error_handler(e, "recommend", req.model_path, req.backend, req.system)
        finally:
            if pareto_slots is not None:
                pareto_slots.release()

        if req.objective == "throughput_demand":
            # Select the winner from the merged ledger instead of the SDK's
            # throughput-per-GPU pick: cheapest config that actually sustained the
            # target, or the best observed rate when none did.
            target_rps = float(req.target_request_rate or 0.0)
            winner, met, best_observed, measured = _select_demand_record(
                demand_records, target_rps
            )
            if winner is None:
                raise HTTPException(
                    status_code=422,
                    detail="No feasible configuration completed the demand traffic.",
                )
            demand = _demand_outcome(
                winner,
                target_rps=target_rps,
                met=met,
                best_observed_rps=best_observed,
                evaluated=measured,
            )
            # The winner is a ledger record, not a `selected_candidates` entry, so
            # it is converted through its flat `provenance.topology` rather than a
            # prediction config the SDK may not keep on the ledger.
            configs = [_demand_config_from_record(winner, req, include=includes)]
        elif req.objective == "concurrency_capacity":
            assert capacity_result is not None
            configs = [capacity_result[0]]
            capacity = capacity_result[1]
            sweep = capacity_result[2]
            capacity_options = capacity_result[3]
        else:
            assert result is not None
            # A min-GPU answer must hold the concurrency it was asked to size; the
            # helper leaves an open-loop or non-min_gpus selection unchanged.
            candidates = _concurrency_qualified_candidates(result, req)[: req.top_n]
            # Pareto returns the frontier via selected_candidates; the full ledger
            # is in result.candidates. Fail only when the sweep found nothing.
            if req.objective == "pareto":
                if not result.candidates:
                    raise HTTPException(status_code=422, detail="No configuration meets the specified requirements.")
            elif not candidates:
                target = _concurrency_target(req)
                if target is not None:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            f"No configuration meets the specified requirements: none sustained "
                            f"{target} concurrent users within the latency SLA. "
                            "Raise the GPU ceiling or lower the target concurrency."
                        ),
                    )
                raise HTTPException(status_code=422, detail="No configuration meets the specified requirements.")
            configs = [_aisimulate_candidate_config(candidate, req, include=includes) for candidate in candidates]
            if req.objective == "pareto":
                assert window is not None
                sweep = _sweep_meta(result, req, window=window)

        if fell_back_from and req.backend_version:
            fallback_warning = (
                f"No performance data for {req.backend} {fell_back_from} on {req.system}; "
                f"used {req.backend_version}."
            )
            for cfg in configs:
                cfg.warnings.insert(0, fallback_warning)
        for index, cfg in enumerate(configs):
            if req.objective == "concurrency_capacity":
                # `_run_capacity_recommendation` already built the winning shape's
                # extras, including `inclusive_tpot`. Rebuilding them here would
                # drop attention-DP and MoE widths, disagree with the capacity
                # block, and apply the TPOT transform twice to the primary config,
                # which is shared with `capacity_options[0].config`.
                continue
            # The replay record explains the answer, so it carries the primary
            # config's memory inputs. Alternatives are one tab each in the result;
            # replaying them all would bury the chosen one.
            replay_label = "Memory estimate" if index == 0 else None
            if req.inclusive_tpot:
                cfg.tpot = _inclusive_tpot(cfg.ttft, cfg.tpot, req.osl)
            if cfg.prefill_config is not None or cfg.decode_config is not None:
                for worker, context_length, role in (
                    (cfg.prefill_config, req.prefill_max_seq_len or req.max_seq_len, "Prefill"),
                    (cfg.decode_config, req.decode_max_seq_len or req.max_seq_len, "Decode"),
                ):
                    if worker and worker.tp and "memory" in includes:
                        worker.memory_breakdown = _request_memory_breakdown(
                            req, effective_path,
                            req.system, req.backend, worker.backend_version,
                            worker.tp, worker.pp or 1, req.isl, req.osl, worker.num_workers or 1,
                            max_seq_len=context_length,
                            replay_label=f"{role} memory" if index == 0 else None,
                            replay_group=role,
                            replay_recorder=recorder,
                        )
                if "memory" in includes and cfg.memory is None:
                    cfg.memory = max(
                        (
                            memory_gb
                            for worker in (cfg.prefill_config, cfg.decode_config)
                            if worker is not None
                            for memory_gb in [_memory_breakdown_gb(worker.memory_breakdown)]
                            if memory_gb is not None
                        ),
                        default=None,
                    )
            else:
                # Demand concurrency describes average replay load. Config and
                # memory sizing need the evaluated scheduler limit instead.
                sizing_batch = (
                    cfg.bs if demand is not None else cfg.bs or req.target_concurrency or cfg.concurrency or 1
                )
                if sizing_batch is not None and "config" in includes:
                    cfg.serving_config = _build_serving_config(
                        req.backend, cfg.tp or 1, req.isl, req.osl,
                        sizing_batch, cfg.gemm, req.prefix,
                        max_seq_len=req.max_seq_len, backend_version=cfg.backend_version,
                        max_num_seqs=cfg.bs if demand is not None else None,
                    )
                if sizing_batch is not None and "memory" in includes:
                    cfg.memory_breakdown = _request_memory_breakdown(
                        req, effective_path,
                        req.system, req.backend, cfg.backend_version,
                        cfg.tp or 1, cfg.pp or 1, req.isl, req.osl,
                        sizing_batch, max_seq_len=req.max_seq_len,
                        replay_label=replay_label,
                        replay_recorder=recorder,
                    )
                    if cfg.memory is None:
                        cfg.memory = _memory_breakdown_gb(cfg.memory_breakdown)
        chosen_mode = "disagg" if configs and configs[0].prefill_config is not None else "agg"
        candidate_responses: list[CandidateResponse] = []
        pareto_views: CandidateViews | None = None
        if req.objective == "pareto":
            transfer_modeled = req.kv_transfer_bandwidth_gb_per_second is not None
            # Rows are named by what they measured, in ledger order, so the
            # naming is deterministic and ids stay unique. The SDK's own
            # ledger ids order the run internally; every id the response
            # carries (rows, views, row replay commands) goes through this map.
            assigner = CandidateIdAssigner()
            display_ids: dict[str, str] = {}
            for record in result.candidates:
                topology = dict(record.provenance.topology) if record.provenance else {}
                display_id = assigner.assign(topology, _sampled_concurrency(record))
                display_ids[record.candidate_id] = display_id
                is_disagg = topology.get("deployment_mode") == "disagg"
                # Failed/timed-out records keep a disagg topology but have no replay
                # metrics, so transfer delay was not actually modeled for them.
                candidate_responses.append(
                    _candidate_record_to_response(
                        record,
                        transfer_delay_modeled=is_disagg and transfer_modeled and bool(record.metrics),
                        include=includes,
                        model=req.model_path,
                        display_id=display_id,
                    )
                )
                # Each row can copy the command that reproduces that candidate.
                # The SDK keeps the resolved config on the record; a record without
                # one (a failed trial) simply has no row-level replay.
                document = getattr(record, "prediction_config", None)
                if recorder is not None and document:
                    recorder.prediction(
                        document,
                        label=f"Candidate {display_id}",
                        group="Candidates",
                        candidate_id=display_id,
                        include_memory_detail="memory" in includes,
                    )
            # ResultViews.pareto_front / top_n are plain candidate-ID string lists.
            # Guard a missing view object: an SDK build may return no views.
            if result.views is not None:
                pareto_views = CandidateViews(
                    pareto_front=[display_ids.get(i, i) for i in result.views.pareto_front],
                    top_n=[display_ids.get(i, i) for i in result.views.top_n],
                )
        if req.objective == "throughput_demand":
            _record_selection(
                recorder,
                configs[0] if configs else None,
                mode=chosen_mode,
                detail=(
                    f"{demand.achieved_rps} rps of {demand.target_rps} demanded"
                    if demand is not None
                    else None
                ),
            )
        elif req.objective == "pareto":
            _record_selection(
                recorder,
                configs[0] if configs else None,
                mode=chosen_mode,
                detail=(
                    f"{len(candidate_responses)} candidates, "
                    f"{len(pareto_views.pareto_front) if pareto_views else 0} on the frontier"
                ),
            )
        elif req.objective != "concurrency_capacity":
            _record_selection(
                recorder,
                configs[0] if configs else None,
                mode=chosen_mode,
                detail=(
                    f"{sweep.evaluated} evaluated"
                    if sweep is not None and sweep.evaluated is not None
                    else None
                ),
            )
        concurrency_target: ConcurrencyTarget | None = None
        requested_concurrency = _concurrency_target(req)
        if requested_concurrency is not None:
            achieved_concurrency = configs[0].concurrency if configs else None
            concurrency_target = ConcurrencyTarget(
                requested=requested_concurrency,
                achieved=achieved_concurrency,
                met=(
                    None
                    if achieved_concurrency is None
                    else _meets_concurrency_target(requested_concurrency, achieved_concurrency)
                ),
            )
        return RecommendResponse(
            configs=configs,
            chosen_mode=chosen_mode,
            simulator="aisim",
            candidates=candidate_responses,
            views=pareto_views,
            demand=demand,
            capacity=capacity,
            capacity_options=capacity_options,
            concurrency_target=concurrency_target,
            sweep=sweep,
            debug=_replay_record(recorder),
            model_info=_model_info(capture),
        )
    finally:
        # Close only after evaluation and every response field is built, on
        # success or error; the captured config is still read by enrichment.
        if capture is not None:
            capture.close()


def _handle_blis_error(error: Exception) -> None:
    if isinstance(error, BlisUnsupportedRequest):
        raise HTTPException(status_code=422, detail=str(error)) from error
    if isinstance(error, BlisCatalogError):
        raise HTTPException(status_code=503, detail=str(error)) from error
    if isinstance(error, BlisTimeoutError):
        raise HTTPException(status_code=504, detail=str(error)) from error
    if isinstance(error, BlisExecutionError):
        raise HTTPException(status_code=502, detail=str(error)) from error
    raise error


def _blis_estimate(req: EstimateRequest):
    unsupported_values: dict[str, Any] = {
        "database_mode": req.database_mode if req.database_mode != "HYBRID" else None,
    }
    if req.mode != "disagg":
        unsupported_values.update({
            "decode_system": req.decode_system,
            "fabric": req.fabric,
            "prefill_max_seq_len": req.prefill_max_seq_len,
            "decode_max_seq_len": req.decode_max_seq_len,
            "prefill_gpu_memory_utilization": req.prefill_gpu_memory_utilization,
            "decode_gpu_memory_utilization": req.decode_gpu_memory_utilization,
            "prefill_tp_size": req.prefill_tp_size,
            "prefill_pp_size": req.prefill_pp_size,
            "prefill_moe_tp_size": req.prefill_moe_tp_size,
            "prefill_moe_ep_size": req.prefill_moe_ep_size,
            "prefill_batch_size": req.prefill_batch_size,
            "prefill_num_workers": req.prefill_num_workers,
            "decode_tp_size": req.decode_tp_size,
            "decode_pp_size": req.decode_pp_size,
            "decode_moe_tp_size": req.decode_moe_tp_size,
            "decode_moe_ep_size": req.decode_moe_ep_size,
            "decode_batch_size": req.decode_batch_size,
            "decode_num_workers": req.decode_num_workers,
        })
    unsupported_options = tuple(
        name
        for name, value in unsupported_values.items()
        if value is not None
    )
    return run_blis_estimate(BlisEstimateInput(
        model_path=req.model_path,
        system=req.system,
        backend=req.backend,
        backend_version=req.backend_version,
        isl=req.isl,
        osl=req.osl,
        concurrency=req.batch_size,
        requests_per_load_unit=req.requests_per_load_unit,
        tp=req.tp_size,
        pp=req.pp_size,
        dp=req.attention_dp_size,
        moe_tp_size=req.moe_tp_size,
        moe_ep_size=req.moe_ep_size,
        max_seq_len=req.max_seq_len,
        max_num_seqs=req.max_num_seqs,
        gpu_memory_utilization=req.gpu_memory_utilization,
        gemm_quant_mode=req.gemm_quant_mode,
        moe_quant_mode=req.moe_quant_mode,
        kvcache_quant_mode=req.kvcache_quant_mode,
        fmha_quant_mode=req.fmha_quant_mode,
        prefix=req.prefix,
        prefix_caching=req.prefix_caching,
        enable_chunked_prefill=req.enable_chunked_prefill,
        mode=req.mode,
        decode_system=req.decode_system,
        fabric=req.fabric,
        prefill_max_seq_len=req.prefill_max_seq_len,
        decode_max_seq_len=req.decode_max_seq_len,
        prefill_gpu_memory_utilization=req.prefill_gpu_memory_utilization,
        decode_gpu_memory_utilization=req.decode_gpu_memory_utilization,
        prefill_tp_size=req.prefill_tp_size,
        prefill_pp_size=req.prefill_pp_size,
        prefill_moe_tp_size=req.prefill_moe_tp_size,
        prefill_moe_ep_size=req.prefill_moe_ep_size,
        prefill_batch_size=req.prefill_batch_size,
        prefill_num_workers=req.prefill_num_workers,
        decode_tp_size=req.decode_tp_size,
        decode_pp_size=req.decode_pp_size,
        decode_moe_tp_size=req.decode_moe_tp_size,
        decode_moe_ep_size=req.decode_moe_ep_size,
        decode_batch_size=req.decode_batch_size,
        decode_num_workers=req.decode_num_workers,
        model_config_provided=req.model_config_data is not None,
        unsupported_options=unsupported_options,
    ))


def _blis_recommend(
    req: RecommendRequest,
    *,
    include_memory: bool = False,
    include_engine: bool = False,
):
    return run_blis_recommend(BlisRecommendInput(
        model_path=req.model_path,
        system=req.system,
        backend=req.backend,
        backend_version=req.backend_version,
        isl=req.isl,
        osl=req.osl,
        concurrency=int(req.target_concurrency) if req.target_concurrency is not None else None,
        request_rate=req.target_request_rate,
        ttft=req.ttft,
        tpot=req.tpot,
        request_latency=req.request_latency,
        prefix=req.prefix,
        min_candidate_gpus=None,
        max_candidate_gpus=_max_candidate_gpus(),
        top_n=req.top_n,
        search_budget_seconds=req.search_budget_seconds,
        demand=req.objective == "throughput_demand",
        capacity=req.objective == "concurrency_capacity",
        pareto=req.objective == "pareto",
        strict_sla=req.sla_mode == "enforce",
        max_seq_len=req.max_seq_len,
        prefill_max_seq_len=req.prefill_max_seq_len,
        decode_max_seq_len=req.decode_max_seq_len,
        fabric=req.fabric,
        mode=req.mode,
        database_mode=req.database_mode,
        inclusive_tpot=req.inclusive_tpot,
        model_config_provided=req.model_config_data is not None,
        include_memory=include_memory,
        include_engine=include_engine,
    ))

def post_predict(
    req: EstimateRequest,
    include: str | None = Query(
        default=None,
        examples=["config,memory"],
        description=(
            "Comma-separated extras: config, memory, engine, model_info, debug. "
            "`engine` returns the exact engine limits this answer evaluated; "
            "`model_info` returns the model's architecture facts, or an explicit "
            "unavailable reason; `debug` returns the commands and input files "
            "that reproduce this answer, inline in the response."
        ),
    ),
):
    """Single-point performance prediction for a given parallelism configuration.

    Given a model, GPU system, backend, and explicit parallelism settings
    (TP/PP/batch_size), returns predicted TTFT, TPOT, throughput, and memory.
    Use this when you know your deployment configuration and want to predict
    its performance. Use /recommend when you want to find the optimal config.
    """
    # Validate against the simulator registry so an unknown value is an
    # explicit 422 instead of falling through to another simulator's branch.
    req.simulator = _validate_simulator(req.simulator)
    _validate_prefix(req)
    is_disagg = req.mode == "disagg"
    includes = _parse_include(include)
    recorder = _new_recorder(req, endpoint="/predict") if "debug" in includes else None
    # One model capture per request: the facts are classified once, from the
    # same config the evaluation below is handed.
    capture = _capture_model(req, includes, req.simulator)
    effective_path = capture.path if capture is not None else None
    try:
        # Resolve per-role parallelism, falling back to the top-level agg fields.
        p_tp = req.prefill_tp_size or req.tp_size
        p_pp = req.prefill_pp_size or req.pp_size
        p_bs = req.prefill_batch_size or req.batch_size
        p_workers = req.prefill_num_workers or 1
        p_moe_tp = req.prefill_moe_tp_size or req.moe_tp_size
        p_moe_ep = req.prefill_moe_ep_size or req.moe_ep_size
        d_tp = req.decode_tp_size or req.tp_size
        d_pp = req.decode_pp_size or req.pp_size
        d_bs = req.decode_batch_size or req.batch_size
        d_workers = req.decode_num_workers or 1
        d_moe_tp = req.decode_moe_tp_size or req.moe_tp_size
        d_moe_ep = req.decode_moe_ep_size or req.moe_ep_size

        if req.simulator == "aisim":
            # Resolve the width pair the API asks the simulator to use, so the
            # response reports exactly the layout that was evaluated.
            p_moe_tp, p_moe_ep = _resolve_moe_widths(p_tp, req.attention_dp_size, p_moe_tp, p_moe_ep)
            d_moe_tp, d_moe_ep = _resolve_moe_widths(d_tp, req.attention_dp_size, d_moe_tp, d_moe_ep)
            agg_moe_tp, agg_moe_ep = _resolve_moe_widths(
                req.tp_size, req.attention_dp_size, req.moe_tp_size, req.moe_ep_size
            )
            try:
                with capture_into(recorder):
                    prediction, fell_back_from = _run_with_version_fallback(
                        req,
                        lambda: _run_aisimulate_prediction(
                            req, includes, **_evaluation_kwargs(effective_path)
                        ),
                    )
            except Exception as e:
                _common_error_handler(e, "estimate", req.model_path, req.backend, req.system)
        else:
            # BLIS has no width invariant and consumes only the values it was
            # given, so report those back unchanged.
            agg_moe_tp, agg_moe_ep = req.moe_tp_size, req.moe_ep_size
            fell_back_from = None
            try:
                with capture_into(recorder):
                    prediction = _blis_estimate(req)
            except (BlisUnsupportedRequest, BlisCatalogError, BlisExecutionError) as e:
                _handle_blis_error(e)
            except Exception as e:
                _common_error_handler(e, "estimate", req.model_path, req.backend, req.system)

        tpot = _metric(prediction.summary, "tpot_ms", "mean_tpot_ms", "itl_ms")
        if req.inclusive_tpot:
            tpot = _inclusive_tpot(_metric(prediction.summary, "ttft_ms", "mean_ttft_ms"), tpot, req.osl)

        request_latency_p50 = _metric(prediction.summary, "e2e_p50_ms", "median_e2e_latency_ms")
        tpot_p50 = _metric(prediction.summary, "tpot_p50_ms", "median_tpot_ms", "median_itl_ms")
        if req.inclusive_tpot:
            # The inclusive TPOT of one request, (TTFT + TPOT x (osl - 1)) / osl, is its latency over
            # osl, so its median is the median latency over osl (exact for a fixed output length).
            # Without a median latency there is no inclusive median, and the raw one is not it.
            tpot_p50 = request_latency_p50 / req.osl if request_latency_p50 is not None and req.osl > 0 else None

        warnings = list(getattr(prediction, "warnings", []) or [])
        if fell_back_from and req.backend_version:
            warnings.insert(
                0,
                f"No performance data for {req.backend} {fell_back_from} on {req.system}; "
                f"used {req.backend_version}.",
            )

        resp = EstimateResponse(
            ttft=_metric(prediction.summary, "ttft_ms", "mean_ttft_ms") or 0.0,
            tpot=tpot,
            # The medians beside the means. BLIS names them `*_p50_ms`; AISim's summary
            # spells the same statistic `median_*` (aisim/aiperf_metrics.py builds
            # `median_ttft_ms`, `median_itl_ms`, `median_e2e_latency_ms`). A simulator
            # that states none leaves them null; the caller then knows only the mean.
            ttft_p50=_metric(prediction.summary, "ttft_p50_ms", "median_ttft_ms"),
            tpot_p50=tpot_p50,
            request_latency=_metric(prediction.summary, "e2e_latency_ms", "mean_e2e_latency_ms"),
            request_latency_p50=request_latency_p50,
            tokens_per_second=_metric(prediction.summary, "output_throughput_tok_s", "tokens_per_second"),
            tokens_per_second_per_gpu=_per_gpu_throughput(
                prediction.summary,
                _prediction_total_gpus(prediction.summary, req),
            ),
            tokens_per_second_per_user=_per_user_throughput(prediction.summary, req.batch_size),
            memory=None,
            concurrency=req.batch_size,
            tp=None if is_disagg else req.tp_size,
            pp=None if is_disagg else req.pp_size,
            dp=None if is_disagg else req.attention_dp_size,
            moe_tp=None if is_disagg else agg_moe_tp,
            moe_ep=None if is_disagg else agg_moe_ep,
            system=req.system,
            backend=req.backend,
            backend_version=req.backend_version,
            gemm=req.gemm_quant_mode,
            kvcache=req.kvcache_quant_mode,
            power_w=_metric(prediction.summary, "power_w"),
            mode=req.mode,
            simulator=req.simulator,
            provenance=(
                SimulatorProvenance.model_validate(prediction.provenance)
                if getattr(prediction, "provenance", None)
                else SimulatorProvenance(
                    simulator=req.simulator,
                    requested_model=req.model_path,
                    system=req.system,
                    engine_version=req.backend_version,
                )
            ),
            warnings=warnings,
            model_info=_model_info(capture),
        )

        if req.simulator == "blis":
            if "config" in includes and getattr(prediction, "serving_config", None):
                resp.serving_config = ServingConfig.model_validate(prediction.serving_config)
            if is_disagg:
                resp.prefill_config = WorkerConfig.model_validate(prediction.prefill_config)
                resp.decode_config = WorkerConfig.model_validate(prediction.decode_config)
            if "memory" in includes:
                pools = [
                    _memory_pool(pool)
                    for pool in getattr(prediction, "memory_pools", ())
                ]
                if pools:
                    resp.memory_pools = pools
                    by_role = {pool.role: pool for pool in pools}
                    if is_disagg:
                        # Each pool's memory is the memory of the worker that runs
                        # it; the headline figure is the larger per-GPU peak.
                        peaks: list[float] = []
                        for worker, role in (
                            (resp.prefill_config, "prefill"),
                            (resp.decode_config, "decode"),
                        ):
                            pool = by_role.get(role)
                            if worker is None or pool is None:
                                continue
                            worker.memory_pool = pool
                            worker.memory_breakdown = _blis_pool_breakdown(pool)
                            peak = _memory_breakdown_gb(worker.memory_breakdown)
                            if peak is not None:
                                worker.memory_gb = peak
                                peaks.append(peak)
                        resp.memory = max(peaks) if peaks else None
                    else:
                        pool = pools[0]
                        resp.memory_breakdown = _blis_pool_breakdown(pool)
                        resp.memory = _memory_breakdown_gb(resp.memory_breakdown)
                else:
                    resp.memory_unavailable_reason = (
                        "The selected simulator reported no pool memory for this run."
                    )
            if "engine" in includes:
                resp.engine = _engine_section_blis(prediction, model=req.model_path)
            resp.debug = _replay_record(recorder)
            return resp

        if "engine" in includes:
            # A prediction that carries no compiled spec (an unavailable run, or a
            # test double) reports no limits rather than a reconstructed default.
            resp.engine = _prediction_engine(prediction, model=req.model_path)

        if is_disagg:
            # (p)/(d)memory are per-GPU peaks; the single figure is the worst case.
            p_mem = None
            d_mem = None
            phase_mems = [m for m in (p_mem, d_mem) if m is not None]
            if phase_mems:
                resp.memory = max(phase_mems)

            gemm_q = req.gemm_quant_mode if req.gemm_quant_mode and req.gemm_quant_mode != "half" else None
            kv_q = req.kvcache_quant_mode if req.kvcache_quant_mode and req.kvcache_quant_mode != "half" else None
            want_memory = "memory" in includes

            resp.prefill_config = WorkerConfig(
                tp=p_tp, pp=p_pp, moe_tp=p_moe_tp, moe_ep=p_moe_ep,
                num_workers=p_workers, batch_size=p_bs, memory_gb=p_mem,
                backend_version=resp.backend_version,
            )
            resp.decode_config = WorkerConfig(
                tp=d_tp, pp=d_pp, moe_tp=d_moe_tp, moe_ep=d_moe_ep,
                num_workers=d_workers, batch_size=d_bs, memory_gb=d_mem,
                backend_version=resp.backend_version,
            )

            if want_memory:
                # The decode pool may run on a different GPU system than prefill.
                decode_sys = req.decode_system or req.system
                with _model_config_context(req, effective_path) as config_path:
                    for worker, worker_sys, role in (
                        (resp.prefill_config, req.system, "Prefill"),
                        (resp.decode_config, decode_sys, "Decode"),
                    ):
                        if worker and worker.tp:
                            worker.memory_breakdown = _build_memory_breakdown(
                                config_path, worker_sys, req.backend, req.backend_version,
                                worker.tp, worker.pp or 1, req.isl, req.osl,
                                worker.batch_size or req.batch_size,
                                gemm_q, kv_q, worker.moe_tp, worker.moe_ep,
                                max_seq_len=(req.prefill_max_seq_len if worker is resp.prefill_config else req.decode_max_seq_len)
                                or req.max_seq_len,
                                memory_fraction=(req.prefill_gpu_memory_utilization if worker is resp.prefill_config else req.decode_gpu_memory_utilization)
                                or req.gpu_memory_utilization,
                                attention_dp=req.attention_dp_size,
                                replay_label=f"{role} memory",
                                replay_group=role,
                                replay_recorder=recorder,
                            )
            resp.debug = _replay_record(recorder)
            return resp

        if "config" in includes:
            resp.serving_config = _build_serving_config(
                resp.backend or req.backend, req.tp_size, req.isl, req.osl,
                req.batch_size, resp.gemm, req.prefix, max_seq_len=req.max_seq_len,
                gpu_memory_utilization=req.gpu_memory_utilization, backend_version=req.backend_version,
                max_num_seqs=req.max_num_seqs, enable_chunked_prefill=req.enable_chunked_prefill,
                prefix_caching=req.prefix_caching,
            )

        if "memory" in includes:
            with _model_config_context(req, effective_path) as config_path:
                resp.memory_breakdown = _build_memory_breakdown(
                    config_path, req.system, req.backend, req.backend_version,
                    req.tp_size, req.pp_size, req.isl, req.osl, req.batch_size,
                    req.gemm_quant_mode if req.gemm_quant_mode and req.gemm_quant_mode != "half" else None,
                    req.kvcache_quant_mode if req.kvcache_quant_mode and req.kvcache_quant_mode != "half" else None,
                    agg_moe_tp, agg_moe_ep, max_seq_len=req.max_seq_len,
                    memory_fraction=req.gpu_memory_utilization,
                    attention_dp=req.attention_dp_size,
                    replay_label="Memory estimate",
                    replay_recorder=recorder,
                )

        resp.debug = _replay_record(recorder)
        return resp

    finally:
        # Close only after evaluation and every response field is built, on
        # success or error; memory enrichment reads the captured config too.
        if capture is not None:
            capture.close()


app.post("/predict", response_model=EstimateResponse)(post_predict)
app.post("/estimate", response_model=EstimateResponse, deprecated=True)(post_predict)


@app.post("/memory", response_model=MemoryResponse)
def post_memory(
    req: MemoryRequest,
    include: str | None = Query(default=None, examples=["debug"], description="Comma-separated extras: debug."),
):
    """Estimate GPU memory breakdown for a model configuration."""
    simulator = _validate_simulator(req.simulator)
    if not _simulator_entry(simulator).get("memory"):
        raise HTTPException(
            status_code=422,
            detail=f"The {simulator!r} simulator does not provide a KV-cache memory breakdown.",
        )
    includes = _parse_include(include)
    role: Literal["agg", "prefill", "decode"] | None = None
    if req.engine is not None:
        req, role = _memory_request_from_engine(req, simulator)
    recorder = (
        _new_recorder(req, endpoint="/memory", simulator=simulator)
        if "debug" in includes
        else None
    )
    if simulator == "blis":
        # These request fields have no BLIS equivalent. Refuse the request rather
        # than size a pool from a different setting than the caller asked for.
        unsupported_options = tuple(
            name
            for name, value in {
                "fmha_quant_mode": req.fmha_quant_mode,
                "comm_quant_mode": req.comm_quant_mode,
                "tolerance_fraction": req.tolerance_fraction,
            }.items()
            if value is not None
        )
        try:
            with capture_into(recorder):
                outcome = blis_memory(BlisMemoryInput(
                    model_path=req.model_path,
                    system=req.system,
                    backend=req.backend,
                    backend_version=req.backend_version,
                    max_num_tokens=req.max_num_tokens,
                    max_batch_size=req.max_batch_size,
                    memory_fraction_kind=req.memory_fraction_kind,
                    memory_fraction_value=req.memory_fraction_value,
                    tp=req.tp_size,
                    pp=req.pp_size,
                    dp=req.attention_dp_size,
                    moe_tp_size=req.moe_tp_size,
                    moe_ep_size=req.moe_ep_size,
                    gemm_quant_mode=req.gemm_quant_mode,
                    moe_quant_mode=req.moe_quant_mode,
                    kvcache_quant_mode=req.kvcache_quant_mode,
                    model_config_provided=req.model_config_data is not None,
                    unsupported_options=unsupported_options,
                ))
        except (BlisUnsupportedRequest, BlisCatalogError, BlisExecutionError) as e:
            _handle_blis_error(e)
        except Exception as e:
            _common_error_handler(e, "memory", req.model_path, req.backend, req.system)
        pool = _memory_pool(outcome.pool)
        return MemoryResponse(
            total_gpu_capacity_bytes=pool.device_bytes,
            total_kv_size_bytes=pool.kv.bytes_per_rank,
            kv_size_per_token_bytes=pool.kv.per_token_bytes,
            total_kv_size_tokens=pool.kv.tokens_per_rank,
            source="native",
            memory_breakdown=_blis_pool_breakdown(pool),
            pools=[pool],
            simulator="blis",
            role=role,
            kv_per_request_bytes=_kv_per_request_bytes(pool.kv.per_token_bytes, req),
            warnings=list(outcome.warnings),
            debug=_replay_record(recorder),
        )
    try:
        with (
            capture_into(recorder),
            _with_model_config(req.model_path, req.model_config_data) as effective_path,
        ):
            moe_tp_size, moe_ep_size = _resolve_moe_widths(
                req.tp_size, req.attention_dp_size, req.moe_tp_size, req.moe_ep_size
            )
            kwargs = {
                "model_path": effective_path,
                "system": req.system,
                "backend": _sdk_backend_id(req.backend),
                "backend_version": req.backend_version,
                "max_num_tokens": req.max_num_tokens,
                "max_batch_size": req.max_batch_size,
                "memory_fraction_kind": req.memory_fraction_kind,
                # A fraction this endpoint has always defaulted to when the
                # caller omits one. A simulator that keeps its engine's own
                # default is handled by its own branch above.
                "memory_fraction_value": (
                    req.memory_fraction_value if req.memory_fraction_value is not None else 1.0
                ),
                "tp_size": req.tp_size,
                "pp_size": req.pp_size,
                "attention_dp_size": req.attention_dp_size,
                "moe_tp_size": moe_tp_size,
                "moe_ep_size": moe_ep_size,
                "gemm_quant_mode": req.gemm_quant_mode,
                "moe_quant_mode": req.moe_quant_mode,
                "kvcache_quant_mode": req.kvcache_quant_mode,
                "fmha_quant_mode": req.fmha_quant_mode,
                "comm_quant_mode": req.comm_quant_mode,
                "tolerance_fraction": req.tolerance_fraction,
            }
            if recorder is not None:
                recorder.memory(kwargs, label="Memory estimate")
            raw = estimate_kv_cache(**kwargs)
    except Exception as e:
        _common_error_handler(e, "memory", req.model_path, req.backend, req.system)

    breakdown = raw.get("memory_breakdown") or {}
    return MemoryResponse(
        total_gpu_capacity_bytes=raw["total_gpu_capacity_bytes"],
        total_kv_size_bytes=raw["total_kv_size_bytes"],
        kv_size_per_token_bytes=raw["kv_size_per_token_bytes"],
        total_kv_size_tokens=raw["total_kv_size_tokens"],
        source=raw.get("source", "unknown"),
        memory_breakdown=MemoryBreakdown(
            weights_bytes=int(breakdown.get("weights_bytes", 0)),
            activations_bytes=int(breakdown.get("activations_bytes", 0)),
            runtime_overhead_bytes=int(breakdown.get("runtime_overhead_bytes", 0)),
            comm_overhead_bytes=int(breakdown.get("comm_overhead_bytes", 0)),
            kv_cache_bytes=raw["total_kv_size_bytes"],
        ),
        tolerance_adjusted=raw.get("tolerance_adjusted"),
        simulator=simulator,
        role=role,
        kv_per_request_bytes=_kv_per_request_bytes(raw["kv_size_per_token_bytes"], req),
        debug=_replay_record(recorder),
    )


def _kv_per_request_bytes(per_token_bytes: float, req: MemoryRequest) -> int | None:
    """The KV cache one request of the stated workload holds on one GPU."""
    if req.isl is None or req.osl is None:
        return None
    return int(per_token_bytes) * (req.isl + req.osl)


def _memory_request_from_engine(
    req: MemoryRequest, simulator: str
) -> tuple[MemoryRequest, Literal["agg", "prefill", "decode"]]:
    """The sizing request one role of the request's engine section describes.

    The limits are read from the section, not re-derived: a caller that saved a
    sweep row's engine asks about exactly the configuration that was evaluated.
    A limit the section cannot state refuses the request with a 422 that names
    it, rather than being filled in.
    """
    engine = req.engine
    assert engine is not None
    if req.model_path != engine.model:
        raise HTTPException(
            status_code=422,
            detail=(
                f"model_path {req.model_path!r} is not the engine section's model "
                f"{engine.model!r}; the section describes one model."
            ),
        )
    try:
        inputs = read_engine_role(engine, resolve_engine_role(engine, req.role))
    except EngineMemoryError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    max_num_tokens = inputs.max_model_len
    if max_num_tokens is None and req.isl is not None and req.osl is not None:
        max_num_tokens = req.isl + req.osl
    if max_num_tokens is None:
        raise HTTPException(
            status_code=422,
            detail=(
                f"The {inputs.role} role states no max_model_len and the request states no "
                "isl and osl, so the served context is unknown."
            ),
        )

    if simulator == "blis":
        # BLIS keeps its engine's own fraction unless one is stated, and sizes
        # only from the device's total memory.
        fraction_kind = "of_total"
        fraction_value = inputs.memory_fraction
        # The section states the engine's own names for these, and the request
        # takes the API's.
        gemm_quant_mode = blis_api_weight_quantization(inputs.gemm_quant_mode)
        kvcache_quant_mode = blis_api_kv_cache_dtype(inputs.kvcache_quant_mode)
    else:
        fraction_kind = _backend_memory_fraction_kind(inputs.backend)
        fraction_value = inputs.memory_fraction or _backend_memory_fraction(
            inputs.backend, inputs.backend_version
        )
        gemm_quant_mode = inputs.gemm_quant_mode
        kvcache_quant_mode = inputs.kvcache_quant_mode

    resolved = req.model_copy(update={
        "backend": inputs.backend,
        "backend_version": inputs.backend_version,
        "max_num_tokens": max_num_tokens,
        "max_batch_size": inputs.max_num_seqs,
        "memory_fraction_kind": fraction_kind,
        "memory_fraction_value": fraction_value,
        "tp_size": inputs.tp_size,
        "pp_size": inputs.pp_size,
        "attention_dp_size": inputs.attention_dp_size,
        "moe_tp_size": inputs.moe_tp_size,
        "moe_ep_size": inputs.moe_ep_size,
        "gemm_quant_mode": gemm_quant_mode,
        "kvcache_quant_mode": kvcache_quant_mode,
        "engine": None,
        "role": None,
    })
    return resolved, inputs.role


def _model_specs(model_id: str) -> dict:
    """Return metadata for a single catalog model."""
    try:
        cfg = get_model_config_from_model_path(model_id)
    except Exception:
        cfg = {}
    cfg = cfg if isinstance(cfg, dict) else {}

    def _pos_int(val) -> int | None:
        return int(val) if val and int(val) > 0 else None

    return {
        "id": model_id,
        "num_experts": _pos_int(cfg.get("num_experts")),
        "num_experts_per_tok": _pos_int(cfg.get("topk")),
        "context_length": _pos_int(cfg.get("context")),
        "num_attn_heads": _pos_int(cfg.get("n")),
        "num_kv_heads": _pos_int(cfg.get("n_kv")),
        "architecture": cfg.get("architecture") or None,
    }


@app.get("/simulators")
def get_simulators():
    """List the simulators this deployment can run.

    Clients discover simulator identity here and gate simulator-specific
    capabilities on the values each simulator reports, never on its name.
    """
    return {
        "simulators": [
            {
                "id": entry["id"],
                "label": entry["label"],
                "description": entry["description"],
                "default": entry["default"],
                "version": entry["version"],
                "revision": entry["revision"],
            }
            for entry in _SIMULATORS
        ],
        "default_simulator": _DEFAULT_SIMULATOR,
    }


@app.get("/models")
def get_models(
    include: str | None = Query(default=None, examples=["specs"], description="Comma-separated extras: specs."),
    simulator: str = Query(
        default=_DEFAULT_SIMULATOR,
        description="Simulator whose model support is reported. Discover supported values from GET /simulators.",
    ),
):
    """List supported models."""
    simulator = _validate_simulator(simulator)
    includes = _parse_include(include)
    # `model_catalog_complete` tells a client whether the list above is the
    # complete set this simulator can price. BLIS resolves models only through
    # its catalog; AISim also resolves arbitrary Hugging Face models, so a
    # model absent from its list is not necessarily unsupported.
    if simulator == "blis":
        try:
            catalog = load_catalog()
            models = supported_model_ids(catalog)
            if "specs" in includes:
                return {
                    "simulator": simulator,
                    "model_catalog_complete": True,
                    "models": [catalog.specs_for(model) for model in models],
                }
        except BlisCatalogError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except BlisUnsupportedRequest as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {"simulator": simulator, "model_catalog_complete": True, "models": models}
    models = sorted(get_default_models())
    if "specs" in includes:
        return {
            "simulator": simulator,
            "model_catalog_complete": False,
            "models": [_model_specs(m) for m in models],
        }
    return {"simulator": simulator, "model_catalog_complete": False, "models": models}


def _system_entries(simulator: str, *, want_specs: bool) -> list[dict[str, Any]]:
    """Catalog entries for the requested simulator, in the /systems shape."""
    if simulator == "blis":
        return _blis_system_entries(want_specs=want_specs)

    systems = []
    for sys_id in sorted(supported_systems()):
        device_name = _DEVICE_DISPLAY_NAMES.get(sys_id)
        if device_name is None:
            # No perf-data display name -> no benchmark data; hide it.
            continue
        entry: dict[str, Any] = {
            "id": sys_id,
            "name": device_name,
        }
        if want_specs:
            try:
                spec = load_system_spec(sys_id)
                gpu = spec.get("gpu", {})
                node = spec.get("node", {})
                sm = int(gpu.get("sm_version", 0))
                sm_arch = _architecture_from_sm(sm)
                if sm_arch == "Other":
                    vendor_name = ""
                else:
                    vendor_name = "nvidia"
                entry.update({
                    "vendor": vendor_name,
                    "architecture": sm_arch,
                    "memory_bytes": int(gpu.get("mem_capacity", 0)),
                    "memory_bandwidth_bytes": int(gpu.get("mem_bw", 0)),
                    "bf16_tflops": float(gpu.get("bfloat16_tc_flops", 0)) / 1e12,
                    "tdp_watts": float(gpu.get("power", 0)),
                    "gpus_per_node": int(node.get("num_gpus_per_node", 0)),
                })
            except Exception:
                logger.warning("failed to load spec for %s", sys_id)
        systems.append(entry)
    return systems


def _architecture_from_compute_capability(value: str | None) -> str | None:
    """The architecture family a catalog chip's compute capability belongs to."""
    if not value:
        return None
    try:
        major = int(value.split(".", 1)[0])
    except ValueError:
        return None
    return _SM_ARCHITECTURE.get(major * 10)


def _node_gpu_count(system_id: str) -> int | None:
    """The node width ConfigIQ's system catalogue states, when the chip states none."""
    try:
        spec = load_system_spec(system_id)
    except Exception:
        return None
    node = spec.get("node", {}) if isinstance(spec, dict) else {}
    count = node.get("num_gpus_per_node") if isinstance(node, dict) else None
    return count if isinstance(count, int) and count > 0 else None


def _blis_system_specs(system_id: str, chip: CatalogChip) -> dict[str, Any]:
    """The chip facts the BLIS catalog states, in the /systems?include=specs shape.

    A fact the catalog does not carry is left out rather than filled from another
    source, so a client shows it as unavailable. ``gpus_per_node`` is the one
    exception by design: the chip's packaging wins where the chip states it,
    because that is a property of the part BLIS prices, and ConfigIQ's own
    system catalogue supplies it only where the chip leaves it open.
    """
    specs: dict[str, Any] = {}
    if chip.memory_gib is not None:
        specs["memory_bytes"] = round(chip.memory_gib * _GIB)
    if chip.memory_bandwidth_tbs is not None:
        specs["memory_bandwidth_bytes"] = round(chip.memory_bandwidth_tbs * _TERABYTE)
    if chip.bf16_tflops is not None:
        specs["bf16_tflops"] = chip.bf16_tflops
    # Board power is the catalog's per-GPU vendor maximum, so a chip that states
    # none reports none rather than another configuration's figure.
    if chip.tdp_watts is not None:
        specs["tdp_watts"] = chip.tdp_watts
    architecture = _architecture_from_compute_capability(chip.compute_capability)
    if architecture is not None:
        specs["architecture"] = architecture
        # A compute capability is NVIDIA's SM numbering, so a chip that states
        # one is an NVIDIA part; a chip that states none reports no vendor.
        specs["vendor"] = "nvidia"
    gpus_per_node = chip.gpus_per_node or _node_gpu_count(system_id)
    if gpus_per_node is not None:
        specs["gpus_per_node"] = gpus_per_node
    return specs


def _blis_system_entries(*, want_specs: bool) -> list[dict[str, Any]]:
    """The ConfigIQ systems whose accelerator the BLIS catalog describes.

    The system ID and display name come from ConfigIQ's own naming layer, which
    is what a client keys on. Every simulation-facing value comes from the BLIS
    catalog: a system whose accelerator the catalog does not describe is absent
    rather than reported with another simulator's hardware.
    """
    try:
        catalog = load_catalog()
    except BlisCatalogError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    systems = []
    for sys_id in sorted(supported_systems()):
        device_name = _DEVICE_DISPLAY_NAMES.get(sys_id)
        if device_name is None:
            continue
        chip = catalog.chip(sys_id)
        if chip is None:
            continue
        entry: dict[str, Any] = {
            "id": sys_id,
            "name": device_name,
        }
        if want_specs:
            entry.update(_blis_system_specs(sys_id, chip))
        systems.append(entry)
    return systems


@app.get("/systems")
def get_systems(
    include: str | None = Query(default=None, examples=["specs"], description="Comma-separated extras: specs."),
    simulator: str = Query(
        default=_DEFAULT_SIMULATOR,
        description="Simulator whose GPU system support is reported. Discover supported values from GET /simulators.",
    ),
):
    """List supported GPU systems."""
    simulator = _validate_simulator(simulator)
    includes = _parse_include(include)
    return {
        "simulator": simulator,
        "systems": _system_entries(simulator, want_specs="specs" in includes),
    }


@app.get("/networks")
def get_networks(
    simulator: str = Query(
        default=_DEFAULT_SIMULATOR,
        description="Simulator whose inter-node fabrics are reported. Discover supported values from GET /simulators.",
    ),
):
    """List network fabrics available to the requested simulator.

    A simulator that does not model a network fabric reports an empty list
    rather than another simulator's fabrics.
    """
    simulator = _validate_simulator(simulator)
    entry = _simulator_entry(simulator)
    if not entry.get("networks"):
        return {"simulator": simulator, "networks": [], "default_network": None}
    try:
        catalog = load_catalog()
    except BlisCatalogError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    networks = list(catalog.fabrics)
    default_network = entry.get("default_network")
    if not isinstance(default_network, str) or default_network not in networks:
        default_network = None
    return {"simulator": simulator, "networks": networks, "default_network": default_network}



@app.get("/metrics")
def get_metrics(request: Request):
    """Expose metrics in Prometheus or OTLP JSON format via content negotiation.

    - Accept: application/json → OTLP JSON (for pmdaopentelemetry and similar)
    - anything else (default)  → Prometheus/OpenMetrics text
    """
    if not _OBS:
        raise HTTPException(
            status_code=503,
            detail="Metrics unavailable (install with: pip install '.[otel]')",
        )
    return observability.metrics_response(request.headers.get("accept", "text/plain"))


# ─── Deployment artifacts ───────────────────────────────────────────────────

def _deploy_target(target_id: str) -> DeployTarget:
    """The requested target, or an explicit refusal that says what is available."""
    target = DEPLOY_TARGETS.get(target_id)
    if target is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"unknown deployment target {target_id!r}; "
                f"choose one of {', '.join(sorted(DEPLOY_TARGETS))}"
            ),
        )
    reason = target.unavailable_reason()
    if reason is not None:
        raise HTTPException(
            status_code=503,
            detail=f"deployment target {target_id!r} is unavailable in this deployment: {reason}",
        )
    return target


@app.get("/deploy/targets")
def get_deploy_targets():
    """List the deployment targets this service can render, with their pins.

    Availability is reported per target so a client can disable one instead of
    discovering the gap after a render request. A target is unavailable when the
    inputs its render gate needs (the pinned source tree, or kustomize itself)
    are absent from this deployment.
    """
    return DeployTargetsResponse(
        targets=[DeployTargetInfo(**target.as_dict()) for target in DEPLOY_TARGETS.values()]
    )


def _deploy_zip(artifact: DeployArtifact, target: DeployTarget) -> Response:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for item in artifact.files:
            info = zipfile.ZipInfo(item.path)
            # Preserve the executable bit so the bundled scripts run after an
            # unzip without a chmod.
            info.external_attr = (item.mode & 0xFFFF) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, item.contents)
    filename = f"configiq-{target.id}-{artifact.engine.mode}.zip"
    return Response(
        content=buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/deploy", response_model=None)
def post_deploy(
    req: DeployRequest,
    format: Literal["json", "zip"] = Query(
        default="json",
        description=(
            "`json` returns the bundle as a file list; `zip` returns the same files "
            "as an archive with executable modes preserved."
        ),
    ),
):
    """Render a deployable artifact from an already-evaluated engine section.

    The service does not size anything here. The caller passes the `engine`
    section a prediction or recommendation returned with `include=engine`, and
    the artifact is rendered from exactly those limits. A target that cannot
    reproduce a limit the run evaluated is refused rather than defaulted, so a
    render either matches the measured configuration or fails explicitly.
    """
    target = _deploy_target(req.target)
    unused = [
        name
        for name, value in (
            ("model", req.model),
            ("startup_probe_seconds", req.startup_probe_seconds),
            ("node_selector", req.node_selector),
            ("cpu_cores", req.cpu_cores),
            ("memory_gib", req.memory_gib),
        )
        if value is not None
    ]
    if target.kind != "llminferenceservice" and unused:
        raise HTTPException(
            status_code=422,
            detail=(
                f"target {target.id!r} renders its own pod template, so it does not "
                f"accept {', '.join(unused)}. Send those fields to a target that "
                "renders the serving resource, or apply your own placement to the "
                "artifact's output."
            ),
        )
    try:
        manifest = None
        if target.kind == "llminferenceservice":
            files, checks, warnings, manifest = render_llmisvc_artifact(req, target)
        else:
            files, checks, warnings = render_deploy_artifact(req, target)
    except DeployUnsupportedRequest as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except DeployRenderError as exc:
        logger.exception("deploy render gate failed for target %s", target.id)
        raise HTTPException(
            status_code=500,
            detail=f"the render gate rejected the artifact for {target.id!r}: {exc}",
        ) from exc
    except Exception as exc:
        # An evaluated candidate the generator refuses (an unaligned token
        # budget, an unsupported topology) is the caller's to fix, not a crash.
        if type(exc).__name__ in {"SweeperCandidateError", "GeneratorRequestError"}:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise

    artifact = DeployArtifact(
        target=target.id,
        artifact_schema_version=target.as_dict()["artifact_schema_version"],
        engine=req.engine,
        pins=dict(target.pins),
        checks=checks,
        warnings=warnings,
        files=files,
        manifest=manifest,
    )
    if format == "zip":
        return _deploy_zip(artifact, target)
    return artifact


# ─── MCP ─────────────────────────────────────────────────────────────────────

# Expose the API as MCP tools if the optional extra is present. Mounted after
# every route: fastapi-mcp snapshots the routes when the server is built, so a
# route declared below this block would not become a tool.
_MCP_SERVER = None
if _MCP:
    _MCP_SERVER = mcp_support.mount(app, name="aisimulators",
                                    description="GPU recommendation and performance estimation for LLM inference")
else:
    logger.info("MCP server unavailable (install with: pip install '.[mcp]')")


# ─── Entrypoint ──────────────────────────────────────────────────────────────

def parse(args):
    parser = argparse.ArgumentParser()
    parser.add_argument("--server_name", type=str, default="127.0.0.1")
    parser.add_argument("--server_port", type=int, default=7860)
    return parser.parse_args(args=args)


if __name__ == "__main__":
    args = parse(sys.argv[1:])
    uvicorn.run(app, host=args.server_name, port=args.server_port)
