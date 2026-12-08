"""Tests for the BLIS pin smoke gate's static contract.

The gate builds a Go program, so the suite cannot make it cheap. These tests
cover the half that needs no toolchain: that the Containerfile the gate reads
still agrees with the runtime defaults the image reports, and that a version or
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


def _pin(version: str = "0.19.1", *, base_tag: str = "v0.19.1") -> Any:
    return gate.BlisPin(
        repository="https://example.invalid/blis.git",
        commit="a" * 40,
        base_tag=base_tag,
        fetch_depth="25",
        go_version="1.27.2",
        version=version,
    )


def test_the_image_pin_matches_the_runtime_defaults():
    """A pin bump has to move the Containerfile and runtime.py together."""
    pin = gate.parse_containerfile()

    assert pin.commit == blis_runtime.DEFAULT_BLIS_COMMIT
    assert pin.version == blis_runtime.DEFAULT_BLIS_VERSION
    assert pin.base_tag == blis_runtime.DEFAULT_BLIS_RELEASE
    assert pin.release == blis_runtime.DEFAULT_BLIS_RELEASE


def test_the_pin_names_where_and_how_to_build():
    pin = gate.parse_containerfile()

    assert pin.repository.startswith("https://")
    assert pin.repository.endswith(".git")
    assert re.fullmatch(r"[0-9a-f]{40}", pin.commit)
    assert pin.base_tag.startswith("v")
    assert re.fullmatch(r"\d+\.\d+\.\d+", pin.go_version)
    # The pseudo-version's toolchain derives the commit against the base tag, so
    # a single-commit fetch cannot produce the version the image states.
    assert int(pin.fetch_depth) > 1


def test_the_pin_version_states_what_the_build_will_print():
    """A pseudo-version names the commit; a release build names its tag."""
    pin = gate.parse_containerfile()

    if "-0." in pin.version:
        assert pin.version.endswith(f"-{pin.commit[:12]}")
        assert pin.release == pin.base_tag
    else:
        assert re.fullmatch(r"\d+\.\d+\.\d+", pin.version)
        assert pin.release == f"v{pin.version}"


def test_a_containerfile_without_the_pin_is_rejected(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text("ARG BLIS_COMMIT=abc\n")

    with pytest.raises(gate.SmokeFailure, match="BLIS_REPOSITORY"):
        gate.parse_containerfile(containerfile)


def test_a_containerfile_whose_stages_disagree_is_rejected(tmp_path: Path):
    containerfile = tmp_path / "Containerfile"
    containerfile.write_text(gate.DEFAULT_CONTAINERFILE.read_text() + "\nARG BLIS_BASE_TAG=v9.9.9\n")

    with pytest.raises(gate.SmokeFailure, match="BLIS_BASE_TAG"):
        gate.parse_containerfile(containerfile)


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


def test_a_release_build_reports_its_tag_without_a_commit():
    # A release build reports its own tag, not a base tag it descends from.
    pin = _pin("0.21.0", base_tag="v0.20.0")

    assert pin.release == "v0.21.0"
    releases = gate.check_version(_version_report("v0.21.0"), pin)

    assert releases == {"vllm": "0.31.0"}


def test_the_pinned_pseudo_version_with_its_commit_is_accepted():
    """The pinned build prints `v<version>+<full commit>`; that must pass."""
    pin = gate.parse_containerfile()

    releases = gate.check_version(_version_report(f"v{pin.version}+{pin.commit}"), pin)

    assert releases == {"vllm": "0.31.0"}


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
    pin = _pin("0.19.2-0.20261127005804-aaaaaaaaaaaa")

    with pytest.raises(gate.SmokeFailure, match="BLIS_VERSION"):
        gate.check_version(_version_report("v0.19.3"), pin)


def test_a_pseudo_version_from_another_commit_is_rejected():
    pin = _pin("0.19.2-0.20261127005804-aaaaaaaaaaaa")

    with pytest.raises(gate.SmokeFailure, match="commit 'bbbbbbbbbbbb'"):
        gate.check_version(_version_report("v0.19.2-0.20261127005804-aaaaaaaaaaaa+bbbbbbbbbbbb"), pin)


def test_an_engine_without_a_modelled_release_is_rejected():
    with pytest.raises(gate.SmokeFailure, match="modelled release"):
        gate.check_version(_version_report("v0.19.1", [{"kind": "vllm", "roles": ["colocated"]}]), _pin())
