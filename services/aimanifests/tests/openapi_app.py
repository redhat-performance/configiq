# SPDX-License-Identifier: Apache-2.0

"""The app with every capability on, which is the one whose spec is committed.

    uv run python -m tests.openapi_app    # rewrites docs/api/openapi.json
"""

import json
from pathlib import Path

from tests import builders as b
from tools.api_service.app import State, create_app
from tools.api_service.recipes import Recipes
from tools.api_service.settings import Settings

SPEC = Path(__file__).parents[1] / "docs" / "api" / "openapi.json"


def full_app():
    catalog = b.make_catalog()
    recipes = Recipes(catalog, b.make_snapshot(), b.FakeInventory(catalog), "team")
    return create_app(State(settings=Settings(), catalog=catalog, recipes=recipes), observe=False)


def render() -> str:
    return json.dumps(full_app().openapi(), indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    SPEC.write_text(render())
    print(f"wrote {SPEC}")
