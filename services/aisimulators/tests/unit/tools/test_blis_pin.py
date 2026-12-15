"""Tests for the BLIS pin smoke gate's static contract.

The gate pulls a container image, so the suite cannot make it cheap. These tests
cover the half that needs no registry: that the Containerfile the gate reads
still agrees with the runtime defaults the image states, and that a version or
catalog report the gate would reject is rejected with the fact that was wrong.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path
from typing import Any

import pytest

from tools.api_service.blis import runtime as blis_runtime

SERVICE_ROOT = Path(__file__).resolve().parents[3]
GATE_PATH = SERVICE_ROOT / "scripts" / "smoke_blis_pin.py"


def _load_gate() -> Any:
    spec = importlib.util.spec_from_file_location("smoke_blis_pin", GATE_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    # Dataclasses resolve their module through sys.modules while the class body
    # runs, so the module has to be registered before it is executed.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


gate = _load_gate()


def _pin(version: str = "0.19.1", *, image: str | None = None) -> Any:
    return gate.BlisPin(
        image=image or f"example.invalid/blis:v{version}",
        digest=f"sha256:{'0' * 64}",
        version=version,
        commit="a" * 40,
    )


def test_the_image_pin_matches_the_runtime_defaults():
    """A pin bump has to move the Containerfile and runtime.py together."""
    pin = gate.parse_containerfile()

    assert pin.commit == blis_runtime.DEFAULT_BLIS_COMMIT
    assert pin.version == blis_runtime.DEFAULT_BLIS_VERSION
    assert pin.release == blis_runtime.DEFAULT_BLIS_RELEASE


def test_the_pin_names_a_published_release_image_by_digest():
    pin = gate.parse_containerfile()

    assert re.fullmatch(r"ghcr\.io/[a-z0-9._/-]+:v\d+\.\d+\.\d+", pin.image)
    assert re.fullmatch(r"sha256:[0-9a-f]{64}", pin.digest)
    assert re.fullmatch(r"[0-9a-f]{40}", pin.commit)
    # The pull resolves the digest, so the tag cannot move the pin.
    assert pin.reference == f"{pin.image}@{pin.digest}"


def test_the_image_tag_states_the_release_the_image_reports():
    pin = gate.parse_containerfile()

    assert re.fullmatch(r"\d+\.\d+\.\d+", pin.version)
    assert pin.release == f"v{pin.version}"
    assert pin.image.endswith(f":{pin.release}")


def test_a_containerfile_without_the_pin_is_rejected(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text("ARG BLIS_COMMIT=abc\n")

    with pytest.raises(gate.SmokeFailure, match="BLIS_IMAGE"):
        gate.parse_containerfile(containerfile)


def test_a_containerfile_whose_stages_disagree_is_rejected(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(gate.DEFAULT_CONTAINERFILE.read_text() + "\nARG BLIS_VERSION=9.9.9\n")

    with pytest.raises(gate.SmokeFailure, match="BLIS_VERSION"):
        gate.parse_containerfile(containerfile)


def test_a_pin_whose_image_tag_and_version_differ_is_rejected(tmp_path: Path):
    major, minor, patch = gate.parse_containerfile().version.split(".")
    # Any other version breaks the agreement between the tag and BLIS_VERSION.
    other = f"{major}.{minor}.{int(patch) + 1}"
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(
        gate.DEFAULT_CONTAINERFILE.read_text().replace(
            f"ARG BLIS_VERSION={major}.{minor}.{patch}", f"ARG BLIS_VERSION={other}"
        )
    )

    with pytest.raises(gate.SmokeFailure, match="have to agree"):
        gate.parse_containerfile(containerfile)


def test_a_pin_that_does_not_copy_the_image_by_digest_is_rejected(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(
        gate.DEFAULT_CONTAINERFILE.read_text().replace(
            "FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis", "FROM ${BLIS_IMAGE} AS blis"
        )
    )

    with pytest.raises(gate.SmokeFailure, match="has to copy the pinned image"):
        gate.parse_containerfile(containerfile)


def test_a_pin_that_survives_only_in_a_comment_is_rejected(tmp_path: Path):
    """The gate reads instructions, so a commented pin cannot stand in for one."""
    original = gate.DEFAULT_CONTAINERFILE.read_text()
    commented = original.replace(
        "FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis",
        "# FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis\nFROM ${BLIS_IMAGE} AS blis",
    )
    assert commented != original
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(commented)

    with pytest.raises(gate.SmokeFailure, match="has to copy the pinned image"):
        gate.parse_containerfile(containerfile)


def test_an_active_pin_with_a_trailing_comment_still_copies_by_digest(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(
        gate.DEFAULT_CONTAINERFILE.read_text().replace(
            "FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis",
            "FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis  # pinned release",
        )
    )

    assert gate.parse_containerfile(containerfile).digest.startswith("sha256:")


def test_a_report_that_hangs_fails_instead_of_waiting(monkeypatch: pytest.MonkeyPatch):
    def hang(*args: Any, **kwargs: Any) -> None:
        raise gate.subprocess.TimeoutExpired(["blis"], gate._REPORT_TIMEOUT_SECONDS)

    monkeypatch.setattr(gate.subprocess, "run", hang)

    with pytest.raises(gate.SmokeFailure, match="timed out"):
        gate._blis_json(Path("/bin/true"), "version")


def _completed(command: list[str], returncode: int = 0, stdout: str = "", stderr: str = "") -> Any:
    return gate.subprocess.CompletedProcess(command, returncode, stdout, stderr)


def _catalog_with_tdp() -> dict[str, Any]:
    return {
        "models": [{"name": "yi-34b"}],
        "chips": [{"name": "h100", "tdp_watts": 700}],
        "fabrics": [{"name": "roce-200g"}],
    }


def test_the_catalog_schema_is_skipped_when_the_build_publishes_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    def run(command: list[str], **kwargs: Any) -> Any:
        return _completed(command, 2, stderr='no schema for document "catalog"')

    monkeypatch.setattr(gate.subprocess, "run", run)

    gate.check_catalog_schema(Path("/opt/blis"), _catalog_with_tdp(), tmp_path)

    assert not (tmp_path / "catalog.json").exists()


def test_the_catalog_schema_validates_the_report_the_build_prints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    calls: list[list[str]] = []

    def run(command: list[str], **kwargs: Any) -> Any:
        calls.append(command)
        return _completed(command, 0, "catalog contract ok" if command[2] == "validate" else "{}")

    monkeypatch.setattr(gate.subprocess, "run", run)

    gate.check_catalog_schema(Path("/opt/blis"), _catalog_with_tdp(), tmp_path)

    document = tmp_path / "catalog.json"
    assert calls == [
        ["/opt/blis", "schema", "catalog"],
        ["/opt/blis", "schema", "validate", "catalog", str(document)],
    ]
    assert json.loads(document.read_text()) == _catalog_with_tdp()


def test_a_catalog_report_the_build_refuses_fails_the_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    def run(command: list[str], **kwargs: Any) -> Any:
        if command[2] == "validate":
            return _completed(command, 1, stderr="catalog: models[0] names no model")
        return _completed(command, 0, "{}")

    monkeypatch.setattr(gate.subprocess, "run", run)

    with pytest.raises(gate.SmokeFailure, match="refused its own catalog report"):
        gate.check_catalog_schema(Path("/opt/blis"), _catalog_with_tdp(), tmp_path)


def test_a_broken_schema_command_is_not_mistaken_for_a_missing_document(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    def run(command: list[str], **kwargs: Any) -> Any:
        return _completed(command, 2, stderr="panic: embedded schema unreadable")

    monkeypatch.setattr(gate.subprocess, "run", run)

    with pytest.raises(gate.SmokeFailure, match="blis schema catalog failed"):
        gate.check_catalog_schema(Path("/opt/blis"), _catalog_with_tdp(), tmp_path)


def _version_report(inference_sim: str, engines: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "inference_sim": inference_sim,
        "engines": engines
        if engines is not None
        else [{"kind": "vllm", "kernel_behaviour_version": "0.31.0", "roles": ["colocated", "prefill", "decode"]}],
    }


def test_a_binary_that_reports_only_the_release_tag_is_accepted():
    # A build that does stamp itself prints its tag and no build suffix.
    pin = _pin("0.21.0")

    assert pin.release == "v0.21.0"
    releases = gate.check_version(_version_report("v0.21.0"), pin)

    assert releases == {"vllm": "0.31.0"}


def test_the_pinned_release_with_its_commit_is_accepted():
    """A binary that states the pinned commit after `+` still passes."""
    pin = gate.parse_containerfile()

    releases = gate.check_version(_version_report(f"v{pin.version}+{pin.commit}"), pin)

    assert releases == {"vllm": "0.31.0"}


def test_a_release_image_that_does_not_stamp_its_build_is_accepted():
    # The published image is built without VCS stamping, so its binary reports
    # `unknown`; the image's own labels are the release proof.
    pin = gate.parse_containerfile()

    releases = gate.check_version(_version_report("unknown"), pin, image_labels=True)

    assert releases == {"vllm": "0.31.0"}


def test_an_unstamped_binary_without_label_proof_is_rejected():
    # A supplied binary that names no build identity has nothing to prove it is
    # the pin, so the gate refuses it rather than trusting the caller.
    with pytest.raises(gate.SmokeFailure, match="no build identity"):
        gate.check_version(_version_report("unknown"), gate.parse_containerfile())


def _labels(*, version: str = "v0.19.1", revision: str = "a" * 40) -> dict[str, str]:
    return {
        "org.opencontainers.image.version": version,
        "org.opencontainers.image.revision": revision,
    }


def test_the_image_labels_that_match_the_pin_are_accepted():
    assert gate._check_image_labels(_pin(), _labels()) == ("v0.19.1", "a" * 40)


@pytest.mark.parametrize("missing", ["org.opencontainers.image.version", "org.opencontainers.image.revision"])
def test_an_image_without_its_provenance_labels_is_rejected(missing: str):
    labels = _labels()
    del labels[missing]

    with pytest.raises(gate.SmokeFailure, match="label"):
        gate._check_image_labels(_pin(), labels)


def test_image_labels_for_another_release_are_rejected():
    with pytest.raises(gate.SmokeFailure, match="BLIS_VERSION"):
        gate._check_image_labels(_pin(), _labels(version="v0.19.2"))


def test_image_labels_for_another_commit_are_rejected():
    with pytest.raises(gate.SmokeFailure, match="BLIS_COMMIT"):
        gate._check_image_labels(_pin(), _labels(revision="b" * 40))


def test_a_hung_cleanup_does_not_replace_the_copy_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """The copy that failed is the failure to report, not the cleanup after it."""

    def fake_run(command: list[str], **kwargs: Any) -> Any:
        if "inspect" in command:
            return _completed(command, stdout=json.dumps(_labels()))
        if "create" in command:
            return _completed(command, stdout="container-id\n")
        if "cp" in command:
            raise gate.SmokeFailure("cp failed")
        return _completed(command)

    def hang(*args: Any, **kwargs: Any) -> None:
        raise gate.subprocess.TimeoutExpired(["podman"], gate._REPORT_TIMEOUT_SECONDS)

    monkeypatch.setattr(gate, "_container_engine", lambda: "podman")
    monkeypatch.setattr(gate, "_run", fake_run)
    monkeypatch.setattr(gate.subprocess, "run", hang)

    with pytest.raises(gate.SmokeFailure, match="cp failed"):
        gate.pull_pinned_binary(_pin(), tmp_path)


@pytest.mark.parametrize("roles", [[None], ["colocated", ""], ["colocated", 1]])
def test_a_serving_role_that_is_not_a_name_is_rejected(roles: list[Any]):
    engine = {"kind": "vllm", "kernel_behaviour_version": "0.31.0", "roles": roles}

    with pytest.raises(gate.SmokeFailure, match="serving role"):
        gate.check_version(_version_report("v0.19.1", [engine]), _pin())


def _catalog(tdp_watts: Any) -> dict[str, Any]:
    return {
        "models": [{"name": "yi-34b"}],
        "chips": [{"name": "h100", "tdp_watts": tdp_watts}],
        "fabrics": [{"name": "roce-200g"}],
    }


@pytest.mark.parametrize("tdp_watts", [700, 700.5])
def test_a_catalog_chip_may_state_board_power_as_a_positive_number(tdp_watts: Any):
    gate.check_catalog(_catalog(tdp_watts))


@pytest.mark.parametrize("tdp_watts", ["700", 0, -1, True, None])
def test_a_board_power_the_adapter_cannot_read_is_rejected(tdp_watts: Any):
    with pytest.raises(gate.SmokeFailure, match="board power"):
        gate.check_catalog(_catalog(tdp_watts))


def test_board_power_on_a_chip_the_adapter_discards_is_not_enough():
    catalog = _catalog(None)
    catalog["chips"] = [{"name": "h100", "tdp_watts": None}, {"tdp_watts": 700}]

    with pytest.raises(gate.SmokeFailure, match="board power"):
        gate.check_catalog(catalog)


def test_a_version_that_does_not_match_the_pin_is_rejected():
    pin = _pin("0.19.2")

    with pytest.raises(gate.SmokeFailure, match="BLIS_VERSION"):
        gate.check_version(_version_report("v0.19.3"), pin)


def test_a_build_suffix_from_another_commit_is_rejected():
    pin = _pin("0.19.2")

    with pytest.raises(gate.SmokeFailure, match="commit 'bbbbbbbbbbbb'"):
        gate.check_version(_version_report(f"v0.19.2+{'b' * 12}"), pin)


def test_an_engine_without_a_modelled_release_is_rejected():
    with pytest.raises(gate.SmokeFailure, match="modelled release"):
        gate.check_version(_version_report("v0.19.1", [{"kind": "vllm", "roles": ["colocated"]}]), _pin())
