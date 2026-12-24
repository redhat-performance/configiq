# SPDX-License-Identifier: Apache-2.0

"""Match published recipes to approved hardware and review an adapted manifest.

The matching and the adaptation are the hardware adapter's. This module decides
what to show: which recipes a cluster may see, whether one can be deployed, and
the review object a reviewer confirms. It never creates anything. The manifest it
returns is the adapter's output, optionally with the three fields a reviewer may
edit, and every cross-check the adapter exposes is run before it is returned.

Adapted from the recipes service draft by Thameem Abbas.
"""

from __future__ import annotations

from typing import Any

import yaml

from . import hardware
from .catalog import PRIVATE_IMAGE_REASON, checkpoint_of, model_cards, verified_source
from .customize import NAME, customize, deployment_fields
from .errors import ManifestsError
from .evidence import benchmark
from .facts import build_facts
from .text import to_yaml
from .versions import version_group

PLACEMENT_KEYS = {
    "nodeSelector": "node_selector",
    "roleSelectors": "role_selectors",
    "requiredAffinity": "required_affinity",
    "roleAffinities": "role_affinities",
}


def parse_placement(text: str) -> dict[str, Any]:
    """Placement constraints as the adapter takes them, from the reviewer's YAML."""
    try:
        raw = hardware.load_yaml(text.encode()) if text.strip() else {}
    except (ValueError, yaml.YAMLError) as exc:
        raise ManifestsError("invalid_request", "The placement constraints are not valid YAML.") from exc
    if not isinstance(raw, dict) or not raw.keys() <= PLACEMENT_KEYS.keys() or not all(
        isinstance(value, dict) for value in raw.values()
    ):
        raise ManifestsError(
            "invalid_request",
            "Placement accepts nodeSelector, roleSelectors, requiredAffinity and roleAffinities, each an object.",
        )
    return {PLACEMENT_KEYS[key]: value for key, value in raw.items()}


def _project_name(value: str | None) -> str | None:
    if value and not NAME.fullmatch(value):
        raise ManifestsError("invalid_request", "Invalid project.")
    return value or None


