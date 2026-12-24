# SPDX-License-Identifier: Apache-2.0

"""The review object for a manifest rendered from an evaluated engine section.

A recipe review and an evaluated review are the same shape on purpose, so one
screen can show either: the manifest to apply, what the reviewer must see before
confirming, the checks that ran and the notices that remain. Every fact is read
off the request or the rendered manifest. None is a default or an estimate.

A target that renders no single Kubernetes object has no manifest to review, so
it has no review. That is stated by the field being null, not by an empty object.
"""

from __future__ import annotations

from typing import Any

from .. import VERSION, hardware
from .catalog import MODEL_SOURCES, DeployTarget
from .llmisvc import startup_budget


def _fact(fact_id: str, label: str, value: str, severity: str = "info", explanation: str | None = None) -> dict[str, Any]:
    return {"id": fact_id, "label": label, "value": value, "severity": severity, "explanation": explanation}


def _role_summary(name: str, spec: dict[str, Any]) -> str:
    tensor = (spec.get("parallelism") or {}).get("tensor")
    return f"{name}: {spec.get('replicas')} replica(s), tensor parallel {tensor}"


def build_facts(request: Any, manifest: dict[str, Any]) -> list[dict[str, Any]]:
    engine = request.engine
    spec = manifest.get("spec") or {}
    facts: list[dict[str, Any]] = []

    roles = [_role_summary("decode" if "prefill" in spec else "serving", spec)]
    if "prefill" in spec:
        roles.insert(0, _role_summary("prefill", spec["prefill"]))
    facts.append(_fact("topology", "Replicas and parallelism", "; ".join(roles)))

    release = f"{engine.backend} {engine.backend_version or 'release not stated'}"
    if request.image is None:
        facts.append(_fact(
            "image", "Model-server image", "Platform default",
            "attention",
            f"The platform's serving template picks the image, and its engine release is not checked against the "
            f"{release} the run evaluated. Read the release from the running pod if it matters.",
        ))
    else:
        facts.append(_fact(
            "image", "Model-server image", request.image,
            "attention",
            f"Accepted as given. This target cannot check it against the {release} the run evaluated.",
        ))
    facts.append(_fact("evaluated-release", "Engine release the run evaluated", release))

    scheme = request.model.uri.split("://", 1)[0]
    copied = next(item for item in MODEL_SOURCES if item["id"] == scheme)["acquisition"] == "copy"
    facts.append(_fact(
        "model-source", "Model source", request.model.uri,
        "attention" if copied else "info",
        f"{scheme}:// is copied into the pod at startup, so the object must be reachable from the cluster "
        "when the pod starts. This review cannot check that."
        if copied
        else f"{scheme}:// is mounted and read in place.",
    ))

    seconds, basis = startup_budget(request)
    facts.append(_fact(
        "startup", "Startup budget", f"{seconds} s" if seconds is not None else "None",
        "info" if seconds is not None else "attention", basis[0].upper() + basis[1:],
    ))

    stated = []
    if request.node_selector:
        stated.append("node selector " + ", ".join(f"{key}={value}" for key, value in sorted(request.node_selector.items())))
    if request.cpu_cores is not None:
        stated.append(f"{request.cpu_cores:g} CPU cores per replica")
    if request.memory_gib is not None:
        stated.append(f"{request.memory_gib} GiB host memory per replica")
    facts.append(_fact(
        "placement", "Placement, CPU and host memory",
        ", ".join(stated) if stated else "Decided by the platform",
        "info" if stated else "attention",
        "Stated by the caller. The evaluator did not estimate them." if stated
        else "None was stated, so the platform's serving template decides. This review cannot say what it chooses.",
    ))

    workload = f"{request.isl} input and {request.osl} output tokens"
    if request.concurrency is not None:
        workload += f" at concurrency {request.concurrency}"
    facts.append(_fact("workload", "Workload the limits were evaluated for", workload))
    return facts


def build_review(
    request: Any,
    target: DeployTarget,
    manifest: dict[str, Any],
    manifest_text: str,
    checks: list[dict[str, str]],
    warnings: list[str],
) -> dict[str, Any]:
    facts = build_facts(request, manifest)
    # Nothing was adapted from a published recipe, so there is nothing to diff.
    changes = ""
    return {
        "source": "evaluated",
        "manifest": manifest,
        "yaml": manifest_text,
        "digest": hardware.digest(manifest),
        "reviewDigest": hardware.digest(
            {"manifest": manifest, "facts": facts, "checks": checks, "warnings": warnings, "changes": changes}
        ),
        "facts": facts,
        "checks": checks,
        "warnings": warnings,
        "changes": changes,
        "provenance": {
            "renderer": {"name": "aimanifests", "version": VERSION},
            "target": target.id,
            "artifactSchemaVersion": target.as_dict()["artifact_schema_version"],
            "pins": dict(target.pins),
        },
    }


__all__ = ["build_review"]
