# SPDX-License-Identifier: Apache-2.0

import pytest

from tests import builders as b
from tools.api_service import hardware
from tools.api_service.catalog import PRIVATE_IMAGE_MARKER
from tools.api_service.errors import ManifestsError
from tools.api_service.recipes import Recipes, parse_placement

PROJECT = "team"


def catalog(*extra):
    return b.make_catalog(
        b.entry("chat-h200-tp8"),
        b.entry("chat-older", version="3.5"),
        b.entry("chat-newer", version="3.7"),
        b.entry("chat-vllm", stack="vllm", version="v0.31.0"),
        *extra,
    )


def live(cat=None, **kwargs):
    cat = cat or catalog()
    inventory = b.FakeInventory(cat, **kwargs)
    return Recipes(cat, b.make_snapshot(), inventory, PROJECT, ["other"]), inventory


def selection(recipes, **overrides):
    return {"model": "chat", "project": PROJECT, "nodeType": "h200-8", "placement": "", "revision": recipes.revision, **overrides}


def exact_id():
    return '["chat","chat-h200-tp8","rhoai","3.6"]'


class TestWhatIsOffered:
    def test_shows_only_the_installed_release_unless_asked(self):
        recipes, _ = live()

        assert [e["identity"][1] for e in recipes.visible().values()] == ["chat-h200-tp8"]
        assert {e["identity"][1] for e in recipes.visible(["older"]).values()} == {"chat-h200-tp8", "chat-older"}
        assert {e["identity"][1] for e in recipes.visible(["newer"]).values()} == {"chat-h200-tp8", "chat-newer"}
        assert len(recipes.visible(["older", "newer"])) == 3

    def test_never_offers_a_recipe_for_another_stack(self):
        recipes, _ = live()

        assert all(e["identity"][2] == "rhoai" for e in recipes.visible(["older", "newer"]).values())

    def test_options_describe_the_snapshot_and_the_projects(self):
        recipes, _ = live()
        options = recipes.options()

        assert options["platform"] == "3.6"
        assert options["liveReview"] is True
        assert options["projects"] == ["other", PROJECT]
        assert options["project"] == PROJECT
        assert options["classes"] == [{"name": "h200-8", "product": "NVIDIA-H200", "gpus": 8, "nodes": 2}]
        assert options["models"] == ["chat"]
        assert options["revision"] == recipes.revision

    def test_cards_count_what_is_visible(self):
        recipes, _ = live()

        (card,) = recipes.options(["older"])["cards"]
        assert (card["id"], card["recipes"], card["runs"], card["precision"]) == ("chat", 2, 0, ["fp8"])

    def test_a_revision_names_the_catalog_the_snapshot_and_the_projects(self):
        recipes, _ = live()
        other = Recipes(catalog(), b.make_snapshot(), b.FakeInventory(catalog()), PROJECT, [])

        assert recipes.revision.startswith("sha256:")
        assert recipes.revision != other.revision


