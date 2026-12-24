# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Lower an evaluated engine section into the generator's candidate contract.

The generator consumes a Sweeper candidate: a flat mapping of the topology and
serving limits a run was evaluated with. This module builds that mapping from
:class:`EngineSection` without re-deriving anything, and refuses a deployment
when a limit the target must render cannot be stated.
"""

from __future__ import annotations

import re
from typing import Any

from configiq.engine import EngineField, EngineRole, EngineSection

from .catalog import DeployTarget


class DeployUnsupportedRequest(ValueError):
    """The request cannot produce an artifact that matches the evaluated run."""


#: Limits every v1 target renders into the model server's startup arguments.
#: A value nobody can state would be replaced by a backend default at startup,
#: so the artifact would run a different configuration than the one predicted.
REQUIRED_ROLE_FIELDS: tuple[str, ...] = (
    "replicas",
    "tensor_parallel_size",
    "pipeline_parallel_size",
    "data_parallel_size",
    "moe_tensor_parallel_size",
    "moe_expert_parallel_size",
    "max_model_len",
    "max_num_seqs",
    "max_num_batched_tokens",
    "block_size",
    "gpu_memory_utilization",
    "enable_prefix_caching",
)

#: Limits this contract reports but the pinned generators do not render into a
#: model server's argv. A value the run evaluated cannot be reproduced by a
#: deployment, so a target that would have to is refused rather than silently
#: letting the backend derive its own.
UNRENDERED_ROLE_FIELDS: tuple[str, ...] = (
    "enable_chunked_prefill",
    "kv_cache_dtype",
    "quantization",
)

_TOPOLOGY_KEYS = {
    "tensor_parallel_size": "tp",
    "pipeline_parallel_size": "pp",
    "data_parallel_size": "attention_dp",
    "moe_tensor_parallel_size": "moe_tp",
    "moe_expert_parallel_size": "moe_ep",
    "context_parallel_size": "cp",
    "decode_context_parallel_size": "dcp",
}

_SERVING_KEYS = {
    "max_num_seqs": "max_num_seqs",
    "max_num_batched_tokens": "max_num_batched_tokens",
    "block_size": "block_size",
    "gpu_memory_utilization": "gpu_memory_utilization",
    "enable_prefix_caching": "enable_prefix_caching",
}


#: Limits a target can leave out so the pinned engine applies its documented
#: default. Every other required limit must carry a value: the generator would
#: otherwise substitute a default the evaluated run did not use.
_OMITTABLE_FIELDS = frozenset({
    "context_parallel_size",
    "decode_context_parallel_size",
    "max_model_len",
    "block_size",
    "gpu_memory_utilization",
    "enable_prefix_caching",
})

#: Sentinel for a limit the artifact leaves to the pinned engine.
_OMIT = object()


def _omits_backend_default(field: EngineField) -> bool:
    return field.source == "backend-default" and field.value is None


def _stated(field: EngineField, name: str) -> bool:
    if field.source == "not-modeled":
        return False
    if _omits_backend_default(field):
        return name in _OMITTABLE_FIELDS
    return field.value is not None


def _missing(role_name: str, role: EngineRole) -> list[str]:
    return [
        f"{role_name}.{name}"
        for name in REQUIRED_ROLE_FIELDS
        if not _stated(getattr(role, name), name)
    ]


def _lowered_serving_value(field_name: str, field: EngineField) -> Any:
    """The candidate value a target renders, or ``_OMIT`` to keep the default.

    A ``backend-default`` with no value is not a value this service may invent:
    it means the pinned engine applies its documented default. Leaving the key
    out lets the generator do that. Prefix caching is the exception because the
    generator renders it only as a negation, so passing nothing would disable
    it instead of preserving the engine's default.
    """
    if _omits_backend_default(field):
        return True if field_name == "enable_prefix_caching" else _OMIT
    if field.value is None:
        return _OMIT
    return field.value


#: Settings the section states outside a role's limits. A passthrough flag that
#: names one restates the contract itself, so it is refused everywhere rather
#: than only on targets that happen to render the flag.
_CONTRACT_FLAGS = frozenset({"model", "served_model_name"})


def flag_name(token: str) -> str | None:
    """The setting a ``--flag`` or ``--flag=value`` token names, spelled as a field.

    ``--no-x`` names the same setting as ``--x``, and engines accept ``_`` for
    ``-``, so both spellings of one setting compare equal.
    """
    if not token.startswith("--"):
        return None
    name = token[2:].split("=", 1)[0].replace("-", "_")
    return name.removeprefix("no_")


def _passthrough_conflicts(role_name: str, role: EngineRole) -> list[str]:
    """Passthrough flags that restate a value this section already states.

    A short alias such as ``-tp`` is refused outright: which setting it names
    belongs to the engine's parser, so it cannot be compared with the limits.

    Model identity is refused on every target. The section names the model and
    the served name, so whether a target spells the value as a flag or as a
    positional argument cannot make a second spelling of it acceptable.
    """
    limits = {
        name
        for name in EngineRole.model_fields
        if name not in ("extra_args", "env")
        and getattr(getattr(role, name, None), "value", None) is not None
    } | _CONTRACT_FLAGS
    short = [
        f"{role_name}: {token} is a short alias; spell it as its --long flag"
        for token in role.extra_args
        if re.fullmatch(r"-[A-Za-z][\w-]*(=.*)?", token)
    ]
    return short + [
        f"{role_name}: {token.split('=', 1)[0]} restates {name}"
        + (
            " (the section names the model, so model identity is not a passthrough setting)"
            if name in _CONTRACT_FLAGS
            else ""
        )
        for token in role.extra_args
        if (name := flag_name(token)) in limits
    ]


def roles_for_mode(engine: EngineSection) -> dict[str, EngineRole]:
    if engine.mode == "agg":
        if engine.agg is None:
            raise DeployUnsupportedRequest(
                "the engine section reports an aggregated deployment but carries no 'agg' limits"
            )
        return {"agg": engine.agg}
    missing = [name for name in ("prefill", "decode") if getattr(engine, name) is None]
    if missing:
        raise DeployUnsupportedRequest(
            "the engine section reports a disaggregated deployment but carries no "
            + " or ".join(f"'{name}'" for name in missing)
            + " limits"
        )
    return {"prefill": engine.prefill, "decode": engine.decode}  # type: ignore[dict-item]


def validate(engine: EngineSection, target: DeployTarget, *, allow_version_mismatch: bool) -> None:
    """Refuse an engine section this target cannot reproduce."""
    if engine.mode not in target.modes:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} does not render {engine.mode!r} deployments; "
            f"it renders {', '.join(target.modes)}"
        )
    if engine.backend not in target.backends:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} renders {', '.join(target.backends)} deployments, "
            f"not {engine.backend!r}"
        )
    missing = [
        item
        for role_name, role in roles_for_mode(engine).items()
        for item in _missing(role_name, role)
    ]
    if missing:
        raise DeployUnsupportedRequest(
            "the evaluated run does not state every limit this target renders: "
            + ", ".join(missing)
            + ". Re-run the prediction with a simulator that evaluates these limits "
            "before deploying."
        )
    conflicts = [
        item
        for role_name, role in roles_for_mode(engine).items()
        for item in _passthrough_conflicts(role_name, role)
    ]
    if conflicts:
        raise DeployUnsupportedRequest(
            "extra_args may not restate a value the engine section states: "
            + "; ".join(conflicts)
            + ". Set it in the engine section rather than repeating it as a flag."
        )
    unrenderable = [
        f"{role_name}.{name}={getattr(role, name).value!r}"
        for role_name, role in roles_for_mode(engine).items()
        for name in UNRENDERED_ROLE_FIELDS
        if getattr(role, name).source == "evaluated"
    ]
    if unrenderable:
        raise DeployUnsupportedRequest(
            "the evaluated run states " + ", ".join(unrenderable) + ", which target "
            f"{target.id!r} cannot render: its pinned generator emits only the limits it "
            "models, so the deployed server would apply its own defaults instead. Re-run "
            "the prediction without those overrides, or predict with the precision the "
            "checkpoint declares."
        )
    if (
        engine.backend_version is not None
        and engine.backend_version not in target.engine_versions
        and not allow_version_mismatch
    ):
        raise DeployUnsupportedRequest(
            f"the evaluated run used {engine.backend} {engine.backend_version}, but target "
            f"{target.id!r} pins {engine.backend} {', '.join(target.engine_versions)}. "
            "Rendering evaluated limits against a different engine release can produce "
            "flags that release does not accept. Predict on a release the target pins "
            "when the simulator offers one. Otherwise, set `allow_engine_version_mismatch=true` "
            "to render the evaluated limits against the pinned image. To use a runtime you "
            "have verified instead, also pass `image`."
        )


def candidate_config(
    engine: EngineSection,
    *,
    system: str,
    concurrency: int | None,
) -> dict[str, Any]:
    """The Sweeper candidate config the evaluated section describes.

    Every value below is copied from the engine section. ``from_sweeper_candidate``
    treats this mapping as the evaluated candidate, so an invented value here
    would be rendered as if the simulator had measured it.
    """
    if engine.backend_version is None:
        raise DeployUnsupportedRequest(
            "the engine section does not state a backend version, so the startup "
            "arguments cannot be pinned to a release"
        )
    roles = roles_for_mode(engine)
    config: dict[str, Any] = {
        "deployment_mode": engine.mode,
        "model_name": engine.model,
        "backend": engine.backend,
        "backend_version": engine.backend_version,
        "hardware_sku": system,
    }
    for role_name, role in roles.items():
        prefix = "" if role_name == "agg" else f"{role_name}_"
        for field_name, key in _TOPOLOGY_KEYS.items():
            field = getattr(role, field_name)
            if _stated(field, field_name) and field.value is not None:
                config[f"{prefix}{key}"] = field.value
        for field_name, key in _SERVING_KEYS.items():
            value = _lowered_serving_value(field_name, getattr(role, field_name))
            if value is not _OMIT:
                config[f"{role_name}_{key}"] = value
        config["replicas" if role_name == "agg" else f"{role_name}_replicas"] = role.replicas.value
        context_key = "context_length" if role_name == "agg" else f"{role_name}_context_length"
        context_length = _lowered_serving_value("max_model_len", role.max_model_len)
        if context_length is not _OMIT:
            config[context_key] = context_length
    if engine.mode == "disagg":
        served_contexts = [
            role.max_model_len.value
            for role in roles.values()
            if role.max_model_len.value is not None
        ]
        if served_contexts:
            config["context_length"] = max(int(value) for value in served_contexts)
    if concurrency is not None:
        config["concurrency"] = concurrency
    else:
        # The run's own batch ceiling is the concurrency it can hold; a
        # disaggregated deployment is bound by the decode pool.
        limiting = roles["decode"] if "decode" in roles else roles["agg"]
        config["concurrency"] = int(limiting.max_num_seqs.value) * int(limiting.replicas.value)
    return config
