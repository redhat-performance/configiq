# SPDX-License-Identifier: Apache-2.0

"""The shapes the API returns, stated once so `/openapi.json` is the contract.

Each response is validated against these before it leaves the service, and
`tests/unit/test_contract.py` fails if the code returns a field that is not
declared here, so the document cannot drift from the behaviour.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from .errors import STATUS

ErrorCode = Literal[tuple(STATUS)]  # type: ignore[valid-type]
Decision = Literal["compatible", "compatible_with_warnings", "unsupported", "incompatible", "indeterminate"]


class Error(BaseModel):
    code: ErrorCode = Field(description="Stable. Clients act on this, never on the message.")
    message: str = Field(description="For a person. Not a contract.")
    details: dict[str, Any] | None = Field(default=None, description="Present for `blocked`: `reasons`, a list of messages.")


class Availability(BaseModel):
    available: bool
    reason: str | None = Field(description="Why not, when unavailable. Null when available.")


class ServiceInfo(BaseModel):
    name: str
    version: str


class AdapterInfo(BaseModel):
    version: str = Field(description="The pinned hardware adapter release.")
    snapshotApiVersion: str = Field(description="The only hardware snapshot format this service reads.")


class CatalogInput(BaseModel):
    revision: str | None = Field(description="Playbooks source revision the catalog was built from.")
    dirty: bool | None
    schemaVersion: int
    entries: int


class SnapshotInput(BaseModel):
    revision: str = Field(description="The snapshot's own digest.")
    capturedAt: str
    platform: str | None = Field(description="The platform release the snapshot reports.")


class Inputs(BaseModel):
    catalog: CatalogInput | None
    snapshot: SnapshotInput | None


class DeployableTarget(BaseModel):
    platform: str
    version: str


class Capabilities(BaseModel):
    service: ServiceInfo
    adapter: AdapterInfo
    inputs: Inputs
    catalog: Availability = Field(description="Browsing the published catalog without a cluster.")
    match: Availability = Field(description="Matching recipes to approved hardware. Needs a catalog and a snapshot.")
    liveReview: Availability = Field(description="Reviewing a deployment against live cluster state.")
    render: Availability = Field(
        description="Rendering a deployment artifact from an evaluated engine section: `GET /deploy/targets` and "
        "`POST /deploy`. Individual targets can still be unavailable; `/deploy/targets` says which."
    )
    deployableTargets: list[DeployableTarget] = Field(
        description="Platform releases a recipe can be reviewed for. Others are shown but never offered as deployable."
    )


class ModelCard(BaseModel):
    id: str
    name: str
    family: str
    hub: str | None = Field(description="Hugging Face repository, when the catalog records one.")
    recipes: int
    runs: int
    precision: list[str]
    hardware: list[str]


class HardwareClass(BaseModel):
    name: str = Field(description="The approved hardware class, as `nodeType`.")
    product: str
    gpus: int = Field(description="GPUs per node.")
    nodes: int


class Options(BaseModel):
    cards: list[ModelCard]
    revision: str = Field(description="Names the catalog, snapshot and projects. Send it back with every selection.")
    capturedAt: str
    platform: str | None
    liveReview: bool
    project: str | None = Field(description="The default project, when live review is configured.")
    projects: list[str]
    labels: list[str] = Field(description="Node labels the snapshot captured, usable in placement constraints.")
    models: list[str]
    classes: list[HardwareClass]


class Reason(BaseModel):
    role: str
    code: str
    message: str


class DeploymentFields(BaseModel):
    name: str
    uri: str
    displayName: str
    description: str


class SweepPoint(BaseModel):
    concurrency: int
    throughput: float | None
    ttft: float | None
    itl: float | None
    failed: float | None


class Benchmark(BaseModel):
    profile: str | None
    harness: str
    completeness: str
    tested: str = Field(description="The platform the run was measured on, which may differ from the cluster's.")
    path: str | None
    sweep: list[SweepPoint]
    run: str
    hardware: str
    attribution: str = Field(description="Where the run came from and whether its configuration was proven the same.")
    throughput: float | None
    ttft: float | None
    itl: float | None
    concurrency: float | None


class Recipe(BaseModel):
    entryId: str
    newer: bool = Field(description="The recipe targets a newer release than the cluster's.")
    sourceSha: str | None
    path: str | None
    precision: str | None
    model: str
    recipe: str
    checkpoint: str
    platform: str
    maturity: str
    scope: str
    decision: Decision
    suggested: bool = Field(description="The adapter ranks this recipe as a fit for the class.")
    deployable: bool = Field(description="Offered for review: suggested, on a deployable target, with live review on.")
    reasons: list[Reason]
    configuration: str
    servingArgs: str
    sourceManifest: str | None = Field(
        description="The verified manifest as published, before any adaptation. Null when it cannot be verified "
        "or names a private pre-release image."
    )
    defaults: DeploymentFields | None
    notes: str
    benchmarks: list[Benchmark]


class ManifestAvailability(BaseModel):
    available: bool = Field(description="The catalog holds a verified manifest for this recipe that can be downloaded.")
    reason: str | None = Field(description="Why not, when it cannot be. Null when available.")


class CatalogRecipe(BaseModel):
    """A recipe as published. No compatibility claim: there is no hardware to be compatible with."""

    entryId: str
    sourceSha: str | None
    path: str | None
    precision: str | None
    model: str
    recipe: str
    checkpoint: str
    platform: str
    gpu: str | None = Field(description="The accelerator model the recipe was written for.")
    maturity: str
    scope: str
    configuration: str
    servingArgs: str
    notes: str
    benchmarks: list[Benchmark]
    manifest: ManifestAvailability


class CatalogBrowse(BaseModel):
    revision: str | None = Field(description="The Playbooks source revision the catalog was built from.")
    cards: list[ModelCard] = Field(description="Models that have a recipe after `gpu` and `platform` are applied.")
    gpus: list[str] = Field(description="Every accelerator model in the catalog, so a reader can switch to another.")
    platforms: list[str] = Field(description="Every platform release in the catalog, as `stack version`.")
    recipes: list[CatalogRecipe] | None = Field(
        description="The named model's recipes after `gpu` and `platform` are applied. Null when no model was named."
    )


class Fact(BaseModel):
    id: str
    label: str
    value: str
    severity: Literal["info", "attention"] = Field(description="`attention`: the reviewer must do or check something.")
    explanation: str | None


class Check(BaseModel):
    id: str
    status: Literal["passed", "skipped"]
    detail: str


class CatalogProvenance(BaseModel):
    revision: str | None
    digest: str


class SnapshotProvenance(BaseModel):
    revision: str
    capturedAt: str


class Provenance(BaseModel):
    catalog: CatalogProvenance
    snapshot: SnapshotProvenance
    adapter: str
    evaluatedRevision: str = Field(description="The hardware approval the adapter evaluated.")
    revision: str


class Review(BaseModel):
    source: Literal["recipe"]
    manifest: dict[str, Any] = Field(description="The manifest to apply, exactly as the adapter produced it.")
    yaml: str
    digest: str = Field(description="Of the manifest.")
    reviewDigest: str = Field(
        description="Of everything the reviewer sees. Send it back as `expectedReviewDigest` to be refused "
        "with `review_changed` if any of it changed."
    )
    facts: list[Fact]
    checks: list[Check]
    warnings: list[str]
    changes: str
    provenance: Provenance