class TestMatching:
    def test_suggests_the_exact_release_first_and_deploys_only_what_is_eligible(self):
        recipes, _ = live()
        rows = recipes.match(selection(recipes), ["older", "newer"])
        by_recipe = {row["recipe"]: row for row in rows}

        assert rows[0]["recipe"] == "chat-h200-tp8", "the suggested recipe leads"
        exact = by_recipe["chat-h200-tp8"]
        assert (exact["decision"], exact["suggested"], exact["deployable"]) == ("compatible", True, True)
        assert exact["defaults"] == {"name": "glm-5-3-flash-h200-x8-mtp3", "uri": "pvc://glm53-flash-model/GLM-5.3-Flash",
                                     "displayName": "", "description": ""}
        older = by_recipe["chat-older"]
        assert older["decision"] == "compatible_with_warnings" and older["deployable"] is False
        newer = by_recipe["chat-newer"]
        assert newer["newer"] is True and newer["deployable"] is False

    def test_a_newer_recipe_offers_its_verified_source_but_cannot_be_deployed(self):
        recipes, _ = live()
        rows = {r["recipe"]: r for r in recipes.match(selection(recipes), ["newer"])}

        assert rows["chat-newer"]["sourceManifest"].startswith("apiVersion: serving.kserve.io/v1alpha2")
        assert rows["chat-newer"]["deployable"] is False

    def test_an_offline_instance_never_offers_a_deployment(self):
        recipes = Recipes(catalog(), b.make_snapshot())
        rows = recipes.match(selection(recipes, project=""), ["older", "newer"])

        assert rows and not any(row["deployable"] for row in rows)
        assert all(row["defaults"] is not None for row in rows if row["recipe"] == "chat-h200-tp8")

    def test_a_project_outside_the_configured_set_is_not_deployable(self):
        recipes, _ = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.match(selection(recipes, project="elsewhere"))
        assert caught.value.code == "project_mismatch"

    def test_a_reader_with_no_project_can_still_browse_where_live_review_is_on(self):
        # A reader who may not create anywhere matches with a blank project. That is
        # matching without a deployment target, so it is not a mismatch, and nothing
        # it returns can be deployed.
        recipes, _ = live()
        rows = recipes.match(selection(recipes, project=""), ["older", "newer"])

        assert rows and not any(row["deployable"] for row in rows)
        assert all(row["sourceManifest"] is not None for row in rows if row["recipe"] == "chat-h200-tp8")

    def test_a_blank_project_cannot_be_reviewed(self):
        recipes, inventory = live()
        entry_id = next(r["entryId"] for r in recipes.match(selection(recipes)) if r["deployable"])

        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes, project=""), entry_id)

        assert caught.value.code == "not_deployable"
        assert inventory.calls == []

    def test_a_release_the_adapter_cannot_render_is_never_deployable(self):
        # The cluster runs 3.7 and a 3.7 recipe is an exact match, but the pinned
        # adapter renders only the releases in DEPLOYABLE_TARGETS.
        cat = b.make_catalog(b.entry("chat-37", version="3.7"))
        recipes = Recipes(cat, b.make_snapshot(version="3.7"), b.FakeInventory(cat), PROJECT)
        (row,) = recipes.match(selection(recipes))

        assert row["decision"] == "compatible" and row["suggested"] is True
        assert row["deployable"] is False
        assert ("rhoai", "3.7") not in hardware.DEPLOYABLE_TARGETS

    def test_a_private_image_placeholder_is_never_offered(self):
        body = b.MANIFEST + f"\n# image: registry.{PRIVATE_IMAGE_MARKER}/model:rc\n".encode()
        cat = b.make_catalog(b.entry("chat-private", body=body))
        recipes = Recipes(cat, b.make_snapshot(), b.FakeInventory(cat), PROJECT)
        (row,) = recipes.match(selection(recipes))

        assert row["deployable"] is False
        assert row["sourceManifest"] is None and row["defaults"] is None
        assert any(r["code"] == "private_image" for r in row["reasons"])

    def test_an_artifact_that_does_not_match_its_digest_is_screened_but_never_shown(self):
        entry = b.entry("chat-tampered")
        entry["artifacts"][0]["sha256"] = "0" * 64
        cat = b.make_catalog(entry)
        recipes = Recipes(cat, b.make_snapshot(), b.FakeInventory(cat), PROJECT)
        (row,) = recipes.match(selection(recipes))

        # The recipe is still listed with the adapter's verdict, but its YAML, which
        # cannot be verified, is neither shown nor deployable.
        assert row["decision"] == "indeterminate"
        assert row["sourceManifest"] is None and row["defaults"] is None
        assert row["deployable"] is False

    def test_refuses_a_selection_pinned_to_another_revision(self):
        recipes, _ = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.match(selection(recipes, revision=b.pin("stale")))
        assert caught.value.code == "snapshot_changed"

    def test_refuses_unknown_hardware(self):
        recipes, _ = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.match(selection(recipes, nodeType="nope"))
        assert caught.value.code == "invalid_request"

    def test_a_model_with_no_recipes_returns_an_empty_list(self):
        recipes, _ = live()
        assert recipes.match(selection(recipes, model="absent")) == []


class TestPlacement:
    def test_maps_the_four_constraint_kinds(self):
        parsed = parse_placement("nodeSelector:\n  zone: a\nroleSelectors:\n  worker:\n    rack: b\n")

        assert parsed == {"node_selector": {"zone": "a"}, "role_selectors": {"worker": {"rack": "b"}}}

    def test_blank_means_no_constraints(self):
        assert parse_placement("  \n") == {}

    @pytest.mark.parametrize("text", ["unknown: {}", "nodeSelector: a", "- list", "nodeSelector: {", "requiredAffinity: 3"])
    def test_refuses_anything_else(self, text):
        with pytest.raises(ManifestsError) as caught:
            parse_placement(text)
        assert caught.value.code == "invalid_request"


