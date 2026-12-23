# SPDX-License-Identifier: Apache-2.0

"""What a reviewer must see before confirming, read off the manifest itself.

Every fact comes from the adapted manifest, the catalog entry or the match
result. None is a default or an estimate: when the manifest does not say, the
fact says it does not. A fact is `attention` when the reviewer has to do or check
something for the deployment to work, and `info` otherwise.
"""

from __future__ import annotations

from typing import Any


def _fact(id: str, label: str, value: str, severity: str = "info", explanation: str | None = None) -> dict[str, Any]:
    return {"id": id, "label": label, "value": value, "severity": severity, "explanation": explanation}


def _containers(manifest: dict[str, Any]) -> list[dict[str, Any]]:
    template = (manifest.get("spec") or {}).get("template") or {}
    return [c for c in template.get("containers") or [] if isinstance(c, dict)]


def _gpu_request(container: dict[str, Any]) -> tuple[str, int] | None:
    limits = (container.get("resources") or {}).get("limits") or {}
    for key, value in limits.items():
        if "gpu" in key:
            try:
                return key, int(str(value))
            except ValueError:
                return None
    return None


def _secrets(containers: list[dict[str, Any]]) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for container in containers:
        for env in container.get("env") or []:
            ref = ((env.get("valueFrom") or {}).get("secretKeyRef")) or {}
            if ref.get("name") and (ref["name"], ref.get("key", "")) not in found:
                found.append((ref["name"], ref.get("key", "")))
    return found


def build_facts(
    manifest: dict[str, Any],
    *,
    entry: dict[str, Any],
    group: dict[str, Any],
    project: str,
    recipe_uri: str,
) -> list[dict[str, Any]]:
    """The facts for one adapted manifest, in the order a reviewer reads them."""
    spec = manifest.get("spec") or {}
    containers = _containers(manifest)
    facts: list[dict[str, Any]] = []

    hardware = group.get("hardware") or {}
    gpu = next((request for request in map(_gpu_request, containers) if request), None)
    replicas = spec.get("replicas")
    where = f"{group.get('nodes', 0)} × {hardware.get('gpusPerNode', '?')} {hardware.get('product', 'GPU')}"
    if gpu:
        # Name the resource as the manifest does: a pair of devices is not a GPU.
        value = f"{gpu[1]} × {gpu[0]} per pod"
        if isinstance(replicas, int):
            value += f", {replicas} replica{'' if replicas == 1 else 's'}"
        facts.append(_fact("hardware", "Hardware", f"{value}, on {group.get('nodeType')} ({where})"))
    else:
        facts.append(_fact(
            "hardware", "Hardware", f"On {group.get('nodeType')} ({where})", "attention",
            "The manifest does not state a GPU request.",
        ))

    uri = (spec.get("model") or {}).get("uri", "")
    scheme = uri.split("://", 1)[0] if "://" in uri else ""
    edited = bool(recipe_uri) and uri != recipe_uri
    if scheme == "pvc":
        explanation = f"Mounted from a persistent volume claim. The claim must exist in {project} and hold the checkpoint."
    elif scheme == "hf":
        explanation = "Copied into the pod at startup. The pod needs access to the hub and, for a gated model, a token."
    else:
        explanation = "The location is used as given. Make sure the namespace can read it."
    if edited:
        explanation += f" It differs from the recipe's {recipe_uri}; make sure it is the same checkpoint."
    facts.append(_fact("weights", "Weights", uri or "Not stated", "attention", explanation))

    for name, key in _secrets(containers):
        facts.append(_fact(
            "secret", "Secret", f"{name}" + (f" (key {key})" if key else ""), "attention",
            f"This secret must exist in {project}.",
        ))

    images = [c["image"] for c in containers if c.get("image")]
    if images:
        facts.append(_fact("image", "Image", images[0]))
    else:
        facts.append(_fact(
            "image", "Image", "Controller-selected, not pinned", "attention",
            "The manifest sets no image, so the platform's controller chooses one. Its engine version may differ "
            "from the one the recipe was tested on.",
        ))

    for container in containers:
        probe = container.get("startupProbe") or {}
        if probe.get("failureThreshold") and probe.get("periodSeconds"):
            minutes = probe["failureThreshold"] * probe["periodSeconds"] / 60
            facts.append(_fact("startup", "Startup budget", f"Up to {minutes:g} minutes before a restart"))
            break

    platform = entry.get("platform") or {}
    facts.append(_fact("platform", "Platform", f"{platform.get('stack', '?')} {platform.get('version', '?')}"))

    maturity = entry.get("maturity") or "unknown"
    facts.append(_fact(
        "maturity", "Recipe maturity", maturity, "info" if maturity == "validated" else "attention",
        None if maturity == "validated" else "This recipe is not marked validated in the catalog.",
    ))

    runs = len(entry.get("evidence") or [])
    facts.append(_fact(
        "evidence", "Benchmark evidence", f"{runs} run{'' if runs == 1 else 's'}" if runs else "None published",
        "info" if runs else "attention",
        None if runs else "No benchmark results are published for this recipe.",
    ))

    selector = ((spec.get("template") or {}).get("nodeSelector")) or {}
    if selector:
        facts.append(_fact("placement", "Placement", ", ".join(f"{k}={v}" for k, v in sorted(selector.items()))))
    return facts
