# SPDX-License-Identifier: Apache-2.0

import gzip
import hashlib
import json
from copy import deepcopy

import pytest

from tests import builders as b
from tools import fetch_catalog
from tools.fetch_catalog import CatalogRejected, validate


def publish(catalog=None, **provenance):
    """A catalog and the provenance file a publisher would write for it."""
    catalog = catalog if catalog is not None else b.make_catalog()
    raw = json.dumps(catalog).encode()
    record = {
        "build": {"dirty": False, "source_sha": b.SHA},
        "sha256": {"catalog.json": hashlib.sha256(raw).hexdigest()},
        **provenance,
    }
    return raw, json.dumps(record).encode()


def test_accepts_a_clean_verified_catalog():
    raw, provenance = publish()

    assert validate(raw, provenance)["build"]["source_sha"] == b.SHA
    assert validate(raw, provenance, expect_revision=b.SHA)


@pytest.mark.parametrize(
    ("mutate", "reason"),
    [
        (lambda p: p["sha256"].update({"catalog.json": "0" * 64}), "provenance records"),
        (lambda p: p["build"].update({"source_sha": "b" * 40}), "same source revision"),
        (lambda p: p["build"].update({"dirty": True}), "state that the tree was clean"),
        (lambda p: p["build"].pop("dirty"), "state that the tree was clean"),
    ],
)
def test_rejects_a_catalog_its_provenance_does_not_vouch_for(mutate, reason):
    raw, provenance = publish()
    record = json.loads(provenance)
    mutate(record)

    with pytest.raises(CatalogRejected, match=reason):
        validate(raw, json.dumps(record).encode())


def test_a_catalog_that_is_silent_about_its_tree_is_not_clean():
    # The provenance says clean, but the catalog's own record does not, and
    # a record that is silent proves nothing.
    catalog = b.make_catalog()
    del catalog["build"]["dirty"]
    raw, provenance = publish(catalog)

    with pytest.raises(CatalogRejected, match="state that the tree was clean"):
        validate(raw, provenance)


def test_a_build_record_that_is_not_an_object_is_rejected_not_crashed_on():
    raw, provenance = publish({**b.make_catalog(), "build": "invalid"})

    with pytest.raises(CatalogRejected, match="build record"):
        validate(raw, provenance)


def test_rejects_another_revision_than_the_one_asked_for():
    raw, provenance = publish()

    with pytest.raises(CatalogRejected, match="not the requested"):
        validate(raw, provenance, expect_revision="c" * 40)


def test_rejects_a_schema_this_service_does_not_read():
    raw, provenance = publish({**b.make_catalog(), "schema_version": 3})

    with pytest.raises(CatalogRejected, match="schema version 3"):
        validate(raw, provenance)


def test_rejects_an_empty_catalog():
    raw, provenance = publish({**b.make_catalog(), "entries": []})

    with pytest.raises(CatalogRejected, match="no entries"):
        validate(raw, provenance)


def test_rejects_a_manifest_that_does_not_match_its_recorded_digest():
    catalog = b.make_catalog(b.entry("a"), b.entry("b"))
    catalog["entries"][1]["artifacts"][0]["body"] += "# edited\n"
    raw, provenance = publish(catalog)

    with pytest.raises(CatalogRejected, match="fail verification"):
        validate(raw, provenance)


def test_an_entry_that_is_not_an_object_is_rejected_not_skipped():
    catalog = b.make_catalog()
    catalog["entries"].append(None)
    raw, provenance = publish(catalog)

    with pytest.raises(CatalogRejected, match="must be an object"):
        validate(raw, provenance)


def test_an_entry_the_service_cannot_read_stops_the_build():
    # The service's own shape check runs at build time, so a catalog that would
    # turn the browsing capability off at run time never ships.
    catalog = b.make_catalog()
    del catalog["entries"][0]["identity"]
    raw, provenance = publish(catalog)

    with pytest.raises(CatalogRejected, match="has no identity"):
        validate(raw, provenance)


def test_a_nested_value_the_browse_code_cannot_read_stops_the_build():
    for changes in (
        {"hardware": {"data": ["invalid"]}},
        {"evidence": [{"result": ["invalid"]}]},
        {"quantization": ["fp8"]},
    ):
        catalog = b.make_catalog()
        catalog["entries"][0].update(changes)
        raw, provenance = publish(catalog)

        with pytest.raises(CatalogRejected, match="cannot be read"):
            validate(raw, provenance)


def test_a_blocked_entry_must_still_have_the_shape_the_routes_read():
    catalog = b.make_catalog()
    catalog["entries"][0]["blocked"] = True
    del catalog["entries"][0]["scope"]
    raw, provenance = publish(catalog)

    with pytest.raises(CatalogRejected, match="has no scope"):

        validate(raw, provenance)


def test_a_blocked_entry_is_not_verified_because_it_is_never_offered():
    catalog = b.make_catalog(b.entry("a"), b.entry("b"))
    broken = deepcopy(catalog["entries"][1])
    broken["blocked"] = True
    broken["artifacts"] = []
    catalog["entries"][1] = broken
    raw, provenance = publish(catalog)

    assert len(validate(raw, provenance)["entries"]) == 2


def test_rejects_unparsable_input():
    with pytest.raises(CatalogRejected, match="not valid JSON"):
        validate(b"{", b"{}")
    with pytest.raises(CatalogRejected, match="JSON objects"):
        validate(b"[]", b"[]")


class TestMain:
    def serve(self, monkeypatch, raw, provenance):
        files = {"catalog.json": raw, "build-provenance.json": provenance}
        monkeypatch.setattr(fetch_catalog, "download", lambda url: files[url.rsplit("/", 1)[1]])

    def test_writes_a_compressed_catalog_and_its_provenance(self, tmp_path, monkeypatch, capsys):
        raw, provenance = publish()
        self.serve(monkeypatch, raw, provenance)

        assert fetch_catalog.main([str(tmp_path), "--expect-revision", b.SHA]) == 0
        assert gzip.decompress((tmp_path / "catalog.json.gz").read_bytes()) == raw
        assert (tmp_path / "build-provenance.json").read_bytes() == provenance
        assert f"Fetched catalog {b.SHA}" in capsys.readouterr().out

    def test_the_same_catalog_compresses_to_the_same_bytes(self, tmp_path, monkeypatch):
        raw, provenance = publish()
        self.serve(monkeypatch, raw, provenance)
        fetch_catalog.main([str(tmp_path / "one")])
        fetch_catalog.main([str(tmp_path / "two")])

        assert (tmp_path / "one" / "catalog.json.gz").read_bytes() == (tmp_path / "two" / "catalog.json.gz").read_bytes()

    def test_writes_nothing_and_fails_for_a_rejected_catalog(self, tmp_path, monkeypatch, capsys):
        raw, provenance = publish()
        self.serve(monkeypatch, raw, provenance)

        assert fetch_catalog.main([str(tmp_path), "--expect-revision", "d" * 40]) == 1
        assert not any(tmp_path.iterdir())
        assert "not the requested" in capsys.readouterr().err

    def test_fails_when_the_catalog_cannot_be_downloaded(self, tmp_path, monkeypatch, capsys):
        def refuse(url):
            raise OSError("network unreachable")

        monkeypatch.setattr(fetch_catalog, "download", refuse)

        assert fetch_catalog.main([str(tmp_path)]) == 1
        assert "could not download" in capsys.readouterr().err
