# SPDX-License-Identifier: Apache-2.0

"""The service's real answers, committed so other languages can be held to them.

    uv run python -m tests.responses    # rewrites tests/fixtures/responses/

The site and the dashboard plugin validate these answers with their own schemas.
Their tests read these files, and `tests/unit/test_responses.py` fails when the
service's output stops matching them, so a change to what the service returns
cannot pass here while breaking a client there, or the other way round.
"""

import json
from pathlib import Path

from fastapi.testclient import TestClient

from tests import builders as b
from tests.openapi_app import full_app

DIRECTORY = Path(__file__).parent / "fixtures" / "responses"
PROJECT = "team"


def responses() -> dict[str, object]:
    http = TestClient(full_app())
    options = http.get("/recipes/options").json()
    selection = {
        "model": "chat", "project": PROJECT, "nodeType": "h200-8", "placement": "", "revision": options["revision"],
    }
    match = http.post("/recipes/match?include=older", json=selection).json()
    entry_id = next(row["entryId"] for row in match if row["deployable"])
    edits = {"name": "chat-prod", "uri": "pvc://weights/chat", "displayName": "Chat", "description": ""}
    return {
        "capabilities": http.get("/capabilities").json(),
        "options": options,
        "match": match,
        "review": http.post("/recipes/review", json={**selection, "entryId": entry_id}).json(),
        "review-edited": http.post("/recipes/review", json={**selection, "entryId": entry_id, "edits": edits}).json(),
        "error-blocked": _blocked(selection, entry_id),
        "deploy": http.post("/deploy", json=b.deploy_request()).json(),
        "catalog-index": http.get("/recipes/catalog").json(),
        "catalog": http.get("/recipes/catalog", params={"model": "chat"}).json(),
        "error-manifest-unavailable": _withheld(),
    }


def _blocked(selection: dict[str, str], entry_id: str) -> object:
    from tools.api_service.app import State, create_app
    from tools.api_service.recipes import Recipes
    from tools.api_service.settings import Settings

    catalog = b.make_catalog()
    inventory = b.FakeInventory(catalog, blocked=["The approved network binding changed."])
    recipes = Recipes(catalog, b.make_snapshot(), inventory, PROJECT)
    http = TestClient(create_app(State(settings=Settings(), catalog=catalog, recipes=recipes), observe=False))
    selection = {**selection, "revision": recipes.revision}
    return http.post("/recipes/review", json={**selection, "entryId": entry_id}).json()


def _withheld() -> object:
    from tools.api_service.app import State, create_app
    from tools.api_service.catalog import PRIVATE_IMAGE_MARKER
    from tools.api_service.settings import Settings

    entry = b.entry("chat-private", body=b.MANIFEST + f"\n# image: registry.{PRIVATE_IMAGE_MARKER}/m:rc\n".encode())
    catalog = b.make_catalog(entry)
    http = TestClient(create_app(State(settings=Settings(), catalog=catalog), observe=False))
    return http.get("/recipes/manifest", params={"entryId": entry["id"]}).json()


def render() -> dict[str, str]:
    return {name: json.dumps(value, indent=2, sort_keys=True) + "\n" for name, value in responses().items()}


if __name__ == "__main__":
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    for name, text in render().items():
        (DIRECTORY / f"{name}.json").write_text(text)
    print(f"wrote {len(render())} responses to {DIRECTORY}")
