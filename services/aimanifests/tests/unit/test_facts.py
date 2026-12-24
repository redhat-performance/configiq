# SPDX-License-Identifier: Apache-2.0

from copy import deepcopy

from tests import builders as b
from tools.api_service import hardware
from tools.api_service.facts import build_facts

GROUP = {"nodeType": "h200-8", "nodes": 2, "hardware": {"product": "NVIDIA-H200", "gpusPerNode": 8}}
ENTRY = b.entry("chat")


def facts(manifest=None, entry=ENTRY, recipe_uri=""):
    manifest = manifest or hardware.load_yaml(b.MANIFEST)
    rows = build_facts(manifest, entry=entry, group=GROUP, project="team", recipe_uri=recipe_uri)
    return {row["id"]: row for row in rows}


def test_reads_the_gpu_request_in_the_manifests_own_terms():
    assert facts()["hardware"]["value"] == "8 × nvidia.com/gpu per pod, 1 replica, on h200-8 (2 × 8 NVIDIA-H200)"


def test_a_pair_of_devices_is_not_called_a_gpu():
    manifest = hardware.load_yaml(b.MANIFEST)
    manifest["spec"]["template"]["containers"][0]["resources"]["limits"] = {"composite.dra.io/gpu-nic-pair": "8"}

    assert "composite.dra.io/gpu-nic-pair" in facts(manifest)["hardware"]["value"]


def test_says_so_when_the_manifest_states_no_gpu_request():
    manifest = hardware.load_yaml(b.MANIFEST)
    manifest["spec"]["template"]["containers"][0]["resources"] = {}
    row = facts(manifest)["hardware"]

    assert row["severity"] == "attention" and "does not state a GPU request" in row["explanation"]


def test_explains_how_the_weights_arrive_from_the_uri_scheme():
    assert "persistent volume claim" in facts()["weights"]["explanation"]
    manifest = hardware.load_yaml(b.MANIFEST)
    manifest["spec"]["model"]["uri"] = "hf://org/model"
    assert "Copied into the pod at startup" in facts(manifest)["weights"]["explanation"]
    manifest["spec"]["model"]["uri"] = "s3://bucket/model"
    assert "used as given" in facts(manifest)["weights"]["explanation"]


def test_flags_an_edited_location():
    manifest = hardware.load_yaml(b.MANIFEST)
    row = facts(manifest, recipe_uri="pvc://elsewhere/model")["weights"]

    assert row["severity"] == "attention" and "differs from the recipe's pvc://elsewhere/model" in row["explanation"]


def test_names_the_secret_the_namespace_must_hold():
    row = facts()["secret"]

    assert row["value"] == "hf-token (key HF_TOKEN)" and "must exist in team" in row["explanation"]


def test_an_unset_image_is_flagged_as_controller_selected():
    row = facts()["image"]

    assert row["value"] == "Controller-selected, not pinned" and row["severity"] == "attention"


def test_a_pinned_image_is_stated_plainly():
    manifest = hardware.load_yaml(b.MANIFEST)
    manifest["spec"]["template"]["containers"][0]["image"] = "registry.example/engine@sha256:" + "1" * 64

    assert facts(manifest)["image"] == {
        "id": "image", "label": "Image", "value": "registry.example/engine@sha256:" + "1" * 64,
        "severity": "info", "explanation": None,
    }


def test_derives_the_startup_budget_from_the_probe():
    assert facts()["startup"]["value"] == "Up to 40 minutes before a restart"


def test_only_validated_recipes_with_evidence_are_unflagged():
    entry = deepcopy(ENTRY)
    entry["maturity"] = "day-zero"
    entry["evidence"] = [{"result": {}}, {"result": {}}]
    rows = facts(entry=entry)

    assert rows["maturity"]["severity"] == "attention"
    assert rows["evidence"] == {"id": "evidence", "label": "Benchmark evidence", "value": "2 runs",
                                "severity": "info", "explanation": None}
    assert facts()["evidence"]["severity"] == "attention", "no published run is something to see"
    assert facts()["maturity"]["severity"] == "info"


def test_includes_a_placement_only_when_the_manifest_pins_one():
    assert "placement" not in facts()
    manifest = hardware.load_yaml(b.MANIFEST)
    manifest["spec"]["template"]["nodeSelector"] = {"zone": "a", "rack": "b"}

    assert facts(manifest)["placement"]["value"] == "rack=b, zone=a"
