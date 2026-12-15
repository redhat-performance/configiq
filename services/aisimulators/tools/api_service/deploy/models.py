# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Request and response contract for the deployment endpoints."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from ..engine_models import EngineSection

#: RFC 1123 label: what Kubernetes accepts for a namespace, and what is safe to
#: interpolate unquoted into the generated shell scripts.
_DNS_LABEL = r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$"
#: An image reference — registry path, tag, or digest — with no shell
#: metacharacters, so it cannot break out of the quoted script arguments.
_IMAGE_REFERENCE = r"^[A-Za-z0-9][A-Za-z0-9._:/@-]*$"
#: A model location the serving runtime can resolve. The scheme is part of the
#: contract: it decides whether the target mounts a claim or copies an object,
#: and only a target that advertises the scheme may render the uri.
_MODEL_URI = r"^(?:pvc|oci|s3|hf)://[^\s'\"]+$"


class ModelSourceInfo(BaseModel):
    """One model-source scheme a target accepts, and how it is acquired.

    ``acquisition`` is what the runtime does with the uri, not a preference:
    ``mount`` means the storage is attached and read in place, ``copy`` means
    the object is copied into the pod's model directory at startup. It decides
    whether a startup can be bounded by the weight size and whether the source
    has to be reachable from the cluster at pod start.

    ``verifiable`` answers one narrower question: can a cluster-side preflight
    confirm the source resolves? It is true only for a claim, whose existence
    the API can read. It never means the contents were checked. A source that
    cannot be confirmed is reported as declared or unknown, never as present.
    """

    id: Literal["pvc", "oci", "s3", "hf"]
    acquisition: Literal["mount", "copy"]
    verifiable: bool
    description: str


class DeployTargetRequirement(BaseModel):
    """One API a target needs present in the cluster it deploys to.

    The client checks these by discovery rather than by product identity: a
    group, version, and resource either resolve for the current user or they do
    not. Nothing here names a distribution or a release.
    """

    group: str
    version: str
    resource: str
    purpose: str


class ModelSpec(BaseModel):
    """Where the deployed service reads its model from, and how large it is.

    The uri is a deployment input, not a sizing input: the evaluated engine
    section already states the model, and this states the location that serves
    it. ``weight_bytes`` comes from the memory estimate the caller already has;
    it is used only to bound startup, never to size the deployment.
    """

    uri: str = Field(
        pattern=_MODEL_URI,
        description=(
            "Model location the runtime resolves: `pvc://<claim>/<path>`, "
            "`oci://<image>`, `s3://<bucket>/<prefix>`, or `hf://<org>/<model>`. "
            "The scheme must be one the target reports in `model_sources`."
        ),
    )
    weight_bytes: int | None = Field(
        default=None,
        ge=1,
        description=(
            "Model weight size from the memory estimate. It bounds the startup "
            "probe; when it is omitted the target renders no startup probe and "
            "reports that the startup is unbounded instead of inventing a budget."
        ),
    )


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
    model: ModelSpec | None = Field(
        default=None,
        description=(
            "Where the deployed service reads the model. Required by targets that "
            "create a serving resource from a model location; refused by targets "
            "that resolve the model from the evaluated engine section."
        ),
    )
    startup_probe_seconds: int | None = Field(
        default=None,
        ge=10,
        le=3600,
        description=(
            "Caller-supplied startup budget. Overrides the target's derived budget "
            "and is recorded in the artifact provenance as caller-supplied."
        ),
    )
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
    node_selector: dict[str, str] | None = Field(
        default=None,
        description=(
            "Node labels every model-server pod must match. Rendered verbatim on "
            "each pool: it is a deployment assumption, so pinning the GPU model the "
            "run was evaluated on is the caller's statement, not something this "
            "service derives."
        ),
    )
    cpu_cores: float | None = Field(
        default=None,
        gt=0,
        le=512,
        description=(
            "CPU cores requested and limited for each model-server replica, in "
            "cores. A deployment assumption, not a simulator estimate."
        ),
    )
    memory_gib: int | None = Field(
        default=None,
        ge=1,
        le=8192,
        description=(
            "Host memory in GiB requested and limited for each model-server "
            "replica. This is not GPU memory."
        ),
    )

    @field_validator("node_selector")
    @classmethod
    def _reject_unusable_selector(cls, value: dict[str, str] | None) -> dict[str, str] | None:
        """An empty selector means "any node", so it carries nothing to render.

        A label with an empty value is valid: it matches nodes that carry the
        label with no value, which is a constraint the caller may mean. Only an
        unnamed label is unusable.
        """
        if not value:
            return None
        for key, item in value.items():
            if not key.strip():
                raise ValueError("node selector labels must be non-empty")
            if "\n" in key or "\n" in item:
                raise ValueError("node selector labels and values must be single-line")
        return value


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
    requires: list[DeployTargetRequirement] = Field(
        default_factory=list,
        description=(
            "APIs the target needs in the deploy cluster. A client checks each by "
            "discovery; an unresolvable one makes the target unavailable there."
        ),
    )
    model_sources: list[ModelSourceInfo] = Field(
        default_factory=list,
        description=(
            "Model-source schemes the target accepts, with the acquisition class "
            "and whether a cluster-side preflight can confirm the source."
        ),
    )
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
    manifest: dict[str, Any] | None = Field(
        default=None,
        description=(
            "The single Kubernetes object the artifact creates, when the target "
            "renders one. A client applies this value; it never parses a file to "
            "reconstruct the object, so the two cannot drift."
        ),
    )
