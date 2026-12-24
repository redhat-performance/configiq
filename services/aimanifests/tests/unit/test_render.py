# SPDX-License-Identifier: Apache-2.0

"""The `render` capability: reported, gated, and sharing the review shape with recipes."""

import copy
import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from tests import builders as b
from tests.openapi_app import full_app
from tools.api_service import schemas
from tools.api_service.app import State, capabilities_payload, create_app
from tools.api_service.deploy import models as deploy_models
from tools.api_service.deploy import routes
from tools.api_service.deploy.catalog import TARGETS
from tools.api_service.settings import Settings


def client(**state) -> TestClient:
    return TestClient(create_app(State(settings=Settings(), **state), observe=False))


class TestCapability:
    def test_render_is_reported_available_when_nothing_is_wrong(self):
        assert client().get("/capabilities").json()["render"] == {"available": True, "reason": None}

    def test_render_is_independent_of_the_catalog_and_the_snapshot(self):
        body = client(match_reason="No hardware snapshot is configured.").get("/capabilities").json()

        assert body["match"]["available"] is False
        assert body["render"]["available"] is True

    def test_an_unavailable_render_says_why_and_registers_no_route(self):
        http = client(render_reason="The aisim SDK is not installed in this deployment.")

        assert http.get("/capabilities").json()["render"] == {
            "available": False, "reason": "The aisim SDK is not installed in this deployment.",
        }
        assert http.get("/deploy/targets").status_code == 404
        assert http.post("/deploy", json=b.deploy_request()).status_code == 404

    def test_the_other_capabilities_keep_working_when_render_is_off(self):
        http = client(render_reason="off")

        assert http.get("/health").status_code == 200
        assert http.get("/capabilities").status_code == 200

    def test_render_needs_the_sdk(self, monkeypatch):
        monkeypatch.setattr(routes.importlib.util, "find_spec", lambda name: None)

        assert "aisim SDK is not installed" in routes.unavailable_reason()

    def test_render_is_off_only_when_no_target_can_render(self, monkeypatch):
        monkeypatch.setattr(routes.importlib.util, "find_spec", lambda name: object())
        monkeypatch.setattr(type(TARGETS["llminferenceservice"]), "unavailable_reason", lambda self: "nothing here")

        reason = routes.unavailable_reason()

        assert reason is not None and "No deployment target is available" in reason and "llm-d: nothing here" in reason

    def test_the_capability_is_declared_in_the_contract(self):
        assert "render" in schemas.Capabilities.model_fields
        assert capabilities_payload(State(settings=Settings()))["render"] == {"available": True, "reason": None}


class TestEvaluatedReview:
    def render(self, **changes):
        body = {**b.deploy_request(), **changes}
        response = client().post("/deploy", json=body)
        assert response.status_code == 200, response.text
        return response.json()

    def test_the_review_is_the_object_the_artifact_creates(self):
        artifact = self.render()
        review = artifact["review"]
        shown = next(item["contents"] for item in artifact["files"] if item["path"] == "manifest.yaml")

        assert review["source"] == "evaluated"
        assert review["manifest"] == artifact["manifest"]
        # Download and Deploy show the same bytes.
        assert review["yaml"] == shown
        assert review["checks"] == artifact["checks"]
        assert review["warnings"] == artifact["warnings"]

    def test_it_has_every_field_a_recipe_review_has(self):
        recipe = set(schemas.Review.model_fields)
        evaluated = set(deploy_models.EvaluatedReview.model_fields)

        assert evaluated == recipe

    def test_the_digests_are_stable_and_tied_to_what_is_shown(self):
        first = self.render()["review"]
        again = self.render()["review"]
        other_image = self.render(image="registry.example/vllm:1", allow_engine_version_mismatch=True)["review"]

        assert first["digest"] == again["digest"] and first["reviewDigest"] == again["reviewDigest"]
        assert other_image["digest"] != first["digest"]
        assert other_image["reviewDigest"] != first["reviewDigest"]

    def test_the_review_digest_covers_the_facts_and_not_only_the_manifest(self):
        base = self.render()["review"]
        longer = self.render(isl=8000)["review"]

        # The workload does not change the object, only what the reviewer is told about it.
        assert longer["digest"] == base["digest"]
        assert longer["reviewDigest"] != base["reviewDigest"]

    def test_stated_placement_is_a_fact_not_a_default(self):
        base = {item["id"]: item for item in self.render()["review"]["facts"]}["placement"]
        stated = {
            item["id"]: item
            for item in self.render(node_selector={"nvidia.com/gpu.product": "H200"})["review"]["facts"]
        }["placement"]

        assert base["severity"] == "attention" and base["value"] == "Decided by the platform"
        assert stated["severity"] == "info" and "nvidia.com/gpu.product=H200" in stated["value"]

    def test_facts_state_what_a_reviewer_must_check(self):
        facts = {item["id"]: item for item in self.render()["review"]["facts"]}

        assert facts["image"]["value"] == "Platform default" and facts["image"]["severity"] == "attention"
        assert facts["model-source"]["value"] == "pvc://models/Qwen3-32B" and facts["model-source"]["severity"] == "info"
        assert facts["evaluated-release"]["value"] == "vllm 0.31.0"
        assert facts["startup"]["value"].endswith(" s")
        assert "4000 input and 1000 output tokens" in facts["workload"]["value"]
        assert "2 replica(s), tensor parallel 2" in facts["topology"]["value"]

    def test_a_copied_source_asks_the_reviewer_to_confirm_it_is_reachable(self):
        facts = {item["id"]: item for item in self.render(model={"uri": "s3://bucket/qwen"})["review"]["facts"]}

        assert facts["model-source"]["severity"] == "attention"
        assert "reachable from the cluster" in facts["model-source"]["explanation"]
        assert facts["startup"]["value"] == "None" and facts["startup"]["severity"] == "attention"

    def test_it_states_where_it_was_rendered_and_what_it_was_checked_against(self):
        provenance = self.render()["review"]["provenance"]

        assert provenance["renderer"] == {"name": "aimanifests", "version": "0.1.0"}
        assert provenance["target"] == "llminferenceservice"
        assert provenance["pins"]["api"] == "serving.kserve.io/v1alpha2"

    def test_the_response_validates_against_the_declared_contract(self):
        deploy_models.DeployArtifact.model_validate(self.render())

    def test_a_target_with_no_single_object_has_no_review(self):
        pytest.importorskip("aisim_core", reason="the aisim SDK is not installed")
        request = copy.deepcopy(b.deploy_request())
        request.update(target="dynamo-dgd")
        request["engine"]["backend_version"] = TARGETS["dynamo-dgd"].engine_versions[0]
        del request["model"]

        response = client().post("/deploy", json=request)

        assert response.status_code == 200, response.text
        assert response.json()["manifest"] is None and response.json()["review"] is None