class TestReview:
    def test_returns_the_adapted_manifest_with_what_a_reviewer_needs(self):
        recipes, inventory = live()
        review = recipes.review(selection(recipes), exact_id())

        assert review["source"] == "recipe"
        assert review["manifest"]["metadata"]["namespace"] == PROJECT
        assert review["yaml"].startswith("apiVersion:")
        assert review["digest"].startswith("sha256:") and review["reviewDigest"].startswith("sha256:")
        assert {c["id"]: c["status"] for c in review["checks"]} == {
            "artifact-verified": "passed", "manifest-digest": "passed", "catalog-digest": "passed",
            "binding-revision": "passed", "placement-revision": "skipped",
        }
        assert review["warnings"] == ["Single-node placement."]
        provenance = review["provenance"]
        assert provenance["adapter"] == hardware.ADAPTER_VERSION
        assert provenance["catalog"]["revision"] == b.SHA
        assert provenance["snapshot"]["capturedAt"] == "2026-12-22T00:00:00Z"
        assert provenance["revision"] == recipes.revision
        call = inventory.calls[0]
        assert call["node_type"] == "h200-8" and call["project"] == PROJECT
        assert call["expected_revision"] == recipes.report["classes"][0]["decisionId"]

    def test_an_edit_changes_only_the_three_fields_and_says_so(self):
        recipes, _ = live()
        edits = {"name": "chat-prod", "uri": "pvc://weights/chat", "displayName": "Chat", "description": ""}
        review = recipes.review(selection(recipes), exact_id(), edits)

        assert review["manifest"]["metadata"]["name"] == "chat-prod"
        assert review["manifest"]["spec"]["model"]["uri"] == "pvc://weights/chat"
        assert "deployment" in review["changes"] and "pvc://weights/chat" in review["changes"]
        assert "The model URI differs from the recipe. Make sure it points to the same checkpoint." in review["warnings"]
        assert {c["id"]: c["status"] for c in review["checks"]}["edits-applied"] == "passed"
        weights = next(f for f in review["facts"] if f["id"] == "weights")
        assert "differs from the recipe" in weights["explanation"]

    def test_editing_nothing_is_recorded_as_skipped(self):
        recipes, _ = live()
        recipe = recipes.match(selection(recipes))[0]
        review = recipes.review(selection(recipes), exact_id(), recipe["defaults"])

        assert {c["id"]: c["status"] for c in review["checks"]}["edits-applied"] == "skipped"

    def test_refuses_an_invalid_edit_before_returning_anything(self):
        recipes, _ = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), exact_id(), {"name": "Bad Name", "uri": "pvc://a/b", "displayName": "", "description": ""})
        assert caught.value.code == "invalid_deployment_fields"

    def test_the_same_review_has_the_same_digests(self):
        recipes, _ = live()
        first = recipes.review(selection(recipes), exact_id())
        second = recipes.review(selection(recipes), exact_id())

        assert (first["digest"], first["reviewDigest"]) == (second["digest"], second["reviewDigest"])

    def test_a_changed_hardware_decision_changes_the_review_even_when_the_yaml_is_identical(self):
        recipes, inventory = live()
        before = recipes.review(selection(recipes), exact_id())
        inventory.evaluated = b.pin("a different approval")
        after = recipes.review(selection(recipes), exact_id())

        assert before["digest"] == after["digest"], "the manifest itself did not change"
        assert before["reviewDigest"] != after["reviewDigest"]
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), exact_id(), None, before["reviewDigest"])
        assert caught.value.code == "review_changed"

    def test_accepts_a_review_the_reviewer_was_shown(self):
        recipes, _ = live()
        shown = recipes.review(selection(recipes), exact_id())

        again = recipes.review(selection(recipes), exact_id(), None, shown["reviewDigest"])
        assert again["reviewDigest"] == shown["reviewDigest"]

    def test_refuses_when_the_approval_drifted_between_screening_and_render(self):
        recipes, _ = live(drift="binding")
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), exact_id())
        assert caught.value.code == "review_changed"

    def test_reports_why_the_live_inventory_blocked_it(self):
        recipes, _ = live(blocked=["The approved network binding changed."])
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), exact_id())

        assert caught.value.code == "blocked"
        assert caught.value.details == {"reasons": ["The approved network binding changed."]}

    def test_never_reaches_the_renderer_for_what_cannot_be_deployed(self):
        recipes, inventory = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), '["chat","chat-older","rhoai","3.5"]')

        assert caught.value.code == "not_deployable"
        assert inventory.calls == []

    def test_an_unknown_recipe_is_an_invalid_request(self):
        recipes, inventory = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), '["chat","no-such","rhoai","3.6"]')

        assert caught.value.code == "invalid_request" and inventory.calls == []

    def test_refuses_a_stale_revision_before_asking_the_inventory(self):
        recipes, inventory = live()
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes, revision=b.pin("old")), exact_id())

        assert caught.value.code == "snapshot_changed" and inventory.calls == []

    def test_a_failure_to_read_the_inventory_is_reported_not_swallowed(self):
        recipes, inventory = live()

        def boom(*args, **kwargs):
            raise hardware.InventoryError("forbidden")

        inventory.render = boom
        with pytest.raises(ManifestsError) as caught:
            recipes.review(selection(recipes), exact_id())

        assert caught.value.code == "live_review_unavailable"


def test_live_review_needs_a_fixed_project():
    cat = catalog()
    with pytest.raises(ValueError, match="fixed target project"):
        Recipes(cat, b.make_snapshot(), b.FakeInventory(cat))
