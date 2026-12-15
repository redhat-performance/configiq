# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""The image gate smoke: it must fail when the image cannot render, and only then."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

SERVICE_ROOT = Path(__file__).resolve().parents[3]
GATE_PATH = SERVICE_ROOT / "scripts" / "smoke_deploy_gate.py"


def _load_gate() -> ModuleType:
    spec = importlib.util.spec_from_file_location("smoke_deploy_gate", GATE_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


gate = _load_gate()


def _kustomize(directory: Path, *, body: str = "kind: Deployment\n", status: int = 0) -> Path:
    """A stand-in binary that records the directory it was asked to build."""
    script = directory / "kustomize"
    script.write_text(
        "#!/bin/sh\n"
        f'printf "%s\\n" "$2" >> "{directory}/calls"\n'
        f'printf "%s" "{body}"\n'
        f"exit {status}\n"
    )
    script.chmod(0o755)
    return script


def _vendor(root: Path) -> Path:
    """A tree with both layouts the target renders, as the image vendors them."""
    for relative in gate.LLM_D_BASE_BY_MODE.values():
        (root / relative).mkdir(parents=True)
    return root


def _run(monkeypatch: Any, *, command: list[str] | None, root: Path) -> int:
    monkeypatch.setattr(gate, "kustomize_command", lambda: command)
    monkeypatch.setattr(gate, "llm_d_vendor_dir", lambda: root)
    return gate.main()


def test_it_renders_every_layout_the_target_renders(tmp_path: Path, monkeypatch: Any) -> None:
    root = _vendor(tmp_path / "llm-d")
    binary = _kustomize(tmp_path)
    assert _run(monkeypatch, command=[str(binary), "build"], root=root) == 0
    # One build per layout: a pass here says nothing about a layout never built.
    assert len((tmp_path / "calls").read_text().splitlines()) == len(gate.MODES)


def test_a_missing_kustomize_is_reported(tmp_path: Path, monkeypatch: Any, capsys: Any) -> None:
    assert _run(monkeypatch, command=None, root=_vendor(tmp_path / "llm-d")) == 1
    assert "no kustomize" in capsys.readouterr().err


def test_a_missing_vendor_tree_is_reported(tmp_path: Path, monkeypatch: Any, capsys: Any) -> None:
    binary = _kustomize(tmp_path)
    assert _run(monkeypatch, command=[str(binary), "build"], root=tmp_path / "absent") == 1
    assert "not vendored" in capsys.readouterr().err


def test_a_gate_that_cannot_render_reports_the_reason(tmp_path: Path, monkeypatch: Any, capsys: Any) -> None:
    binary = _kustomize(tmp_path, body="", status=1)
    assert _run(monkeypatch, command=[str(binary), "build"], root=_vendor(tmp_path / "llm-d")) == 1
    # The failure must name the reason, not just an exit status.
    assert "could not render agg" in capsys.readouterr().err


def test_a_gate_that_renders_nothing_is_not_a_pass(tmp_path: Path, monkeypatch: Any, capsys: Any) -> None:
    binary = _kustomize(tmp_path, body="")
    assert _run(monkeypatch, command=[str(binary), "build"], root=_vendor(tmp_path / "llm-d")) == 1
    assert "rendered no objects" in capsys.readouterr().err
