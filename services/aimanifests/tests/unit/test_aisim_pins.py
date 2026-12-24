# SPDX-License-Identifier: Apache-2.0

"""The services that install the aisim SDK pin the same wheels."""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).parents[3] / "scripts" / "check-aisim-pins.py"
SPEC = importlib.util.spec_from_file_location("check_aisim_pins", SCRIPT)
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)


def service(root: Path, name: str, *wheels: str) -> None:
    (root / name).mkdir()
    dependencies = ", ".join(f'"aisim @ {wheel}"' for wheel in wheels)
    (root / name / "pyproject.toml").write_text(f'[project]\nname = "{name}"\ndependencies = [{dependencies}, "fastapi"]\n')


def test_the_services_in_this_repository_agree():
    found = check.collect(SCRIPT.parents[1])

    assert {"aimanifests", "aisimulators", "aicostings"} <= set(found)
    assert check.problems(found) == []


def test_a_service_on_another_wheel_is_named(tmp_path):
    service(tmp_path, "a", "https://example/aisim-1-x86_64.whl", "https://example/aisim-1-aarch64.whl")
    service(tmp_path, "b", "https://example/aisim-1-x86_64.whl", "https://example/aisim-1-aarch64.whl")
    service(tmp_path, "c", "https://example/aisim-2-x86_64.whl", "https://example/aisim-1-aarch64.whl")

    messages = check.problems(check.collect(tmp_path))

    assert len(messages) == 1 and messages[0].startswith("c pins different aisim wheels than a")
    assert "only in c: aisim@https://example/aisim-2-x86_64.whl" in messages[0]


def test_a_missing_architecture_is_a_difference(tmp_path):
    service(tmp_path, "a", "https://example/aisim-1-x86_64.whl", "https://example/aisim-1-aarch64.whl")
    service(tmp_path, "b", "https://example/aisim-1-x86_64.whl")

    assert len(check.problems(check.collect(tmp_path))) == 1


def test_finding_nothing_to_compare_is_a_failure(tmp_path):
    service(tmp_path, "only", "https://example/aisim-1-x86_64.whl")

    assert check.problems(check.collect(tmp_path))
    assert check.main(["check", str(tmp_path)]) == 1


def test_equivalent_spellings_of_a_requirement_are_the_same_pin(tmp_path):
    marker = "platform_machine == 'x86_64'"
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    (tmp_path / "a" / "pyproject.toml").write_text(
        f'[project]\nname = "a"\ndependencies = ["aisim @ https://example/aisim-1.whl ; {marker}"]\n'
    )
    (tmp_path / "b" / "pyproject.toml").write_text(
        f'[project]\nname = "b"\ndependencies = ["aisim@https://example/aisim-1.whl;{marker}"]\n'
    )

    assert check.problems(check.collect(tmp_path)) == []


def test_a_different_wheel_or_marker_is_still_a_difference_whatever_the_spacing(tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    (tmp_path / "c").mkdir()
    base = 'aisim @ https://example/aisim-1.whl ; platform_machine == \'x86_64\''
    for name, requirement in (
        ("a", base),
        ("b", base.replace("aisim-1", "aisim-2").replace(" @ ", "@")),
        ("c", base.replace("x86_64", "aarch64")),
    ):
        (tmp_path / name / "pyproject.toml").write_text(
            f'[project]\nname = "{name}"\ndependencies = ["{requirement}"]\n'
        )

    assert len(check.problems(check.collect(tmp_path))) == 2
