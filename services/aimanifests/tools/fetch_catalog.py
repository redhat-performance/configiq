# SPDX-License-Identifier: Apache-2.0

"""Fetch the published recipe catalog and check it before it goes into an image.

    python -m tools.fetch_catalog OUTPUT_DIR [--base-url URL] [--expect-revision SHA]

Run at image build time. It downloads `catalog.json` and `build-provenance.json`,
and fails, without a fallback, unless:

  * the catalog's hash is the one the provenance file records,
  * both name the same source revision, and that tree was clean,
  * it is the schema this service reads and has entries,
  * every unblocked entry's manifest and hardware profile match their recorded
    digests, as the pinned adapter checks them.

It writes `catalog.json.gz` and `build-provenance.json`. A build that cannot get
a good catalog stops, because an image without one would start with matching off.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import sys
import urllib.request
from pathlib import Path
from typing import Any

from tools.api_service import catalog as catalog_shape
from tools.api_service import hardware
from tools.api_service.app import CATALOG_SCHEMA_VERSION

DEFAULT_BASE_URL = "https://openshift-psap.github.io/inference-playbooks"
TIMEOUT_SECONDS = 60
MAX_BYTES = 64 * 1024 * 1024


class CatalogRejected(Exception):
    """The downloaded catalog must not be shipped."""


def download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=TIMEOUT_SECONDS) as response:
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise CatalogRejected(f"{url} is larger than {MAX_BYTES} bytes.")
    return body


def validate(raw: bytes, provenance_raw: bytes, expect_revision: str | None = None) -> dict[str, Any]:
    """Return the parsed catalog, or raise `CatalogRejected` with the reason."""
    try:
        catalog = json.loads(raw)
        provenance = json.loads(provenance_raw)
    except ValueError as exc:
        raise CatalogRejected(f"The catalog or its provenance is not valid JSON: {exc}") from exc
    if not isinstance(catalog, dict) or not isinstance(provenance, dict):
        raise CatalogRejected("The catalog and its provenance must be JSON objects.")

    recorded = (provenance.get("sha256") or {}).get("catalog.json")
    actual = hashlib.sha256(raw).hexdigest()
    if recorded != actual:
        raise CatalogRejected(f"catalog.json hashes to {actual}, but its provenance records {recorded}.")

    build = catalog.get("build")
    recorded_build = provenance.get("build")
    if not isinstance(build, dict) or not isinstance(recorded_build, dict):
        raise CatalogRejected("The catalog and its provenance must each carry a build record.")
    revision = recorded_build.get("source_sha")
    if not revision or build.get("source_sha") != revision:
        raise CatalogRejected("The catalog and its provenance do not name the same source revision.")
    # A clean tree is stated, not assumed: a record that is silent proves nothing.
    if build.get("dirty") is not False or recorded_build.get("dirty") is not False:
        raise CatalogRejected("The catalog and its provenance must each state that the tree was clean.")
    if expect_revision and revision != expect_revision:
        raise CatalogRejected(
            f"The published catalog is revision {revision}, not the requested {expect_revision}."
        )
    if catalog.get("schema_version") != CATALOG_SCHEMA_VERSION:
        raise CatalogRejected(
            f"The catalog is schema version {catalog.get('schema_version')!r}; "
            f"this service reads {CATALOG_SCHEMA_VERSION}."
        )
    entries = catalog.get("entries")
    if not isinstance(entries, list) or not entries:
        raise CatalogRejected("The catalog has no entries.")

    # The same construction the service performs, so a catalog the browse code
    # cannot read stops the build instead of turning the capability off at run
    # time. Runs for blocked entries too: they are listed, and their withheld
    # artifacts are read but not verified here.
    try:
        catalog_shape.Catalog(catalog)
    except (AttributeError, IndexError, KeyError, TypeError, ValueError) as exc:
        raise CatalogRejected(f"The catalog has an entry the service cannot read: {exc}.") from exc

    if not all(isinstance(entry, dict) for entry in entries):
        raise CatalogRejected("Every catalog entry must be an object.")
    failures = []
    for entry in entries:
        if entry.get("blocked"):
            continue
        try:
            hardware.verified_entry(entry)
        except (ValueError, KeyError, TypeError) as exc:
            failures.append(f"{entry.get('id', '?')}: {exc}")
    if failures:
        raise CatalogRejected("Entries that fail verification: " + "; ".join(failures))
    return catalog


def write(output: Path, raw: bytes, provenance_raw: bytes) -> None:
    output.mkdir(parents=True, exist_ok=True)
    # mtime=0 keeps the compressed bytes the same for the same catalog.
    (output / "catalog.json.gz").write_bytes(gzip.compress(raw, mtime=0))
    (output / "build-provenance.json").write_bytes(provenance_raw)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("output", type=Path)
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--expect-revision", default=None)
    args = parser.parse_args(argv)

    base = args.base_url.rstrip("/")
    try:
        raw = download(f"{base}/catalog.json")
        provenance_raw = download(f"{base}/build-provenance.json")
        catalog = validate(raw, provenance_raw, args.expect_revision or None)
    except CatalogRejected as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"error: could not download the catalog from {base}: {exc}", file=sys.stderr)
        return 1
    write(args.output, raw, provenance_raw)
    build = catalog["build"]
    print(f"Fetched catalog {build['source_sha']} with {len(catalog['entries'])} entries.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
