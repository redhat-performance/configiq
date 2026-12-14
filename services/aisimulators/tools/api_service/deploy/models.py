# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Request and response contract for the deployment endpoints."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from ..engine_models import EngineSection

#: RFC 1123 label: what Kubernetes accepts for a namespace, and what is safe to
#: interpolate unquoted into the generated shell scripts.
_DNS_LABEL = r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$"
#: An image reference — registry path, tag, or digest — with no shell
#: metacharacters, so it cannot break out of the quoted script arguments.
_IMAGE_REFERENCE = r"^[A-Za-z0-9][A-Za-z0-9._:/@-]*$"


class DeployRequest(BaseModel):
    """One deployment, rendered from limits the simulator already evaluated.

    The request carries no sizing intent: the caller passes the ``engine``
    section a prediction returned with ``include=engine``, and the service
    renders exactly those values. Anything the target must render but the
    engine section cannot state is refused instead of defaulted.

    ``image`` and ``allow_engine_version_mismatch`` are the only ways to depart
    from the catalog's pinned image. A mismatch is recorded in the artifact
    provenance and printed by ``preflight.sh``, so a deployment that runs a
    different engine release than the one that was predicted is visible rather
    than silent.
    """

    target: str = Field(description="Deployment target id from GET /deploy/targets.")
    engine: EngineSection
    system: str = Field(description="Hardware SKU the evaluated run used, e.g. h200_sxm.")
    served_model_name: str | None = Field(
        default=None,
        description="Name the OpenAI-compatible endpoint serves. Defaults to the model path.",
    )
    model_config_data: dict[str, Any] | None = Field(
        default=None,
        description=(
            "The model's config.json, when the model is not resolvable from this "
            "deployment. The same value the prediction was given."
        ),
    )
    isl: int = Field(
        ge=1,
        description="Input tokens per request the evaluation used; the generator states it in the artifact.",
    )
    osl: int = Field(
        ge=1,
        description="Output tokens per request the evaluation used.",
    )
    concurrency: int | None = Field(default=None, ge=1, description="Serving concurrency the run targeted.")
    namespace: str = Field(
        default="configiq", min_length=1, max_length=63, pattern=_DNS_LABEL
    )
    name_prefix: str | None = Field(default=None, max_length=40, pattern=_DNS_LABEL)
    image: str | None = Field(
        default=None,
        pattern=_IMAGE_REFERENCE,
        description="Model-server image override. Defaults to the target's pinned image.",
    )
    allow_engine_version_mismatch: bool = Field(
        default=False,
        description=(
            "Render even when the target's pinned image runs a different engine "
            "release than the evaluated one. The mismatch is recorded in the "
            "artifact provenance and checked by preflight.sh."
        ),
    )


class ModelInfo(BaseModel):
    """Architecture facts for one model, resolved from its evaluated config.

    The section is returned beside a recommendation or prediction only when the
    request asked for ``include=model_info``. It is not a sizing input: the
    caller still deploys the engine section it evaluated, with the same tensor
    parallelism.

    ``available`` is the answer to "could these facts be established", not a
    default. When it is false, ``is_moe`` and ``architecture`` stay null and
    ``reason`` explains why, so an unresolvable model is never reported as
    dense.

    The facts are classified once, before evaluation, from a config this request
    can pin: a supplied ``model_config_data`` or a model id whose config ships
    inside the service image. An id whose config would be fetched at evaluation
    time, and a local checkpoint directory whose files can change, report
    unavailable rather than resolving the config a second time and claiming the
    two are the same. On a simulator that prices its own catalog graph, a
    supplied config is not its input, so the facts are unavailable there too.
    """

    model: str = Field(description="The model id the run evaluated.")
    available: bool = Field(
        description=(
            "True when the model config resolved to an architecture. False "
            "means the facts are unknown and must not be treated as dense."
        )
    )
    is_moe: bool | None = Field(
        default=None,
        description=(
            "True when expert layers exist, so expert tensor/expert parallelism "
            "apply. False means those limits are inapplicable and must not be "
            "mapped. Null when the facts are unavailable. Resolved from model "
            "config, never a model-name guess."
        ),
    )
    architecture: str | None = Field(
        default=None, description="Architecture the resolved config states."
    )
    source: Literal["resolved", "supplied-config"] | None = Field(
        default=None,
        description=(
            "Where the config came from: `resolved` for a config that ships "
            "inside the service image (a bundled model id), `supplied-config` "
            "for the caller's `model_config_data`. Null when the facts are "
            "unavailable."
        ),
    )
    reason: str | None = Field(
        default=None,
        description="Why the facts are unavailable, when `available` is false.",
    )


class DeployTargetInfo(BaseModel):
    """One entry in the target catalog."""

    id: str
    name: str
    description: str
    kind: str
    modes: list[str]
    backends: list[str]
    engine_versions: list[str]
    pins: dict[str, str]
    available: bool
    unavailable_reason: str | None = None
    artifact_schema_version: str
    experimental: bool = True
    is_default: bool = Field(
        default=False,
        description=(
            "True for the target a client uses when it has no saved choice. "
            "Clients must read this flag instead of inferring a default from "
            "catalog order. A default the deployment reports `available: false` "
            "is not usable, so a client falls back to the first available target."
        ),
    )


class DeployTargetsResponse(BaseModel):
    targets: list[DeployTargetInfo]


class DeployFile(BaseModel):
    path: str
    contents: str
    #: POSIX mode; scripts are 0o755 so a zip extract keeps them runnable.
    mode: int = 0o644


class DeployCheck(BaseModel):
    """One assertion the render gate ran against the assembled artifact."""

    id: str
    status: Literal["passed", "skipped", "failed"]
    detail: str


class DeployArtifact(BaseModel):
    target: str
    artifact_schema_version: str
    engine: EngineSection
    pins: dict[str, str]
    checks: list[DeployCheck]
    warnings: list[str] = Field(default_factory=list)
    files: list[DeployFile]
