# SPDX-License-Identifier: Apache-2.0

"""The `catalog` capability: published recipes with no cluster, and their verified manifests."""

import pytest
from fastapi.testclient import TestClient

from tests import builders as b
from tools.api_service.app import State, build_state, capabilities_payload, create_app
from tools.api_service.catalog import BLOCKED_REASON, PRIVATE_IMAGE_MARKER, Catalog
from tools.api_service.errors import ManifestsError
from tools.api_service.settings import Settings

PRIVATE = b.MANIFEST + f"\n# image: registry.{PRIVATE_IMAGE_MARKER}/model:rc\n".encode()
CATALOG = b.make_catalog(
    b.entry("chat-h200-tp8"),
    b.entry("chat-h200-older", version="3.5"),
    b.entry("chat-b200", gpu="B200"),
    b.entry("chat-private", body=PRIVATE),
    b.entry("chat-vllm", stack="vllm", version="v0.31.0"),
    b.entry("other-h200", model="other"),
)


def client(catalog=CATALOG) -> TestClient:
    return TestClient(create_app(State(settings=Settings(), catalog=catalog), observe=False))


def _with_entry(**changes):
    entry = b.entry("chat-broken")
    entry.update(changes)
    return {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [entry]}


def _with_blocked_entry(**changes):
    entry = _with_entry(**changes)["entries"][0]
    entry["blocked"] = True
    return {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [entry]}


class TestCapability:
    def test_it_needs_only_the_catalog_and_registers_no_matching_route(self):
        http = client()

        assert http.get("/capabilities").json()["catalog"] == {"available": True, "reason": None}
        assert http.get("/capabilities").json()["match"]["available"] is False
        assert http.get("/recipes/catalog").status_code == 200
        # Matching is not on, so its routes are not there.
        assert http.get("/recipes/options").status_code == 404
        assert http.post("/recipes/match", json={}).status_code == 404

    def test_an_unreadable_catalog_turns_it_off_with_the_reason_and_no_route(self, tmp_path):
        state = build_state(Settings.from_env({"CATALOG_PATH": str(tmp_path / "absent.json.gz")}))
        http = TestClient(create_app(state, observe=False))

        body = http.get("/capabilities").json()["catalog"]
        assert body["available"] is False and "No recipe catalog could be read" in body["reason"]
        assert http.get("/recipes/catalog").status_code == 404
        assert http.get("/recipes/manifest", params={"entryId": "x"}).status_code == 404

    def test_a_catalog_that_cannot_be_used_turns_only_catalog_off(self):
        # Loads, but an entry is missing its id: construction fails after load.
        broken = {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [{}]}
        state = State(settings=Settings(), catalog=broken)
        http = TestClient(create_app(state, observe=False))

        body = http.get("/capabilities").json()["catalog"]
        assert body["available"] is False and "could not be used" in body["reason"]
        # The service stays up, and its other capabilities are untouched.
        assert http.get("/health").json()["status"] == "ok"
        assert http.get("/recipes/catalog").status_code == 404
        assert http.get("/recipes/manifest", params={"entryId": "x"}).status_code == 404
        assert http.get("/deploy/targets").status_code == 200
        assert state.catalog is None  # the input is not reported as serving anything

    def test_a_catalog_whose_entries_lack_the_shape_the_routes_read_is_refused(self):
        # The loader's envelope checks pass and the id indexes, but the routes
        # read identity and scope for every entry: one without them must not be
        # able to 500 a browse. The whole capability turns off with a reason.
        for broken in (
            {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [{"id": "x"}]},
            {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [
                {"id": "x", "identity": ["m", "r", "rhoai"], "scope": "single-node"},
            ]},
            {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [], "entries": [
                {"id": "x", "identity": ["m", "r", "rhoai", "3.6"], "scope": "single-node", "serving": "no"},
            ]},
            {"schema_version": 2, "build": {"source_sha": b.SHA}, "models": [{}], "entries": [
                {"id": "x", "identity": ["m", "r", "rhoai", "3.6"], "scope": "single-node"},
            ]},
            # Nested values the readers walk into: construction dry-runs the
            # browse code, so these fail with the entry named rather than 500ing
            # the first request that reaches them.
            _with_entry(hardware={"data": ["invalid"]}),
            _with_entry(evidence=[{"result": ["invalid"]}]),
            _with_entry(quantization=["fp8"]),
            _with_blocked_entry(scope=None),
        ):
            state = State(settings=Settings(), catalog=broken)
            http = TestClient(create_app(state, observe=False))

            body = http.get("/capabilities").json()["catalog"]
            assert body["available"] is False and "could not be used" in body["reason"], broken
            assert http.get("/recipes/catalog").status_code == 404, broken
            assert http.get("/health").json()["status"] == "ok"

    def test_the_capability_payload_names_it(self):
        assert capabilities_payload(State(settings=Settings(), catalog=CATALOG))["catalog"]["available"] is True


