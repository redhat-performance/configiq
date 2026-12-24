# SPDX-License-Identifier: Apache-2.0

import gzip
import json

import pytest
from fastapi.testclient import TestClient

from tests import builders as b
from tools.api_service.app import State, build_state, capabilities_payload, create_app
from tools.api_service.recipes import Recipes
from tools.api_service.settings import Settings

PROJECT = "team"
CATALOG = b.make_catalog(b.entry("chat-h200-tp8"), b.entry("chat-older", version="3.5"))


def client(*, live=True, snapshot=True):
    inventory = b.FakeInventory(CATALOG) if live else None
    recipes = Recipes(CATALOG, b.make_snapshot(), inventory, PROJECT if live else None) if snapshot else None
    state = State(
        settings=Settings(), catalog=CATALOG, recipes=recipes,
        match_reason=None if snapshot else "No hardware snapshot is configured (HARDWARE_SNAPSHOT_PATH is unset).",
        live_reason=None if live else "No inventory namespace is configured (INVENTORY_NAMESPACE is unset).",
    )
    return TestClient(create_app(state, observe=False))


def selection(http, **overrides):
    revision = http.get("/recipes/options").json()["revision"]
    return {"model": "chat", "project": PROJECT, "nodeType": "h200-8", "placement": "", "revision": revision, **overrides}


class TestCapabilities:
    def test_reports_each_capability_with_a_reason_when_it_is_off(self):
        body = client(live=False, snapshot=False).get("/capabilities").json()

        assert body["match"] == {"available": False, "reason": "No hardware snapshot is configured (HARDWARE_SNAPSHOT_PATH is unset)."}
        assert body["liveReview"]["available"] is False and body["liveReview"]["reason"]
        assert body["catalog"]["available"] is False and "not available in this release" in body["catalog"]["reason"]

    def test_names_the_adapter_and_the_inputs_it_was_given(self):
        body = client().get("/capabilities").json()

        assert body["service"] == {"name": "aimanifests", "version": "0.1.0"}
        assert body["adapter"]["version"] and body["adapter"]["snapshotApiVersion"].startswith("hardware.inference.")
        assert body["inputs"]["catalog"] == {"revision": b.SHA, "dirty": False, "schemaVersion": 2, "entries": 2}
        assert body["inputs"]["snapshot"]["platform"] == "3.6"
        assert body["match"] == {"available": True, "reason": None}
        assert body["liveReview"] == {"available": True, "reason": None}

    def test_reports_what_can_be_deployed_so_no_client_carries_a_copy(self):
        assert client().get("/capabilities").json()["deployableTargets"] == [{"platform": "rhoai", "version": "3.6"}]

    def test_an_unavailable_reason_is_present_only_when_unavailable(self):
        body = client().get("/capabilities").json()
        assert all(body[name]["reason"] is None for name in ("match", "liveReview"))


class TestRoutes:
    def test_a_route_for_an_unavailable_capability_is_not_registered(self):
        offline = client(live=False)
        assert offline.get("/recipes/options").status_code == 200
        assert offline.post("/recipes/review", json={}).status_code == 404

        nothing = client(live=False, snapshot=False)
        assert nothing.get("/recipes/options").status_code == 404
        assert nothing.post("/recipes/match", json={}).status_code == 404
        assert nothing.get("/health").status_code == 200, "the service itself still answers"

    def test_matches_then_reviews_a_recipe(self):
        http = client()
        sel = selection(http)
        rows = http.post("/recipes/match", json=sel).json()
        assert [(r["recipe"], r["deployable"]) for r in rows] == [("chat-h200-tp8", True)]

        review = http.post("/recipes/review", json={**sel, "entryId": rows[0]["entryId"]})
        assert review.status_code == 200
        assert review.json()["source"] == "recipe"

    def test_include_widens_what_is_listed_and_rejects_anything_else(self):
        http = client()
        sel = selection(http)
        assert len(http.post("/recipes/match?include=older", json=sel).json()) == 2
        assert http.post("/recipes/match?include=bogus", json=sel).status_code == 422

    def test_never_sets_a_cache_header_that_would_keep_a_review(self):
        assert client().get("/recipes/options").headers["cache-control"] == "no-store"


