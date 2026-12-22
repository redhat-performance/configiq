# SPDX-License-Identifier: Apache-2.0

"""Refresh the bundled hosted-model price snapshot from the live OpenRouter feed.

    uv run python -m tools.refresh_model_catalogue

The snapshot is what a curated or air-gapped install serves, so it is reviewed
like any other data change. Which offers belong in it is decided by
data/model-catalogue-selection.json (tested models, models both simulators
know, and the application's comparison baselines; see the README), which the
Node tool in scripts/curated-hosted-models regenerates. This script rewrites
data/model-catalogue.yaml with the records the live parser produces for those
ids and stamps today's date; the resulting diff is what a reviewer reads. It
never runs at image build or at runtime.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import aiohttp
import yaml

from tools.api_service.scrapers.models import (
    MODEL_CATALOGUE_PATH,
    fetch_openrouter_models,
)

SELECTION_PATH = MODEL_CATALOGUE_PATH.with_name("model-catalogue-selection.json")

HEADER = """\
# Hosted-model price snapshot, served as the whole catalogue by a deployment
# that cannot reach the live feeds (SCRAPING_MODE=curated). It is never merged
# under live data. Which models are here is decided by
# model-catalogue-selection.json. Regenerate with:
#   uv run python -m tools.refresh_model_catalogue
# Records are exactly what the OpenRouter parser produces; `source` and
# `updated_at` are added when the file is read. Cache rates are included where
# the provider publishes them, because the hosted comparison prices cached
# input with them.
"""

# Fields the loader owns, or that only describe a live fetch.
DROP = {"source", "updated_at"}


def build(live: list[dict[str, Any]], ids: list[str]) -> list[dict[str, Any]]:
    by_id = {m["id"]: m for m in live}
    missing = [i for i in ids if i not in by_id]
    if missing:
        raise SystemExit(f"not in the live OpenRouter feed: {', '.join(missing)}")
    return [{k: v for k, v in by_id[i].items() if k not in DROP} for i in sorted(ids)]


def render(as_of: str, models: list[dict[str, Any]]) -> str:
    body = yaml.safe_dump(
        {"as_of": as_of, "models": models}, sort_keys=False, allow_unicode=True, width=100,
    )
    return HEADER + "schema_version: 1\n" + body


def selected_ids(path: Path = SELECTION_PATH) -> list[str]:
    ids = [entry["id"] for entry in json.loads(path.read_text())["selected"]]
    if not ids or len(ids) != len(set(ids)):
        raise SystemExit(f"{path.name} must list each selected offer once")
    return ids


async def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--selection", default=str(SELECTION_PATH), help="selection file to build from")
    args = parser.parse_args(argv)

    ids = selected_ids(Path(args.selection))
    async with aiohttp.ClientSession() as session:
        live = await fetch_openrouter_models(session)
    models = build(live, ids)
    as_of = datetime.now(UTC).date().isoformat()
    MODEL_CATALOGUE_PATH.write_text(render(as_of, models))
    print(f"wrote {len(models)} models as of {as_of} to {MODEL_CATALOGUE_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
