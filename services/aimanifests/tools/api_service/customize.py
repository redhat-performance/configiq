# SPDX-License-Identifier: Apache-2.0

"""The only edits a reviewer may make to a manifest the adapter has verified.

Identity and location may change: the name, the model URI and the display text.
Nothing else is editable, so the adapted manifest stays what the adapter produced.
"""

from __future__ import annotations

import re
from typing import Any

from .errors import ManifestsError

# Adapted from the recipes draft by Thameem Abbas.

NAME = re.compile(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?")
URI = re.compile(r"[a-z][a-z0-9+.-]*://[^/\s?#@]+(?:/[^\s?#]*)?")
DISPLAY_NAME = "openshift.io/display-name"
DESCRIPTION = "openshift.io/description"
MAX_URI = 2048
MAX_DISPLAY_NAME = 128
MAX_DESCRIPTION = 1024


def deployment_fields(manifest: dict[str, Any]) -> dict[str, str]:
    """The editable fields as the manifest currently has them."""
    meta = manifest["metadata"]
    annotations = meta.get("annotations") or {}
    return {
        "name": meta["name"],
        "uri": manifest["spec"]["model"]["uri"],
        "displayName": annotations.get(DISPLAY_NAME, ""),
        "description": annotations.get(DESCRIPTION, ""),
    }


def customize(manifest: dict[str, Any], edits: Any) -> dict[str, dict[str, str]]:
    """Apply `edits` in place and return what changed as `{field: {from, to}}`."""
    original = deployment_fields(manifest)
    if (
        not isinstance(edits, dict)
        or edits.keys() != original.keys()
        or not all(isinstance(value, str) for value in edits.values())
    ):
        raise ManifestsError("invalid_deployment_fields", "Invalid deployment fields.")
    if not NAME.fullmatch(edits["name"]):
        raise ManifestsError(
            "invalid_deployment_fields",
            "Use up to 63 lowercase letters, digits or hyphens. Start and end with a letter or digit.",
        )
    uri = edits["uri"]
    if not URI.fullmatch(uri) or len(uri) > MAX_URI:
        raise ManifestsError(
            "invalid_deployment_fields",
            "Enter a model URI without credentials or query parameters, e.g. pvc://weights/model.",
        )
    if len(edits["displayName"]) > MAX_DISPLAY_NAME or len(edits["description"]) > MAX_DESCRIPTION:
        raise ManifestsError(
            "invalid_deployment_fields",
            f"Use up to {MAX_DISPLAY_NAME} characters for the display name and {MAX_DESCRIPTION} for the description.",
        )
    meta = manifest["metadata"]
    meta["name"] = edits["name"]
    manifest["spec"]["model"]["uri"] = uri
    for key, annotation in (("displayName", DISPLAY_NAME), ("description", DESCRIPTION)):
        if edits[key] != original[key]:
            if edits[key]:
                meta.setdefault("annotations", {})[annotation] = edits[key]
            else:
                meta["annotations"].pop(annotation)
    return {key: {"from": original[key], "to": value} for key, value in edits.items() if original[key] != value}
