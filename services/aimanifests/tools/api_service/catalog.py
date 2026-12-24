# SPDX-License-Identifier: Apache-2.0

"""Browse the published catalog, with no cluster and no hardware snapshot.

This is the `catalog` capability. It lists models and recipes and serves a
recipe's verified source manifest. It makes no compatibility claim, because there
is no hardware to be compatible with: a recipe is shown as published, with its
evidence, and never as deployable. The same helpers describe a recipe for the
matching path, so a card on either page says the same thing about the same recipe.

The catalog is read-only input fixed when the image was built, and the manifest a
caller receives is the one whose digest the catalog records.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from . import hardware
from .customize import deployment_fields
from .errors import ManifestsError
from .evidence import benchmark
from .text import to_yaml

# A manifest that names this host carries a private pre-release image that the
# catalog deliberately withholds. It cannot run, so it is never offered.
PRIVATE_IMAGE_MARKER = "private.invalid"

PRIVATE_IMAGE_REASON = (
    "The recipe's image is a private pre-release placeholder, so its manifest is "
    "neither offered for download nor deployable."
)


def validate(catalog: dict[str, Any]) -> None:
    """The shape the catalog routes read, or one clear error naming the offender.

    The loader checks the catalog's own envelope; this checks what a single entry
    must carry for the routes to describe it. A catalog is fixed input baked into
    the image, so a malformed entry means the whole catalog cannot be browsed:
    the caller turns the capability off with this reason rather than serving 500s
    from routes that trust the shape. The image build runs the same check, so a
    bad catalog stops the build instead of reaching a deployment.
    """
    entries = catalog.get("entries")
    if not isinstance(entries, list) or not entries:
        raise ValueError("the catalog has no entries")
    for entry in entries:
        where = f"catalog entry {entry.get('id')!r}" if isinstance(entry, dict) else f"catalog entry {entry!r}"
        if not isinstance(entry, dict):
            raise TypeError(f"{where} must be an object")
        if not isinstance(entry.get("id"), str) or not entry["id"]:
            raise ValueError(f"{where} has no id")
        identity = entry.get("identity")
        if (
            not isinstance(identity, (list, tuple))
            or len(identity) < 4
            or not all(isinstance(part, str) for part in identity[:4])
        ):
            raise ValueError(f"{where} has no identity of model, recipe, platform and release")
        if not isinstance(entry.get("scope"), str):
            raise TypeError(f"{where} has no scope")
        for key in ("serving", "source", "engine", "hardware"):
            if key in entry and entry[key] is not None and not isinstance(entry[key], dict):
                raise TypeError(f"{where} has a {key} that is not an object")
        for key in ("evidence", "specs"):
            if key in entry and entry[key] is not None and (
                not isinstance(entry[key], list) or not all(isinstance(item, dict) for item in entry[key])
            ):
                raise TypeError(f"{where} has {key} that is not a list of objects")
    models = catalog.get("models")
    if models is not None:
        if not isinstance(models, list):
            raise ValueError("the catalog's models are not a list")
        for model in models:
            if not isinstance(model, dict) or not isinstance(model.get("id"), str) or not model["id"]:
                raise ValueError(f"the catalog's model {model!r} has no id")


@dataclass(frozen=True)
class Source:
    """A recipe's manifest as published, once verified, or why there is none."""

    text: str | None = None
    defaults: dict[str, Any] | None = None
    private: bool = False
    blocked: bool = False


BLOCKED_REASON = "This recipe is blocked in the catalog, so its manifest is not offered."


def verified_source(entry: dict[str, Any]) -> Source:
    """The manifest the catalog recorded a digest for, or nothing. Never unverified YAML."""
    if entry.get("blocked"):
        # Deliberately withheld, which is not a verification failure: saying so
        # would claim a digest check ran and failed.
        return Source(blocked=True)
    if entry["identity"][2] != "rhoai":
        return Source()
    try:
        body, _ = hardware.verified_entry(entry)
        text = body.decode()
        if PRIVATE_IMAGE_MARKER in text:
            return Source(private=True)
        return Source(text=text, defaults=deployment_fields(hardware.load_yaml(body)))
    except (ValueError, KeyError, TypeError):
        # Keep whatever explanation the caller has. Never present unverified YAML.
        return Source()


def checkpoint_of(entry: dict[str, Any]) -> str:
    serving = entry.get("serving") or {}
    return next(
        (
            spec["value"]
            for spec in entry.get("specs") or []
            if spec.get("source") == "model.yaml#/huggingface_id"
            and spec.get("state") == "resolved"
            and isinstance(spec.get("value"), str)
        ),
        serving.get("model") or entry["identity"][0],
    )


def accelerator(entry: dict[str, Any]) -> str | None:
    return (((entry.get("hardware") or {}).get("data") or {}).get("accelerators") or {}).get("model")


def platform_of(entry: dict[str, Any]) -> str:
    return f"{entry['identity'][2]} {entry['identity'][3]}"


