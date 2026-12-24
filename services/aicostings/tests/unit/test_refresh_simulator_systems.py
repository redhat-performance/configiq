# SPDX-License-Identifier: Apache-2.0

"""The snapshot refresh writes what the services report, and nothing it was not told."""

import json

from tools.refresh_simulator_systems import build_snapshot, main


def test_snapshot_lists_each_systems_board_power_in_id_order():
    snapshot = build_snapshot(
        {
            "aisim": [{"id": "h200_sxm", "tdp_watts": 700}, {"id": "a30", "tdp_watts": 165}],
            "blis": [{"id": "h200_sxm", "tdp_watts": 700}],
        },
        {"aisim": "aisim 0.16.0", "blis": "blis 0.26.3"},
        "why this file exists",
    )

    assert snapshot["_comment"] == "why this file exists"
    assert list(snapshot["simulators"]["aisim"]["systems"]) == ["a30", "h200_sxm"]
    assert snapshot["simulators"]["blis"] == {"source": "blis 0.26.3", "systems": {"h200_sxm": 700}}


def test_a_system_with_no_stated_power_stays_null_rather_than_zero():
    snapshot = build_snapshot({"aisim": [{"id": "x", "name": "X"}], "blis": []}, {}, "")

    assert snapshot["simulators"]["aisim"]["systems"] == {"x": None}
    assert snapshot["simulators"]["blis"]["source"] == "unknown"


def test_command_line_rewrites_the_fixture_and_keeps_its_comment(tmp_path, monkeypatch):
    output = tmp_path / "simulator-systems.json"
    output.write_text(json.dumps({"_comment": "keep me", "simulators": {}}))
    monkeypatch.setattr(
        "tools.refresh_simulator_systems.fetch",
        lambda url: (
            {"aisim": [{"id": "l40s", "tdp_watts": 350}], "blis": [{"id": "l40s", "tdp_watts": 350}]},
            {"aisim": "aisim 1", "blis": "blis 2"},
        ),
    )

    assert main(["--url", "http://example.invalid", "--output", str(output)]) == 0

    written = json.loads(output.read_text())
    assert written["_comment"] == "keep me"
    assert written["simulators"]["aisim"]["systems"] == {"l40s": 350}
