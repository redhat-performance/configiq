# SPDX-License-Identifier: Apache-2.0

"""The published contract is the behaviour: nothing undeclared, nothing stale."""

import json

import pytest

from tests import builders as b
from tests.openapi_app import SPEC, render
from tools.api_service import schemas
from tools.api_service.app import State, capabilities_payload
from tools.api_service.errors import STATUS
from tools.api_service.evidence import benchmark
from tools.api_service.recipes import Recipes
from tools.api_service.settings import Settings

PROJECT = "team"


def fields(model):
    return set(model.model_fields)


@pytest.fixture()
def recipes():
    catalog = b.make_catalog()
    return Recipes(catalog, b.make_snapshot(), b.FakeInventory(catalog), PROJECT)


def selection(recipes):
    return {"model": "chat", "project": PROJECT, "nodeType": "h200-8", "placement": "", "revision": recipes.revision}


def test_the_committed_spec_is_what_the_app_publishes():
    assert json.loads(SPEC.read_text()) == json.loads(render()), (
        "docs/api/openapi.json is stale. Run: uv run python -m tests.openapi_app"
    )


def test_every_error_code_is_documented_and_every_documented_code_exists():
    declared = set(schemas.Error.model_json_schema()["properties"]["code"]["enum"])
    assert declared == set(STATUS)


def test_options_declare_every_field_returned(recipes):
    options = recipes.options()

    assert set(options) == fields(schemas.Options)
    assert all(set(card) == fields(schemas.ModelCard) for card in options["cards"])
    assert all(set(item) == fields(schemas.HardwareClass) for item in options["classes"])


def test_a_recipe_declares_every_field_returned(recipes):
    (row,) = recipes.match(selection(recipes))

    assert set(row) == fields(schemas.Recipe)
    assert set(row["defaults"]) == fields(schemas.DeploymentFields)


def test_a_benchmark_declares_every_field_returned():
    run = benchmark({
        "result": {"harness": "guidellm", "run_id": "r", "reference_concurrency": 4,
                   "metrics": {"output_tok_s": 1.0}, "sweep": [{"concurrency": 1, "output_tok_s": 1.0}]},
        "run": {"platform": {"stack": "rhoai", "version": "3.6"}},
    })

    assert set(run) == fields(schemas.Benchmark)
    assert set(run["sweep"][0]) == fields(schemas.SweepPoint)


def test_a_review_declares_every_field_returned(recipes):
    (row,) = recipes.match(selection(recipes))
    review = recipes.review(selection(recipes), row["entryId"])

    assert set(review) == fields(schemas.Review)
    assert all(set(fact) == fields(schemas.Fact) for fact in review["facts"])
    assert all(set(check) == fields(schemas.Check) for check in review["checks"])
    assert set(review["provenance"]) == fields(schemas.Provenance)
    assert set(review["provenance"]["catalog"]) == fields(schemas.CatalogProvenance)
    assert set(review["provenance"]["snapshot"]) == fields(schemas.SnapshotProvenance)


def test_a_catalog_answer_declares_every_field_returned():
    from tools.api_service.catalog import Catalog

    catalog = b.make_catalog(b.entry("chat-h200-tp8"))
    answer = Catalog(catalog).browse("chat")

    assert set(answer) == fields(schemas.CatalogBrowse)
    assert all(set(card) == fields(schemas.ModelCard) for card in answer["cards"])
    (recipe,) = answer["recipes"]
    assert set(recipe) == fields(schemas.CatalogRecipe)
    assert set(recipe["manifest"]) == fields(schemas.ManifestAvailability)


def test_an_evaluated_review_declares_every_field_returned():
    from fastapi.testclient import TestClient

    from tests.openapi_app import full_app
    from tools.api_service.deploy import models

    review = TestClient(full_app()).post("/deploy", json=b.deploy_request()).json()["review"]

    assert set(review) == fields(models.EvaluatedReview)
    assert all(set(fact) == fields(schemas.Fact) for fact in review["facts"])
    assert all(set(check) == fields(schemas.Check) for check in review["checks"])
    assert set(review["provenance"]) == fields(models.EvaluatedProvenance)
    assert set(review["provenance"]["renderer"]) == fields(models.RendererInfo)


def test_capabilities_declare_every_field_returned(recipes):
    catalog = b.make_catalog()
    payload = capabilities_payload(State(settings=Settings(), catalog=catalog, recipes=recipes))

    assert set(payload) == fields(schemas.Capabilities)
    assert set(payload["inputs"]) == fields(schemas.Inputs)
    assert set(payload["inputs"]["catalog"]) == fields(schemas.CatalogInput)
    assert set(payload["inputs"]["snapshot"]) == fields(schemas.SnapshotInput)
    assert set(payload["match"]) == fields(schemas.Availability)


def test_the_spec_describes_each_route_and_its_refusals():
    spec = json.loads(SPEC.read_text())
    paths = spec["paths"]

    assert set(paths) == {
        "/health", "/capabilities", "/recipes/options", "/recipes/match", "/recipes/review",
        "/recipes/catalog", "/recipes/manifest", "/deploy", "/deploy/targets",
    }
    for path, methods in paths.items():
        for operation in methods.values():
            assert operation["summary"], path
    assert {"409", "422"} <= set(paths["/recipes/review"]["post"]["responses"])
    assert {"409", "422"} <= set(paths["/recipes/manifest"]["get"]["responses"])
    assert "application/yaml" in paths["/recipes/manifest"]["get"]["responses"]["200"]["content"]
    assert "422" in paths["/recipes/catalog"]["get"]["responses"]
    assert {"404", "422", "503"} <= set(paths["/deploy"]["post"]["responses"])
    assert "application/zip" in paths["/deploy"]["post"]["responses"]["200"]["content"]