class TestErrors:
    def test_a_stale_revision_is_a_coded_conflict(self):
        http = client()
        response = http.post("/recipes/match", json=selection(http, revision=b.pin("stale")))

        assert response.status_code == 409
        assert response.json()["code"] == "snapshot_changed"

    def test_a_blocked_review_carries_its_reasons(self):
        inventory = b.FakeInventory(CATALOG, blocked=["The approved network binding changed."])
        state = State(settings=Settings(), catalog=CATALOG, recipes=Recipes(CATALOG, b.make_snapshot(), inventory, PROJECT))
        http = TestClient(create_app(state, observe=False))
        sel = selection(http)
        entry_id = http.post("/recipes/match", json=sel).json()[0]["entryId"]
        response = http.post("/recipes/review", json={**sel, "entryId": entry_id})

        assert response.status_code == 409
        assert response.json() == {
            "code": "blocked",
            "message": "The approved network binding changed.",
            "details": {"reasons": ["The approved network binding changed."]},
        }

    def test_a_blank_project_matches_but_a_named_stranger_does_not(self):
        http = client()

        blank = http.post("/recipes/match", json=selection(http, project=""))
        stranger = http.post("/recipes/match", json=selection(http, project="elsewhere"))

        assert blank.status_code == 200 and blank.json()
        assert not any(row["deployable"] for row in blank.json())
        assert (stranger.status_code, stranger.json()["code"]) == (409, "project_mismatch")

    def test_a_review_that_is_not_deployable_is_a_coded_conflict(self):
        http = client()
        response = http.post(
            "/recipes/review", json={**selection(http), "entryId": '["chat","chat-older","rhoai","3.5"]'}
        )
        assert (response.status_code, response.json()["code"]) == (409, "not_deployable")

    def test_a_review_that_changed_is_refused_with_the_digest_the_reviewer_saw(self):
        http = client()
        sel = selection(http)
        entry_id = http.post("/recipes/match", json=sel).json()[0]["entryId"]
        response = http.post(
            "/recipes/review", json={**sel, "entryId": entry_id, "expectedReviewDigest": b.pin("another review")}
        )
        assert (response.status_code, response.json()["code"]) == (409, "review_changed")

    @pytest.mark.parametrize(
        "mutation",
        [
            {"extra": 1},  # unknown fields are refused, not ignored
            {"revision": "not-a-digest"},
            {"model": ""},
            {"project": "x" * 64},
            {"placement": "x" * 16385},
        ],
    )
    def test_refuses_a_malformed_selection(self, mutation):
        http = client()
        response = http.post("/recipes/match", json={**selection(http), **mutation})

        assert response.status_code == 422
        assert response.json()["code"] == "invalid_request"

    def test_refuses_edits_that_name_a_field_that_may_not_change(self):
        http = client()
        sel = selection(http)
        entry_id = http.post("/recipes/match", json=sel).json()[0]["entryId"]
        edits = {"name": "ok", "uri": "pvc://a/b", "displayName": "", "description": "", "namespace": "x"}
        response = http.post("/recipes/review", json={**sel, "entryId": entry_id, "edits": edits})

        assert response.status_code == 422 and response.json()["code"] == "invalid_request"

    def test_a_bad_edit_is_a_coded_refusal(self):
        http = client()
        sel = selection(http)
        entry_id = http.post("/recipes/match", json=sel).json()[0]["entryId"]
        edits = {"name": "Not A Name", "uri": "pvc://a/b", "displayName": "", "description": ""}
        response = http.post("/recipes/review", json={**sel, "entryId": entry_id, "edits": edits})

        assert (response.status_code, response.json()["code"]) == (422, "invalid_deployment_fields")

    def test_refuses_an_oversized_chunked_body_that_states_no_length(self):
        # A chunked request has no Content-Length, so only counting the bytes
        # received can stop it. The selection is valid; the padding is not.
        http = client()
        body = json.dumps(selection(http)).encode() + b" " * 64 * 1024

        def chunks():
            for start in range(0, len(body), 4096):
                yield body[start:start + 4096]

        response = http.post("/recipes/match", content=chunks(), headers={"content-type": "application/json"})

        assert response.status_code == 413
        assert response.json()["code"] == "invalid_request"
        assert response.headers["cache-control"] == "no-store"
        assert http.get("/health").status_code == 200, "the service survives the refusal"

    def test_accepts_a_small_chunked_body(self):
        http = client()
        body = json.dumps(selection(http)).encode()

        def chunks():
            yield body[:20]
            yield body[20:]

        response = http.post("/recipes/match", content=chunks(), headers={"content-type": "application/json"})

        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"

    def test_a_refused_body_is_never_cached(self):
        response = client().post(
            "/recipes/match", content=b"x" * 40_000, headers={"content-type": "application/json"}
        )
        assert response.status_code == 413 and response.headers["cache-control"] == "no-store"

    def test_an_unknown_include_is_a_coded_refusal_on_the_options_route(self):
        response = client().get("/recipes/options?include=unexpected")

        assert response.status_code == 422 and response.json()["code"] == "invalid_request"

    def test_refuses_an_oversized_body(self):
        http = client()
        response = http.post(
            "/recipes/match", content=b"x" * 40_000, headers={"content-type": "application/json"}
        )
        assert response.status_code == 413 and response.json()["code"] == "invalid_request"


