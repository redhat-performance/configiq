# SPDX-License-Identifier: Apache-2.0

from pathlib import Path

from tools.api_service.settings import DEFAULT_CATALOG, Settings


def test_every_input_is_optional_and_the_catalog_is_where_the_image_puts_it():
    settings = Settings.from_env({})

    assert settings.catalog_path == Path(DEFAULT_CATALOG)
    assert settings.snapshot_path is None and settings.inventory_namespace is None
    assert settings.additional_projects == () and settings.problems == ()


def test_reads_the_configured_inputs():
    settings = Settings.from_env({
        "CATALOG_PATH": "/c.json", "HARDWARE_SNAPSHOT_PATH": "/s.yaml", "INVENTORY_NAMESPACE": "iha",
        "TARGET_PROJECT": "team", "ADDITIONAL_PROJECTS": '["a","b"]', "KUBECONFIG": "/k",
    })

    assert (settings.catalog_path, settings.snapshot_path) == (Path("/c.json"), Path("/s.yaml"))
    assert (settings.inventory_namespace, settings.target_project) == ("iha", "team")
    assert settings.additional_projects == ("a", "b") and settings.kubeconfig == Path("/k")


def test_a_malformed_project_list_is_a_reported_problem_not_a_crash():
    for raw in ("not json", '{"a": 1}', "[1, 2]"):
        assert Settings.from_env({"ADDITIONAL_PROJECTS": raw}).problems == (
            "ADDITIONAL_PROJECTS must be a JSON list of project names.",
        )


def test_a_project_name_that_is_not_valid_is_a_problem_with_that_setting():
    assert Settings.from_env({"TARGET_PROJECT": "Team_A"}).problems == (
        "TARGET_PROJECT must be a project name: lowercase letters, digits and hyphens, up to 63.",
    )
    (problem,) = Settings.from_env({"ADDITIONAL_PROJECTS": '["ok", "Bad Name"]'}).problems
    assert "ADDITIONAL_PROJECTS" in problem and "Bad Name" in problem
    assert Settings.from_env({"TARGET_PROJECT": "team", "ADDITIONAL_PROJECTS": '["a-b"]'}).problems == ()
