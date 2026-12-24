# SPDX-License-Identifier: Apache-2.0

"""aimanifests REST API.

Matches published recipes to approved hardware and returns manifests to review.
The service has no write access to any cluster: it renders, and the dashboard
applies a reviewed manifest as the signed-in user. See the README for the routes,
the review object and the error codes, and /openapi.json for the full contract.

Each thing the service can do is a capability that is either available or
unavailable with a reason, and a route for an unavailable capability is not
registered.
"""

from __future__ import annotations

import gzip
import json
import logging
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import FastAPI, Query, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from . import VERSION, hardware
from .catalog import Catalog
from .deploy import routes as deploy_routes
from .errors import ManifestsError
from .limits import BodyLimit
from .recipes import Recipes
from .schemas import Capabilities, CatalogBrowse, Error, Options, Recipe, Review
from .settings import Settings

try:  # Optional observability from the shared package (configiq[otel]).
    from configiq import observability

    _OBS = True
except ImportError:
    _OBS = False

logger = logging.getLogger(__name__)

SERVICE_NAME = "aimanifests"
CATALOG_SCHEMA_VERSION = 2
MAX_BODY_BYTES = 32 * 1024
REVISION_PATTERN = r"^sha256:[0-9a-f]{64}$"

# Release families a caller may ask to see beyond the installed one.
Include = Annotated[list[Literal["older", "newer"]], Query()]


def _version() -> str:
    return VERSION


# -- request and response models ---------------------------------------------------


class Selection(BaseModel):
    """A model, approved hardware and a project, pinned to the revision the page read."""

    model_config = ConfigDict(extra="forbid")

    model: str = Field(min_length=1, max_length=200)
    project: str = Field(max_length=63)
    nodeType: str = Field(min_length=1, max_length=63)
    placement: str = Field(max_length=16384)
    revision: str = Field(pattern=REVISION_PATTERN)

    def as_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude={"entryId", "edits", "expectedReviewDigest"}, exclude_none=True)


class Edits(BaseModel):
    """The only fields a reviewer may change."""

    model_config = ConfigDict(extra="forbid")

    name: str
    uri: str
    displayName: str
    description: str


class ReviewRequest(Selection):
    entryId: str = Field(min_length=1, max_length=512)
    edits: Edits | None = None
    expectedReviewDigest: str | None = Field(default=None, pattern=REVISION_PATTERN)


# -- what this instance can do ------------------------------------------------------


@dataclass
class State:
    settings: Settings
    catalog: dict[str, Any] | None = None
    catalog_reason: str | None = None
    recipes: Recipes | None = None
    match_reason: str | None = None
    live_reason: str | None = None
    render_reason: str | None = None


