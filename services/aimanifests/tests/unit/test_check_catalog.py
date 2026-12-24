# SPDX-License-Identifier: Apache-2.0

import gzip
import json

import yaml

from tests import builders as b
from tools import check_catalog


def inputs(tmp_path):
    catalog = tmp_path / "catalog.json.gz"
    catalog.write_bytes(gzip.compress(json.dumps(b.make_catalog(
        b.entry("chat-h200-tp8"), b.entry("chat-older", version="3.5"), b.entry("chat-newer", version="3.7"),
    )).encode()))
    snapshot = tmp_path / "snapshot.yaml"
    snapshot.write_text(yaml.safe_dump(b.make_snapshot()))
    return catalog, snapshot


def test_verifies_every_class_and_recipe_without_a_cluster(tmp_path, capsys):
    catalog, snapshot = inputs(tmp_path)

    assert check_catalog.main([str(catalog), str(snapshot), "team"]) == 0
    assert "Verified 3 class/recipe results and review gates without cluster access." in capsys.readouterr().out


def test_reports_a_catalog_it_cannot_read(tmp_path, capsys):
    _, snapshot = inputs(tmp_path)

    assert check_catalog.main([str(tmp_path / "absent.json"), str(snapshot), "team"]) == 1
    assert "No recipe catalog could be read" in capsys.readouterr().err


def test_prints_how_to_run_it_for_the_wrong_arguments(capsys):
    assert check_catalog.main(["only-one"]) == 2
    assert "python -m tools.check_catalog" in capsys.readouterr().err