class Recipes:
    def __init__(
        self,
        catalog: dict[str, Any],
        snapshot: dict[str, Any],
        inventory: Any = None,
        project: str | None = None,
        additional_projects: tuple[str, ...] | list[str] = (),
    ) -> None:
        if inventory is not None and not project:
            raise ValueError("Live review requires a fixed target project")
        self.catalog = catalog
        self.snapshot = snapshot
        self.inventory = inventory
        self.project = project
        self.projects = sorted({project, *additional_projects}) if project else []
        if any(not NAME.fullmatch(name) for name in self.projects):
            raise ValueError("Invalid target project")
        self.entries = {entry["id"]: entry for entry in catalog["entries"]}
        installed = (snapshot.get("rhoai") or {}).get("version")
        self.groups = {key: version_group(entry["identity"], installed) for key, entry in self.entries.items()}
        # Validate both inputs before serving. A catalog is never taken from a request.
        self.report = hardware.screen_snapshot(catalog, snapshot)
        self.revision = hardware.digest(
            [self.report["catalogDigest"], self.report["snapshotRevision"], project, self.projects]
        )

    # -- what the page lists -------------------------------------------------

    @property
    def live_review(self) -> bool:
        return self.inventory is not None

    def visible(self, versions: tuple[str, ...] | list[str] = ()) -> dict[str, dict[str, Any]]:
        allowed = {"exact"} | ({"older", "newer"} & set(versions))
        return {key: entry for key, entry in self.entries.items() if self.groups[key] in allowed}

    def cards(self, entries_by_id: dict[str, dict[str, Any]]):
        return model_cards(self.catalog, entries_by_id)

    def options(self, versions: tuple[str, ...] | list[str] = ()) -> dict[str, Any]:
        entries = self.visible(versions)
        return {
            "cards": list(self.cards(entries)),
            "revision": self.revision,
            "capturedAt": self.snapshot["capturedAt"],
            "platform": (self.snapshot.get("rhoai") or {}).get("version"),
            "liveReview": self.live_review,
            "project": self.project,
            "projects": self.projects,
            "labels": self.snapshot["labelKeys"],
            "models": sorted({entry["identity"][0] for entry in entries.values()}),
            "classes": [
                {
                    "name": c["nodeType"],
                    "product": c["hardware"]["product"],
                    "gpus": c["hardware"]["gpusPerNode"],
                    "nodes": len(c["members"]),
                }
                for c in self.snapshot["classes"]
            ],
        }

    # -- one recipe ----------------------------------------------------------

    def describe(self, match: dict[str, Any], suggested: bool, project: str | None) -> dict[str, Any]:
        entry = self.entries[match["entryId"]]
        model, recipe, platform, version = match["identity"]
        serving = entry.get("serving") or {}
        reasons = [dict(reason) for reason in match["reasons"]]
        found = verified_source(entry)
        if found.private:
            reasons.append({"role": "all", "code": "private_image", "message": PRIVATE_IMAGE_REASON})
        source, defaults = found.text, found.defaults
        checkpoint = checkpoint_of(entry)
        return {
            "entryId": entry["id"],
            "newer": self.groups[entry["id"]] == "newer",
            "sourceSha": (self.catalog.get("build") or {}).get("source_sha"),
            "path": (entry.get("source") or {}).get("path"),
            "precision": entry.get("quantization"),
            "model": model,
            "recipe": recipe,
            "checkpoint": checkpoint,
            "platform": f"{platform} {version}",
            "maturity": entry.get("maturity") or "unknown",
            "scope": entry["scope"],
            "decision": match["decision"],
            "suggested": suggested,
            "deployable": bool(
                suggested
                and self.live_review
                and project in self.projects
                and defaults is not None
                and match["platformStatus"] == "exact"
                and (platform, version) in hardware.DEPLOYABLE_TARGETS
            ),
            "reasons": reasons,
            "configuration": to_yaml(
                {
                    "precision": entry.get("quantization"),
                    "engine": (entry.get("engine") or {}).get("version"),
                    "parallelism": serving.get("parallelism"),
                    "resources": serving.get("resources"),
                    "placement": match.get("placement", {}),
                }
            ),
            "servingArgs": to_yaml(serving.get("args")),
            "sourceManifest": source,
            "defaults": defaults,
            "notes": to_yaml(entry.get("notes")),
            "benchmarks": [benchmark(evidence) for evidence in entry.get("evidence") or []],
        }

    # -- selection -----------------------------------------------------------

    def _screen(self, selection: dict[str, Any]):
        """Resolve a selection to the adapter's view of one hardware class."""
        if selection["revision"] != self.revision:
            raise ManifestsError(
                "snapshot_changed", "Hardware or recipe data changed. Reload and select again."
            )
        project = _project_name(selection["project"])
        # A blank project is matching without a deployment target, which is what a
        # reader who may not create anywhere does. Nothing is deployable for it
        # (`describe` requires a project this service covers), and a review of it
        # is refused as not deployable. A named project must be one it covers.
        if self.project and project is not None and project not in self.projects:
            raise ManifestsError("project_mismatch", "That project is not one this service was configured for.")
        constraints = parse_placement(selection["placement"])
        try:
            report = hardware.match_snapshot(self.catalog, self.snapshot, project=project, **constraints)
        except (ValueError, KeyError, TypeError) as exc:
            raise ManifestsError("invalid_request", "Check the project, recipe selection and placement.") from exc
        groups = [c for c in report["classes"] if c["nodeType"] == selection["nodeType"]]
        if len(groups) != 1:
            raise ManifestsError("invalid_request", "No approved hardware has that name.")
        group = groups[0]
        ranking = {key: i for i, key in enumerate(group["suggestedEntryIds"])}
        matches = [m for m in group["entries"] if m["identity"][0] == selection["model"]]
        matches.sort(key=lambda m: ranking.get(m["entryId"], len(ranking)))
        return project, constraints, report, group, matches, ranking

    def match(self, selection: dict[str, Any], versions: tuple[str, ...] | list[str] = ()) -> list[dict[str, Any]]:
        project, _, _, _, matches, ranking = self._screen(selection)
        visible = self.visible(versions)
        return [self.describe(m, m["entryId"] in ranking, project) for m in matches if m["entryId"] in visible]

    # -- review --------------------------------------------------------------

    def review(
        self,
        selection: dict[str, Any],
        entry_id: str,
        edits: dict[str, Any] | None = None,
        expected_review_digest: str | None = None,
    ) -> dict[str, Any]:
        project, constraints, report, group, matches, ranking = self._screen(selection)
        found = [m for m in matches if m["entryId"] == entry_id]
        if len(found) != 1:
            raise ManifestsError("invalid_request", "No such recipe for that model and hardware.")
        match = found[0]
        if not self.describe(match, match["entryId"] in ranking, project)["deployable"]:
            raise ManifestsError(
                "not_deployable", "This recipe cannot be deployed to that project on this hardware."
            )
        try:
            result = self.inventory.render(
                self.catalog,
                recipe=match["identity"][1],
                node_type=group["nodeType"],
                project=project,
                expected_revision=group["decisionId"],
                expected_placement=match.get("placementRevision"),
                **constraints,
            )
        except hardware.InventoryError as exc:
            raise ManifestsError(
                "live_review_unavailable", "Live review is unavailable or the approved hardware changed. Review again."
            ) from exc
        if "manifest" not in result:
            reasons = [reason["message"] for reason in result["compatibility"]["reasons"]]
            raise ManifestsError("blocked", " ".join(reasons) or "Live review blocked.", details={"reasons": reasons})

        manifest = result["manifest"]
        text = to_yaml(manifest) + "\n"
        placement_pinned = match.get("placementRevision") is not None
        cross_checks = [
            ("manifest-digest", hardware.digest(hardware.load_yaml(text.encode())) == result["manifestDigest"],
             "The manifest matches the digest the adapter reported."),
            ("catalog-digest", result["inputs"]["catalog"] == report["catalogDigest"],
             "The adapter rendered from the catalog this service screened."),
            ("binding-revision", result["inputs"]["binding"] == group["decisionId"],
             "The adapter used the hardware approval this service screened."),
            ("placement-revision", result["inputs"].get("placement") == match.get("placementRevision"),
             "The adapter used the placement constraints this service screened."),
        ]
        if not all(ok for _, ok, _ in cross_checks):
            raise ManifestsError("review_changed", "Hardware or recipe evidence changed. Review again.")
        checks = [
            {"id": "artifact-verified", "status": "passed",
             "detail": "The recipe's manifest matches the digest the catalog records."},
        ]
        for check_id, _, detail in cross_checks:
            skipped = check_id == "placement-revision" and not placement_pinned
            checks.append({"id": check_id, "status": "skipped" if skipped else "passed",
                           "detail": "No placement constraints were set." if skipped else detail})

        entry = self.entries[entry_id]
        recipe_uri = deployment_fields(manifest)["uri"]
        changes: Any = result["diff"]
        warnings = [reason["message"] for reason in result["compatibility"]["reasons"]]
        if edits is not None:
            overrides = customize(manifest, edits)
            if overrides:
                changes = {"adapter": changes, "deployment": overrides}
                if "uri" in overrides:
                    warnings.append("The model URI differs from the recipe. Make sure it points to the same checkpoint.")
                text = to_yaml(manifest) + "\n"
                if hardware.digest(hardware.load_yaml(text.encode())) != hardware.digest(manifest):
                    raise ManifestsError("review_changed", "The edited manifest did not round-trip. Review again.")
            checks.append({"id": "edits-applied", "status": "passed" if overrides else "skipped",
                           "detail": "Only the name, model URI and display text were edited."
                           if overrides else "No fields were edited."})

        facts = build_facts(manifest, entry=entry, group=group, project=project or "", recipe_uri=recipe_uri)
        changes_text = to_yaml(changes)
        evaluated = result["compatibility"]["evaluatedRevision"]
        review_digest = hardware.digest(
            {
                "manifest": manifest,
                "facts": facts,
                "checks": checks,
                "warnings": warnings,
                "changes": changes_text,
                "evaluatedRevision": evaluated,
            }
        )
        if expected_review_digest is not None and expected_review_digest != review_digest:
            raise ManifestsError("review_changed", "What the review shows changed. Review again.")
        return {
            "source": "recipe",
            "manifest": manifest,
            "yaml": text,
            "digest": hardware.digest(manifest),
            "reviewDigest": review_digest,
            "facts": facts,
            "checks": checks,
            "warnings": warnings,
            "changes": changes_text,
            "provenance": {
                "catalog": {
                    "revision": (self.catalog.get("build") or {}).get("source_sha"),
                    "digest": report["catalogDigest"],
                },
                "snapshot": {"revision": report["snapshotRevision"], "capturedAt": self.snapshot["capturedAt"]},
                "adapter": hardware.ADAPTER_VERSION,
                "evaluatedRevision": evaluated,
                "revision": self.revision,
            },
        }