class TestBrowse:
    def test_without_a_model_it_lists_the_models_and_every_filter_value_and_no_recipes(self):
        answer = client().get("/recipes/catalog").json()

        assert [card["id"] for card in answer["cards"]] == ["chat", "other"]
        assert answer["recipes"] is None
        assert answer["gpus"] == ["B200", "H200"]
        assert answer["platforms"] == ["rhoai 3.5", "rhoai 3.6", "vllm v0.31.0"]
        assert answer["revision"] == b.SHA

    def test_naming_a_model_returns_its_recipes_as_published(self):
        answer = client().get("/recipes/catalog", params={"model": "chat"}).json()

        assert {r["recipe"] for r in answer["recipes"]} == {
            "chat-h200-tp8", "chat-h200-older", "chat-b200", "chat-private", "chat-vllm",
        }
        row = next(r for r in answer["recipes"] if r["recipe"] == "chat-h200-tp8")
        assert row["platform"] == "rhoai 3.6" and row["gpu"] == "H200" and row["precision"] == "fp8"
        assert row["checkpoint"] == "org/chat"
        assert "tensor: 8" in row["configuration"] and "--dtype" in row["servingArgs"]
        # A recipe as published carries no verdict, no deployment claim and no placement.
        assert not {"decision", "suggested", "deployable", "reasons", "defaults", "sourceManifest"} & set(row)
        assert "placement" not in row["configuration"]

    def test_gpu_and_platform_narrow_the_cards_and_the_recipes_but_not_the_choices(self):
        answer = client().get(
            "/recipes/catalog", params={"model": "chat", "gpu": "b200", "platform": "rhoai 3.6"}
        ).json()

        assert [r["recipe"] for r in answer["recipes"]] == ["chat-b200"]
        assert [c["id"] for c in answer["cards"]] == ["chat"]
        # The reader can still switch to any of them.
        assert answer["gpus"] == ["B200", "H200"]
        assert "rhoai 3.5" in answer["platforms"]

    def test_a_filter_that_matches_nothing_is_an_empty_answer_not_an_error(self):
        answer = client().get("/recipes/catalog", params={"model": "chat", "gpu": "MI300X"}).json()

        assert answer["recipes"] == [] and answer["cards"] == []

    def test_an_unknown_model_is_a_coded_refusal(self):
        response = client().get("/recipes/catalog", params={"model": "nothing"})

        assert (response.status_code, response.json()["code"]) == (422, "invalid_request")

    def test_a_filter_is_bounded(self):
        assert client().get("/recipes/catalog", params={"gpu": "x" * 65}).status_code == 422


