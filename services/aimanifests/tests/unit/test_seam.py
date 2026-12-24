# SPDX-License-Identifier: Apache-2.0

"""The hardware adapter is imported in one module, and the version is stated once."""

import ast
import tomllib
from pathlib import Path

from tools.api_service import VERSION

ROOT = Path(__file__).parents[2]
ADAPTER = "inference_hardware_adapter"


def imports(path: Path) -> set[str]:
    found: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            found.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            found.add(node.module.split(".")[0])
    return found


def test_only_the_seam_module_imports_the_adapter():
    offenders = [
        str(path.relative_to(ROOT))
        for path in sorted((ROOT / "tools").rglob("*.py"))
        if path.name != "hardware.py" and ADAPTER in imports(path)
    ]
    assert offenders == [], "adapter imports belong in tools/api_service/hardware.py: " + ", ".join(offenders)
    assert ADAPTER in imports(ROOT / "tools" / "api_service" / "hardware.py")


def test_the_adapter_is_pinned_to_one_release_asset_with_its_hash():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    (pin,) = [d for d in project["dependencies"] if d.startswith("inference-hardware-adapter")]

    assert "/releases/download/v" in pin and pin.endswith(tuple("0123456789abcdef"))
    assert "#sha256=" in pin and len(pin.rsplit("#sha256=", 1)[1]) == 64


def test_the_service_version_matches_the_project():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    assert VERSION == project["version"]


def test_the_renderer_does_not_depend_on_the_simulator_service():
    offenders = []
    for path in sorted((ROOT / "tools").rglob("*.py")):
        text = path.read_text()
        modules = imports(path)
        if "engine_models" in text or modules & {"aisimulators", "api_service"}:
            offenders.append(str(path.relative_to(ROOT)))
    assert offenders == [], (
        "the engine contract is `configiq.engine`; nothing here imports the simulator service: " + ", ".join(offenders)
    )
