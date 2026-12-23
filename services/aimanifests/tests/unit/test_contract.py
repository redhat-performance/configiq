# SPDX-License-Identifier: Apache-2.0

"""The format this service accepts, pinned by a snapshot file on disk.

The adapter's snapshot format is a prerelease. This file is the contract: if a
newer adapter release changes the format, loading it here fails before anything
reaches a cluster, and the move to that release becomes a deliberate change.
"""

from pathlib import Path

from tests import builders as b
from tools.api_service import hardware
from tools.api_service.app import build_state, capabilities_payload
from tools.api_service.settings import Settings

GOLDEN = Path(__file__).parents[1] / "fixtures" / "hardware-snapshot.yaml"


def test_the_pinned_adapter_reads_the_golden_snapshot(tmp_path):
    import gzip
    import json

    catalog = tmp_path / "catalog.json.gz"
    catalog.write_bytes(gzip.compress(json.dumps(b.make_catalog()).encode()))
    state = build_state(Settings.from_env({"CATALOG_PATH": str(catalog), "HARDWARE_SNAPSHOT_PATH": str(GOLDEN)}))

    assert state.recipes is not None, state.match_reason
    payload = capabilities_payload(state)
    assert payload["adapter"]["snapshotApiVersion"] == hardware.SNAPSHOT_API_VERSION
    assert payload["inputs"]["snapshot"]["platform"] == "3.6"


def test_the_golden_snapshot_names_the_format_it_is_in():
    assert f"apiVersion: {hardware.SNAPSHOT_API_VERSION}" in GOLDEN.read_text()


def test_the_golden_snapshot_is_what_the_builder_produces():
    import yaml

    assert yaml.safe_load(GOLDEN.read_text()) == b.make_snapshot()
