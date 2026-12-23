# SPDX-License-Identifier: Apache-2.0

"""Check a real catalog and hardware snapshot against this service, offline.

    python -m tools.check_catalog CATALOG.json[.gz] SNAPSHOT.yaml PROJECT

For every approved hardware class and every model, it asks for the matches with
older and newer releases included, and checks the invariants the service relies on:
an offline instance never offers a deployment, a live one reviews only what is
deployable, and a recipe that cannot be deployed never reaches the renderer. It
does not contact a cluster: the inventory is a stand-in that always refuses, which
is what proves a stale approval is blocked.

Adapted from the recipes draft by Thameem Abbas.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any
from unittest.mock import Mock

from tools.api_service import hardware
from tools.api_service.app import load_catalog
from tools.api_service.customize import customize, deployment_fields
from tools.api_service.errors import ManifestsError
from tools.api_service.recipes import Recipes
from tools.api_service.versions import version_group


def check_edits(project: str) -> None:
    manifest: dict[str, Any] = {
        "metadata": {"name": "original", "namespace": project, "annotations": {"network": "approved"}},
        "spec": {"model": {"uri": "pvc://old/path"}, "template": {"nodeSelector": {"pool": "approved"}}},
    }
    fields = dict(deployment_fields(manifest), name="custom", uri="pvc://new/model", displayName="Custom")
    for invalid in (dict(fields, namespace="other"), dict(fields, template={}), dict(fields, uri="invalid")):
        try:
            customize(manifest, invalid)
        except ManifestsError:
            continue
        raise AssertionError("Invalid overrides accepted")
    assert set(customize(manifest, fields)) == {"uri", "name", "displayName"}
    assert manifest["metadata"]["annotations"]["network"] == "approved"
    assert manifest["spec"]["template"]["nodeSelector"] == {"pool": "approved"}
    assert deployment_fields(manifest) == fields


def check_versions() -> None:
    assert version_group(["model", "recipe", "rhoai", "3.10"], "3.9.1") == "newer"
    assert version_group(["model", "recipe", "rhoai", "3.6"], "3.6.1") == "exact"
    assert version_group(["model", "recipe", "vllm", "3.6"], "3.6.1") is None


def check(catalog: dict[str, Any], snapshot: dict[str, Any], project: str) -> int:
    """Run every check and return how many class and recipe results were examined."""
    check_edits(project)
    check_versions()
    expected = hardware.match_snapshot(catalog, snapshot, project=project)
    inventory = Mock()
    inventory.render.return_value = {"compatibility": {"reasons": [{"message": "Live binding changed"}]}}
    offline = Recipes(catalog, snapshot)
    live = Recipes(catalog, snapshot, inventory, project)
    assert expected["classes"], "Export has no approved classes"
    both = ("older", "newer")
    for choices in ((), ("older",), ("newer",), both):
        visible = offline.visible(choices)
        assert all(entry["identity"][2] == "rhoai" for entry in visible.values())
        assert set(offline.options(choices)["models"]) == {e["identity"][0] for e in visible.values()}
        assert all(offline.groups[key] in ("exact", *choices) for key in visible)
    count = 0
    for group in expected["classes"]:
        for model in {e["identity"][0] for e in catalog["entries"]}:
            data = {"model": model, "project": project, "placement": "", "nodeType": group["nodeType"]}
            rows = offline.match({**data, "revision": offline.revision}, both)
            assert not any(row["deployable"] for row in rows)
            assert {r["entryId"]: r["decision"] for r in rows} == {
                m["entryId"]: m["decision"]
                for m in group["entries"]
                if m["identity"][0] == model and m["identity"][2] == "rhoai" and m["platformStatus"] != "unknown"
            }
            data["revision"] = live.revision
            for row in live.match(data, both):
                count += 1
                inventory.reset_mock()
                if row["deployable"]:
                    assert row["suggested"] and row["platform"] == "rhoai 3.6"
                    try:
                        live.review(data, row["entryId"])
                    except ManifestsError as exc:
                        assert exc.code == "blocked", exc.code
                    else:
                        raise AssertionError("A blocked live review returned a manifest")
                    assert inventory.render.call_args.kwargs["expected_revision"] == group["decisionId"]
                else:
                    try:
                        live.review(data, row["entryId"])
                    except ManifestsError as exc:
                        assert exc.code == "not_deployable", exc.code
                    else:
                        raise AssertionError("Unexpected render")
                    inventory.render.assert_not_called()
    assert count == len(expected["classes"]) * len(offline.visible(both))
    return count


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    catalog, reason = load_catalog(Path(argv[0]))
    if catalog is None:
        print(reason, file=sys.stderr)
        return 1
    snapshot = hardware.load_yaml(Path(argv[1]).read_bytes())
    print(f"Verified {check(catalog, snapshot, argv[2])} class/recipe results and review gates without cluster access.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