class TestStartup:
    def write(self, tmp_path, *, catalog=None, snapshot=None, gz=True):
        path = tmp_path / ("catalog.json.gz" if gz else "catalog.json")
        raw = json.dumps(catalog if catalog is not None else CATALOG).encode()
        path.write_bytes(gzip.compress(raw) if gz else raw)
        import yaml

        snap = tmp_path / "snapshot.yaml"
        snap.write_text(yaml.safe_dump(snapshot if snapshot is not None else b.make_snapshot()))
        return path, snap

    def settings(self, catalog, snapshot, **env):
        return Settings.from_env({"CATALOG_PATH": str(catalog), "HARDWARE_SNAPSHOT_PATH": str(snapshot), **env})

    @pytest.mark.parametrize("gz", [True, False])
    def test_reads_a_catalog_compressed_or_not(self, tmp_path, gz):
        catalog, snapshot = self.write(tmp_path, gz=gz)
        state = build_state(self.settings(catalog, snapshot))

        assert state.recipes is not None
        assert capabilities_payload(state)["match"]["available"] is True

    def test_a_missing_catalog_turns_matching_off_with_the_reason(self, tmp_path):
        _, snapshot = self.write(tmp_path)
        state = build_state(self.settings(tmp_path / "absent.json.gz", snapshot))

        assert state.recipes is None
        reason = capabilities_payload(state)["match"]["reason"]
        assert "No recipe catalog could be read" in reason and "absent.json.gz" in reason

    def test_a_catalog_of_another_schema_is_refused_not_read(self, tmp_path):
        catalog, snapshot = self.write(tmp_path, catalog={**CATALOG, "schema_version": 3})
        state = build_state(self.settings(catalog, snapshot))

        assert state.recipes is None
        assert "schema version 3" in capabilities_payload(state)["match"]["reason"]

    def test_a_catalog_with_a_corrupt_compressed_stream_turns_matching_off_instead_of_stopping(self, tmp_path):
        # A valid gzip header over an invalid DEFLATE block raises zlib.error, not OSError.
        _, snapshot = self.write(tmp_path)
        broken = tmp_path / "broken.json.gz"
        broken.write_bytes(b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\x03" + b"\xff" * 32)

        state = build_state(self.settings(broken, snapshot))

        assert state.recipes is None
        assert "not valid JSON" in capabilities_payload(state)["match"]["reason"]

    def test_a_build_record_that_is_not_an_object_is_an_unusable_catalog_not_an_error(self, tmp_path):
        catalog, snapshot = self.write(tmp_path, catalog={**CATALOG, "build": "invalid"})
        state = build_state(self.settings(catalog, snapshot))

        assert state.catalog is None and "build record" in state.catalog_reason
        assert capabilities_payload(state)["inputs"]["catalog"] is None

    def test_an_empty_catalog_is_refused(self, tmp_path):
        catalog, snapshot = self.write(tmp_path, catalog={**CATALOG, "entries": []})
        assert "no entries" in build_state(self.settings(catalog, snapshot)).catalog_reason

    def test_a_snapshot_in_a_format_the_adapter_does_not_read_is_refused_not_guessed(self, tmp_path):
        bad = {**b.make_snapshot(), "apiVersion": "hardware.inference.openshift.io/v2"}
        catalog, snapshot = self.write(tmp_path, snapshot=bad)
        state = build_state(self.settings(catalog, snapshot))

        assert state.recipes is None
        assert "could not be used" in capabilities_payload(state)["match"]["reason"]

    def test_a_snapshot_that_was_altered_after_export_is_refused(self, tmp_path):
        tampered = b.make_snapshot()
        tampered["classes"][0]["nodeType"] = "renamed"
        catalog, snapshot = self.write(tmp_path, snapshot=tampered)

        assert build_state(self.settings(catalog, snapshot)).recipes is None

    def test_no_snapshot_is_offline_catalog_only(self, tmp_path):
        catalog, _ = self.write(tmp_path)
        state = build_state(Settings.from_env({"CATALOG_PATH": str(catalog)}))

        assert state.recipes is None and "HARDWARE_SNAPSHOT_PATH is unset" in state.match_reason

    def test_live_review_without_its_other_settings_is_off_with_the_reason(self, tmp_path):
        catalog, snapshot = self.write(tmp_path)
        state = build_state(self.settings(catalog, snapshot, INVENTORY_NAMESPACE="iha"))

        assert state.recipes is not None and not state.recipes.live_review
        assert "INVENTORY_NAMESPACE, TARGET_PROJECT and KUBECONFIG" in state.live_reason

    def test_an_invalid_target_project_names_that_setting_and_does_not_blame_the_snapshot(self, tmp_path):
        catalog, snapshot = self.write(tmp_path)
        state = build_state(self.settings(catalog, snapshot, TARGET_PROJECT="Team_A"))

        assert state.recipes is None
        assert "TARGET_PROJECT" in state.match_reason and "snapshot" not in state.match_reason

    def test_a_malformed_project_list_turns_matching_off(self, tmp_path):
        catalog, snapshot = self.write(tmp_path)
        state = build_state(self.settings(catalog, snapshot, ADDITIONAL_PROJECTS="not json"))

        assert state.recipes is None and "ADDITIONAL_PROJECTS" in state.match_reason