class TestManifest:
    def entry_id(self, recipe: str) -> str:
        return next(e["id"] for e in CATALOG["entries"] if e["identity"][1] == recipe)

    def test_a_verified_manifest_is_the_published_bytes_as_a_download(self):
        response = client().get("/recipes/manifest", params={"entryId": self.entry_id("chat-h200-tp8")})

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/yaml")
        assert response.headers["content-disposition"] == 'attachment; filename="chat-h200-tp8.yaml"'
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["cache-control"] == "no-store"
        assert response.content == b.MANIFEST

    def test_the_listing_says_which_recipes_have_one(self):
        rows = {r["recipe"]: r for r in client().get("/recipes/catalog", params={"model": "chat"}).json()["recipes"]}

        assert rows["chat-h200-tp8"]["manifest"] == {"available": True, "reason": None}
        assert rows["chat-private"]["manifest"]["available"] is False
        assert "private pre-release placeholder" in rows["chat-private"]["manifest"]["reason"]
        assert rows["chat-vllm"]["manifest"] == {
            "available": False, "reason": "No manifest is published for this recipe.",
        }

    def test_a_private_placeholder_image_is_withheld_with_the_reason(self):
        response = client().get("/recipes/manifest", params={"entryId": self.entry_id("chat-private")})

        assert (response.status_code, response.json()["code"]) == (409, "manifest_unavailable")
        assert "private pre-release placeholder" in response.json()["message"]
        assert PRIVATE_IMAGE_MARKER not in response.text

    def test_a_manifest_that_fails_its_recorded_digest_is_never_served(self):
        tampered = b.entry("chat-tampered")
        tampered["artifacts"][0]["body"] = b.MANIFEST.decode() + "\n# changed after the digest was taken\n"
        catalog = b.make_catalog(tampered)
        http = client(catalog)

        row = http.get("/recipes/catalog", params={"model": "chat"}).json()["recipes"][0]
        response = http.get("/recipes/manifest", params={"entryId": tampered["id"]})

        assert row["manifest"]["available"] is False and "could not be verified" in row["manifest"]["reason"]
        assert (response.status_code, response.json()["code"]) == (409, "manifest_unavailable")

    def test_a_blocked_recipe_is_reported_as_blocked_not_as_unverified(self):
        # A blocked entry's manifest is deliberately withheld. Saying it failed
        # verification would claim a digest check ran.
        blocked = b.entry("chat-blocked")
        blocked["blocked"] = True
        published = Catalog(b.make_catalog(blocked))

        row = published.browse("chat")["recipes"][0]
        assert row["manifest"] == {"available": False, "reason": BLOCKED_REASON}

        with pytest.raises(ManifestsError) as caught:
            published.manifest(blocked["id"])
        assert caught.value.code == "manifest_unavailable"
        assert caught.value.message == BLOCKED_REASON

    def test_an_unknown_recipe_is_a_coded_refusal(self):
        response = client().get("/recipes/manifest", params={"entryId": "nope"})

        assert (response.status_code, response.json()["code"]) == (422, "invalid_request")

    def test_the_entry_id_is_required_and_bounded(self):
        assert client().get("/recipes/manifest").status_code == 422
        assert client().get("/recipes/manifest", params={"entryId": "x" * 513}).status_code == 422

    def test_the_file_name_cannot_carry_anything_but_a_file_name(self):
        entry = b.entry('x"; filename="evil/../y')
        catalog = b.make_catalog(entry)

        name, _ = Catalog(catalog).manifest(entry["id"])

        assert name == "x---filename--evil-..-y.yaml"
        assert '"' not in name and "/" not in name


class TestSameDescriptionAsMatching:
    """A card on the public page and one in a cluster must say the same about a recipe."""

    def test_the_fields_both_paths_state_are_identical(self):
        from tools.api_service.recipes import Recipes

        recipes = Recipes(CATALOG, b.make_snapshot())
        selection = {
            "model": "chat", "project": "", "nodeType": "h200-8", "placement": "", "revision": recipes.revision,
        }
        matched = {r["recipe"]: r for r in recipes.match(selection, ["older"])}
        published = {r["recipe"]: r for r in Catalog(CATALOG).browse("chat")["recipes"]}
        shared = ("entryId", "sourceSha", "path", "precision", "model", "recipe", "checkpoint", "platform",
                  "maturity", "scope", "servingArgs", "notes", "benchmarks")

        for recipe, row in matched.items():
            assert {k: row[k] for k in shared} == {k: published[recipe][k] for k in shared}, recipe