class TestMovedContract:
    """What a caller that moved from AISimulators relied on."""

    def test_a_validation_error_keeps_the_detail_body(self):
        response = client().post("/deploy", json={"target": "llminferenceservice"})

        assert response.status_code == 422
        assert isinstance(response.json()["detail"], list)

    def test_an_unknown_target_keeps_the_detail_body_and_lists_the_choices(self):
        response = client().post("/deploy", json={**b.deploy_request(), "target": "nope"})

        assert response.status_code == 404
        assert "choose one of" in response.json()["detail"]

    def test_the_recipes_routes_keep_their_coded_errors(self):
        response = TestClient(full_app()).post("/recipes/match", json={})

        assert response.status_code == 422
        assert response.json()["code"] == "invalid_request"

    def test_a_request_may_carry_a_model_config_larger_than_other_requests(self):
        config = {"architectures": ["LlamaForCausalLM"], "padding": "x" * (100 * 1024)}
        response = client().post("/deploy", json={**b.deploy_request(), "model_config_data": config})

        assert response.status_code != 413

    def test_but_not_an_unbounded_one(self):
        config = {"padding": "x" * (2 * 1024 * 1024)}
        response = client().post("/deploy", json={**b.deploy_request(), "model_config_data": config})

        assert response.status_code == 413
        assert response.json()["code"] == "invalid_request"

    def test_other_routes_keep_the_small_limit(self):
        response = TestClient(full_app()).post("/recipes/match", json={"model": "x" * (64 * 1024)})

        assert response.status_code == 413

    def test_the_zip_is_the_same_files(self):
        http = client()
        as_json = http.post("/deploy", json=b.deploy_request()).json()
        archive = http.post("/deploy?format=zip", json=b.deploy_request())

        assert archive.headers["content-type"] == "application/zip"
        with zipfile.ZipFile(io.BytesIO(archive.content)) as bundle:
            assert sorted(bundle.namelist()) == sorted(item["path"] for item in as_json["files"])


class TestSmokeRequests:
    """The requests the image smoke posts must stay renderable."""

    @pytest.mark.parametrize("name", ["llminferenceservice", "llm-d", "dynamo-dgd"])
    def test_each_renders(self, name):
        import json
        from pathlib import Path

        if name != "llminferenceservice":
            pytest.importorskip("aisim_core", reason="the aisim SDK is not installed")
        body = json.loads((Path(__file__).parents[1] / "fixtures" / "deploy-requests" / f"{name}.json").read_text())
        if name == "llm-d" and TARGETS["llm-d"].unavailable_reason() is not None:
            pytest.skip(TARGETS["llm-d"].unavailable_reason())

        response = client().post("/deploy", json=body)

        assert response.status_code == 200, response.text
        assert response.json()["target"] == name