def load_catalog(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    """The published catalog, or the reason it cannot be used. Never a guess."""
    try:
        raw = path.read_bytes()
    except OSError as exc:
        return None, f"No recipe catalog could be read from {path} ({exc.strerror or type(exc).__name__})."
    try:
        catalog = json.loads(gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw)
    except (OSError, ValueError, EOFError, zlib.error):
        return None, f"The recipe catalog at {path} is not valid JSON."
    if not isinstance(catalog, dict) or not isinstance(catalog.get("entries"), list) or not catalog["entries"]:
        return None, "The recipe catalog has no entries."
    if "build" in catalog and not isinstance(catalog["build"], dict):
        return None, "The recipe catalog's build record is not an object."
    if catalog.get("schema_version") != CATALOG_SCHEMA_VERSION:
        return None, (
            f"The recipe catalog is schema version {catalog.get('schema_version')!r}, "
            f"and this service reads version {CATALOG_SCHEMA_VERSION}."
        )
    return catalog, None


def build_state(settings: Settings) -> State:
    state = State(settings=settings, render_reason=deploy_routes.unavailable_reason())
    state.catalog, state.catalog_reason = load_catalog(settings.catalog_path)
    if settings.problems:
        state.match_reason = " ".join(settings.problems)
    elif state.catalog is None:
        state.match_reason = state.catalog_reason
    elif settings.snapshot_path is None:
        state.match_reason = "No hardware snapshot is configured (HARDWARE_SNAPSHOT_PATH is unset)."
    else:
        try:
            snapshot = hardware.load_yaml(settings.snapshot_path.read_bytes())
            inventory = None
            if settings.inventory_namespace:
                if settings.kubeconfig is None or not settings.target_project:
                    state.live_reason = (
                        "Live review needs INVENTORY_NAMESPACE, TARGET_PROJECT and KUBECONFIG set together."
                    )
                else:
                    inventory = hardware.open_inventory(settings.kubeconfig, settings.inventory_namespace)
            else:
                state.live_reason = "No inventory namespace is configured (INVENTORY_NAMESPACE is unset)."
            state.recipes = Recipes(
                state.catalog, snapshot, inventory, settings.target_project, settings.additional_projects
            )
        except (OSError, ValueError, KeyError, TypeError, ManifestsError) as exc:
            state.recipes = None
            state.match_reason = f"The hardware snapshot could not be used: {getattr(exc, 'message', None) or exc}"
            logger.error(state.match_reason)
    return state


def _availability(available: bool, reason: str | None) -> dict[str, Any]:
    return {"available": available, "reason": None if available else reason}


def capabilities_payload(state: State) -> dict[str, Any]:
    recipes = state.recipes
    catalog = state.catalog
    return {
        "service": {"name": SERVICE_NAME, "version": _version()},
        "adapter": {"version": hardware.ADAPTER_VERSION, "snapshotApiVersion": hardware.SNAPSHOT_API_VERSION},
        "inputs": {
            "catalog": None if catalog is None else {
                "revision": (catalog.get("build") or {}).get("source_sha"),
                "dirty": (catalog.get("build") or {}).get("dirty"),
                "schemaVersion": catalog.get("schema_version"),
                "entries": len(catalog["entries"]),
            },
            "snapshot": None if recipes is None else {
                "revision": recipes.report["snapshotRevision"],
                "capturedAt": recipes.snapshot["capturedAt"],
                "platform": (recipes.snapshot.get("rhoai") or {}).get("version"),
            },
        },
        "catalog": _availability(catalog is not None, state.catalog_reason),
        "match": _availability(recipes is not None, state.match_reason),
        "liveReview": _availability(
            recipes is not None and recipes.live_review,
            state.match_reason if recipes is None else state.live_reason,
        ),
        "render": _availability(state.render_reason is None, state.render_reason),
        "deployableTargets": [{"platform": p, "version": v} for p, v in hardware.DEPLOYABLE_TARGETS],
    }


# -- the app ---------------------------------------------------------------------


def create_app(state: State | None = None, *, observe: bool = True) -> FastAPI:
    state = state or build_state(Settings.from_env())
    app = FastAPI(
        title="aimanifests",
        version=_version(),
        description=(
            "Read-only. Matches published recipes to approved hardware and renders deployment artifacts from "
            "evaluated engine sections. Both return manifests to review. It has no write access to any cluster."
        ),
    )
    app.state.manifests = state
    if _OBS and observe:
        try:
            observability.enable(app, service_name=SERVICE_NAME, service_version=_version(), meter_name="aimanifests.api")
        except Exception:
            logger.warning("observability could not be enabled", exc_info=True)

    app.add_middleware(
        BodyLimit, max_bytes=MAX_BODY_BYTES, overrides={"/deploy": deploy_routes.MAX_DEPLOY_BODY_BYTES}
    )

    @app.exception_handler(ManifestsError)
    async def _manifests_error(_: Request, exc: ManifestsError):
        return JSONResponse(exc.body(), status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def _invalid(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/deploy"):
            # The render routes keep the error body they had in AISimulators.
            return await request_validation_exception_handler(request, exc)
        where = ".".join(str(part) for part in exc.errors()[0]["loc"][1:]) if exc.errors() else ""
        return JSONResponse(
            {"code": "invalid_request", "message": f"Check the request{': ' + where if where else ''}."},
            status_code=422,
        )

    @app.get("/health", summary="Liveness. Answers whatever the capabilities are.")
    def health():
        return {"status": "ok", "version": _version()}

    @app.get(
        "/capabilities",
        summary="What this instance can do, and why not when it cannot",
        description="Each capability is available or unavailable with a reason. A route for an unavailable "
        "capability is not registered, so a client reads this first rather than trying and failing.",
        response_model=Capabilities,
    )
    def capabilities():
        return capabilities_payload(state)

    if state.render_reason is None:
        deploy_routes.register(app)

    published = None
    if state.catalog is not None:
        # A catalog that loads but cannot be used (an entry missing its id, for
        # example) turns the capability off with the reason, the way a snapshot
        # that cannot be screened does. It must not take the service down: /health
        # answers whatever the catalog is, and rendering has nothing to do with it.
        try:
            published = Catalog(state.catalog)
        except (KeyError, IndexError, TypeError, ValueError, ManifestsError) as exc:
            state.catalog = None
            state.catalog_reason = f"The recipe catalog could not be used: {exc}"
            logger.error(state.catalog_reason)

    if published is not None:

        @app.get(
            "/recipes/catalog",
            summary="Published models and recipes, with no cluster",
            description="Requires `catalog`. Narrow by `gpu` (an accelerator model) and `platform` (`stack version`). "
            "Name a `model` to get its recipes as well. Nothing here is a compatibility claim: a recipe is shown as "
            "published, with its evidence, and is never offered as deployable.",
            response_model=CatalogBrowse,
            responses={422: {"model": Error, "description": "`invalid_request`"}},
        )
        def browse_catalog(
            model: Annotated[str | None, Query(max_length=200)] = None,
            gpu: Annotated[str | None, Query(max_length=64)] = None,
            platform: Annotated[str | None, Query(max_length=64)] = None,
        ):
            return published.browse(model, gpu, platform)

        @app.get(
            "/recipes/manifest",
            summary="One recipe's verified source manifest, for download",
            description="Requires `catalog`. The manifest as published, whose digest the catalog records. It is not "
            "adapted to any hardware. Refused with `manifest_unavailable` when the recipe's image is a private "
            "pre-release placeholder, or when the manifest cannot be verified.",
            response_class=Response,
            responses={
                200: {"content": {"application/yaml": {"schema": {"type": "string"}}}, "description": "The manifest."},
                409: {"model": Error, "description": "`manifest_unavailable`"},
                422: {"model": Error, "description": "`invalid_request`"},
            },
        )
        def source_manifest(entryId: Annotated[str, Query(min_length=1, max_length=512)]):
            name, text = published.manifest(entryId)
            return Response(
                content=text,
                media_type="application/yaml",
                headers={
                    "Content-Disposition": f'attachment; filename="{name}"',
                    "X-Content-Type-Options": "nosniff",
                },
            )

    recipes = state.recipes
    if recipes is not None:
        @app.get(
            "/recipes/options",
            summary="Models, approved hardware and projects to choose from",
            description="Requires `match`. `include` adds recipes for releases older or newer than the cluster's.",
            response_model=Options,
            responses={422: {"model": Error, "description": "`invalid_request`"}},
        )
        def options(include: Include = []):  # noqa: B006 - FastAPI copies the default per request
            return recipes.options(tuple(include))

        @app.post(
            "/recipes/match",
            summary="Recipes for one model on one approved hardware class",
            description="Requires `match`. Suggested recipes lead. A recipe is `deployable` only when it is suggested, "
            "targets a release in `deployableTargets`, and live review is on.",
            response_model=list[Recipe],
            responses={409: {"model": Error, "description": "`snapshot_changed` or `project_mismatch`"},
                       422: {"model": Error, "description": "`invalid_request`"}},
        )
        def match(selection: Selection, include: Include = []):  # noqa: B006
            return recipes.match(selection.as_dict(), tuple(include))

        if recipes.live_review:

            @app.post(
                "/recipes/review",
                summary="The manifest to review for one recipe, with what a reviewer must see",
                description="Requires `liveReview`. Returns the adapted manifest, the facts, the checks that ran and the "
                "provenance of every input. Nothing is created: the caller applies it as the signed-in user. "
                "Pass the `reviewDigest` the reviewer saw as `expectedReviewDigest` to be refused if anything shown has "
                "changed.",
                response_model=Review,
                responses={
                    409: {"model": Error, "description": "`snapshot_changed`, `review_changed`, `project_mismatch`, "
                          "`not_deployable`, `blocked` or `live_review_unavailable`"},
                    422: {"model": Error, "description": "`invalid_request` or `invalid_deployment_fields`"},
                },
            )
            def review(request: ReviewRequest):
                return recipes.review(
                    request.as_dict(),
                    request.entryId,
                    request.edits.model_dump() if request.edits else None,
                    request.expectedReviewDigest,
                )

    return app


def main() -> None:
    import os

    import uvicorn

    logging.basicConfig(level=logging.INFO)
    uvicorn.run(create_app(), host=os.getenv("BIND", "0.0.0.0"), port=int(os.getenv("PORT", "8080")))


if __name__ == "__main__":
    main()
