# SPDX-License-Identifier: Apache-2.0

"""The `render` capability: `GET /deploy/targets` and `POST /deploy`.

These routes keep the contract they had when the AISimulators service served them,
including its `{"detail": ...}` error bodies. A caller that moved here changes the
base URL and nothing else.
"""

from __future__ import annotations

import importlib.util
import io
import logging
import zipfile
from typing import Literal

from fastapi import FastAPI, HTTPException, Query, Response

from .catalog import TARGETS, DeployTarget
from .engine import DeployUnsupportedRequest
from .llmisvc import render_llmisvc
from .models import (
    DeployArtifact,
    DeployRequest,
    DeployTargetInfo,
    DeployTargetsResponse,
)
from .render import DeployRenderError
from .render import render as render_artifact
from .review import build_review

logger = logging.getLogger(__name__)

#: A render request carries the model's config when the caller has it, which can
#: be far larger than any other request this service takes.
MAX_DEPLOY_BODY_BYTES = 1024 * 1024


def unavailable_reason() -> str | None:
    """Why this deployment cannot render at all, or None.

    Individual targets can still be unavailable; `GET /deploy/targets` says which
    and why. Rendering as a whole needs the SDK, because every target classifies
    the model through it.
    """
    if importlib.util.find_spec("aisim") is None or importlib.util.find_spec("aisim_core") is None:
        return "The aisim SDK is not installed in this deployment, so no deployment artifact can be rendered."
    if not any(target.unavailable_reason() is None for target in TARGETS.values()):
        return "No deployment target is available: " + "; ".join(
            f"{target.id}: {target.unavailable_reason()}" for target in TARGETS.values()
        )
    return None


def _target(target_id: str) -> DeployTarget:
    """The requested target, or an explicit refusal that says what is available."""
    target = TARGETS.get(target_id)
    if target is None:
        raise HTTPException(
            status_code=404,
            detail=f"unknown deployment target {target_id!r}; choose one of {', '.join(sorted(TARGETS))}",
        )
    reason = target.unavailable_reason()
    if reason is not None:
        raise HTTPException(
            status_code=503,
            detail=f"deployment target {target_id!r} is unavailable in this deployment: {reason}",
        )
    return target


def _zip(artifact: DeployArtifact, target: DeployTarget) -> Response:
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


def register(app: FastAPI) -> None:
    @app.get(
        "/deploy/targets",
        summary="Deployment targets this service can render, with their pins",
        description="Requires `render`. Availability is reported per target so a client can disable one instead of "
        "discovering the gap after a render request. A target is unavailable when the inputs its render gate needs "
        "(the pinned source tree, or kustomize itself) are absent from this deployment.",
        response_model=DeployTargetsResponse,
    )
    def get_deploy_targets():
        return DeployTargetsResponse(targets=[DeployTargetInfo(**target.as_dict()) for target in TARGETS.values()])

    @app.post(
        "/deploy",
        response_model=DeployArtifact,
        responses={
            200: {"content": {"application/zip": {}}, "description": "The bundle as JSON, or as a zip with `format=zip`."},
            404: {"description": "Unknown target."},
            422: {"description": "The request cannot be rendered as stated, or the target refuses a limit the run evaluated."},
            503: {"description": "The target is unavailable in this deployment."},
        },
        summary="Render a deployable artifact from an already-evaluated engine section",
        description="Requires `render`. The service does not size anything here. The caller passes the `engine` section "
        "a prediction or recommendation returned with `include=engine`, and the artifact is rendered from exactly those "
        "limits. A target that cannot reproduce a limit the run evaluated is refused rather than defaulted, so a render "
        "either matches the measured configuration or fails explicitly. When the target renders a single object, "
        "`review` carries what a reviewer must see before applying it.",
    )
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
        target = _target(req.target)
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
                files, checks, warnings, manifest = render_llmisvc(req, target)
            else:
                files, checks, warnings = render_artifact(req, target)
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

        review = None
        if manifest is not None:
            text = next(item["contents"] for item in files if item["path"] == "manifest.yaml")
            review = build_review(req, target, manifest, text, checks, warnings)

        artifact = DeployArtifact(
            target=target.id,
            artifact_schema_version=target.as_dict()["artifact_schema_version"],
            engine=req.engine,
            pins=dict(target.pins),
            checks=checks,
            warnings=warnings,
            files=files,
            manifest=manifest,
            review=review,
        )
        if format == "zip":
            return _zip(artifact, target)
        return artifact
