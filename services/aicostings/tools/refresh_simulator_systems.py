# SPDX-License-Identifier: Apache-2.0

"""Refresh tests/fixtures/simulator-systems.json from a running aisimulators service.

    uv run python -m tools.refresh_simulator_systems --url http://localhost:7860

The coverage contract (tests/unit/test_system_coverage.py) reads a committed
snapshot of each simulator's systems and board power rather than the SDK, which
only ships Linux wheels. Run this whenever the AISim SDK or BLIS pin moves, then
review the diff and update data/system-coverage.yaml for any system that
appeared, so a new system is priced or declared unpriced in the same change.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from pathlib import Path
from typing import Any

FIXTURE = Path(__file__).parent.parent / "tests" / "fixtures" / "simulator-systems.json"
SIMULATORS = ("aisim", "blis")


def build_snapshot(
    systems: dict[str, list[dict[str, Any]]],
    versions: dict[str, str],
    comment: str,
) -> dict[str, Any]:
    """The fixture document for each simulator's `/systems?include=specs` entries."""
    document: dict[str, Any] = {"_comment": comment, "simulators": {}}
    for simulator in SIMULATORS:
        entries = systems.get(simulator, [])
        document["simulators"][simulator] = {
            "source": versions.get(simulator, "unknown"),
            "systems": {
                entry["id"]: entry.get("tdp_watts")
                for entry in sorted(entries, key=lambda item: item["id"])
            },
        }
    return document


def _get(url: str) -> Any:
    with urllib.request.urlopen(url, timeout=30) as response:
        return json.load(response)


def fetch(base_url: str) -> tuple[dict[str, list[dict[str, Any]]], dict[str, str]]:
    base = base_url.rstrip("/")
    systems = {
        simulator: _get(f"{base}/systems?simulator={simulator}&include=specs")["systems"]
        for simulator in SIMULATORS
    }
    described = {entry["id"]: entry for entry in _get(f"{base}/simulators")["simulators"]}
    versions = {
        simulator: f"{simulator} {described.get(simulator, {}).get('version') or 'unknown'} via {base}/systems"
        for simulator in SIMULATORS
    }
    return systems, versions


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", required=True, help="aisimulators base URL")
    parser.add_argument("--output", type=Path, default=FIXTURE)
    args = parser.parse_args(argv)
    previous = json.loads(args.output.read_text()) if args.output.exists() else {}
    systems, versions = fetch(args.url)
    document = build_snapshot(systems, versions, previous.get("_comment", ""))
    args.output.write_text(json.dumps(document, indent=2) + "\n")
    print(f"Wrote {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