def model_cards(catalog: dict[str, Any], entries_by_id: dict[str, dict[str, Any]]):
    """One card per model that has at least one of these entries."""
    for model in catalog.get("models") or []:
        entries = [e for e in entries_by_id.values() if e["identity"][0] == model["id"]]
        if not entries:
            continue
        metadata = model.get("metadata") or {}
        yield {
            "id": model["id"],
            "name": model.get("name") or model["id"],
            "family": metadata.get("family") or model["id"],
            "hub": metadata.get("huggingface_id"),
            "recipes": len({e["identity"][1] for e in entries}),
            "runs": len(
                {
                    ev["result"]["run_id"]
                    for e in entries
                    for ev in e.get("evidence") or []
                    if (ev.get("result") or {}).get("run_id")
                }
            ),
            "precision": sorted({e["quantization"] for e in entries if e.get("quantization")}),
            "hardware": sorted({a for a in map(accelerator, entries) if a}),
        }


class Catalog:
    def __init__(self, catalog: dict[str, Any]) -> None:
        validate(catalog)
        self.catalog = catalog
        self.entries = {entry["id"]: entry for entry in catalog["entries"]}
        self._sources: dict[str, Source] = {}
        # Prove the browse code can read every entry before the capability is
        # offered. This is a dry run of the readers themselves, and its output
        # is validated against the response contract, so there is no second
        # schema to drift: a value the routes cannot read, or one the response
        # would reject, fails construction here, with the entry named, instead
        # of 500ing a request later. The image build runs the same code, so a
        # bad catalog stops the build. Blocked entries are included because
        # they are listed; their withheld artifacts are not verified, only read.
        from . import schemas

        for entry in self.entries.values():
            try:
                schemas.CatalogRecipe.model_validate(self.recipe(entry))
            except (AttributeError, IndexError, KeyError, TypeError, ValueError) as exc:
                raise ValueError(f"catalog entry {entry.get('id')!r} cannot be read: {exc}") from exc
        try:
            schemas.CatalogBrowse.model_validate(self.browse())
        except (AttributeError, IndexError, KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"the catalog's models cannot be read: {exc}") from exc

    def source(self, entry_id: str) -> Source:
        if entry_id not in self._sources:
            self._sources[entry_id] = verified_source(self.entries[entry_id])
        return self._sources[entry_id]

    @property
    def revision(self) -> str | None:
        return (self.catalog.get("build") or {}).get("source_sha")

    def _filtered(self, model: str | None, gpu: str | None, platform: str | None) -> dict[str, dict[str, Any]]:
        return {
            key: entry
            for key, entry in self.entries.items()
            if (model is None or entry["identity"][0] == model)
            and (gpu is None or (accelerator(entry) or "").lower() == gpu.lower())
            and (platform is None or platform_of(entry) == platform)
        }

    def browse(self, model: str | None = None, gpu: str | None = None, platform: str | None = None) -> dict[str, Any]:
        """The models, and when one is named its recipes, narrowed by GPU model and platform release.

        The lists of GPU models and platform releases are the catalog's own, not
        the narrowed result's, so a reader can always switch to another.
        """
        entries = self._filtered(None, gpu, platform)
        cards = list(model_cards(self.catalog, entries))
        if model is not None and not any(e["identity"][0] == model for e in self.entries.values()):
            raise ManifestsError("invalid_request", "No such model in the catalog.")
        return {
            "revision": self.revision,
            "cards": cards,
            "gpus": sorted({g for g in map(accelerator, self.entries.values()) if g}),
            "platforms": sorted({platform_of(e) for e in self.entries.values()}),
            "recipes": None if model is None else [self.recipe(e) for e in self._filtered(model, gpu, platform).values()],
        }

    def recipe(self, entry: dict[str, Any]) -> dict[str, Any]:
        source = self.source(entry["id"])
        serving = entry.get("serving") or {}
        if source.text is not None:
            manifest = {"available": True, "reason": None}
        elif source.blocked:
            manifest = {"available": False, "reason": BLOCKED_REASON}
        elif source.private:
            manifest = {"available": False, "reason": PRIVATE_IMAGE_REASON}
        elif entry["identity"][2] != "rhoai":
            manifest = {"available": False, "reason": "No manifest is published for this recipe."}
        else:
            manifest = {"available": False, "reason": "The recipe's manifest could not be verified, so it is not offered."}
        return {
            "entryId": entry["id"],
            "sourceSha": self.revision,
            "path": (entry.get("source") or {}).get("path"),
            "precision": entry.get("quantization"),
            "model": entry["identity"][0],
            "recipe": entry["identity"][1],
            "checkpoint": checkpoint_of(entry),
            "platform": platform_of(entry),
            "gpu": accelerator(entry),
            "maturity": entry.get("maturity") or "unknown",
            "scope": entry["scope"],
            "configuration": to_yaml({
                "precision": entry.get("quantization"),
                "engine": (entry.get("engine") or {}).get("version"),
                "parallelism": serving.get("parallelism"),
                "resources": serving.get("resources"),
            }),
            "servingArgs": to_yaml(serving.get("args")),
            "notes": to_yaml(entry.get("notes")),
            "benchmarks": [benchmark(evidence) for evidence in entry.get("evidence") or []],
            "manifest": manifest,
        }

    def manifest(self, entry_id: str) -> tuple[str, str]:
        """The file name and text of one recipe's verified source manifest."""
        entry = self.entries.get(entry_id)
        if entry is None:
            raise ManifestsError("invalid_request", "No such recipe in the catalog.")
        source = self.source(entry_id)
        if source.text is None:
            reason = self.recipe(entry)["manifest"]["reason"]
            raise ManifestsError("manifest_unavailable", reason)
        stem = re.sub(r"[^\w.-]", "-", entry["identity"][1])
        return f"{stem}.yaml", source.text

