# SPDX-License-Identifier: Apache-2.0

"""Pricing coverage of every system a simulator can size.

A result page can only cost a deployment on a system the offer catalogue
prices. This holds the bundled data to the systems each simulator reports, so a
system that gains a simulator (or loses its prices) is a visible change, never a
silent gap that shows up as a missing cost in the browser.
"""

import json
from pathlib import Path

import pytest
import yaml

from tools.api_service.offers import load_curated_offers

ROOT = Path(__file__).parent.parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "simulator-systems.json"
COVERAGE = ROOT / "data" / "system-coverage.yaml"
HARDWARE = ROOT / "data" / "hardware-costs.yaml"

UNAVAILABLE_REASONS = {"no-curated-offer", "no-on-demand-offer"}


@pytest.fixture(scope="module")
def simulators() -> dict[str, dict[str, float]]:
    raw = json.loads(FIXTURE.read_text())["simulators"]
    return {name: entry["systems"] for name, entry in raw.items()}


@pytest.fixture(scope="module")
def declared() -> dict[str, dict[str, dict]]:
    document = yaml.safe_load(COVERAGE.read_text())
    assert document["schema_version"] == 1
    return document["systems"]


@pytest.fixture(scope="module")
def offers():
    return load_curated_offers()


def all_simulator_systems(simulators) -> set[str]:
    return {system for systems in simulators.values() for system in systems}


def test_every_simulator_system_is_declared(simulators, declared):
    missing = sorted(all_simulator_systems(simulators) - set(declared))
    assert not missing, (
        f"Declare {missing} in data/system-coverage.yaml: a simulator can size them, "
        "so say whether the catalogue prices them."
    )


def test_no_declaration_for_a_system_no_simulator_sizes(simulators, declared):
    stale = sorted(set(declared) - all_simulator_systems(simulators))
    assert not stale, f"{stale} are declared but no simulator in the snapshot reports them."


def test_declarations_use_known_statuses(declared):
    for system, paths in declared.items():
        assert set(paths) == {"rented", "purchased"}, system
        for path, declaration in paths.items():
            assert declaration["status"] in {"priced", "unavailable"}, (system, path)
            if declaration["status"] == "unavailable":
                assert declaration["reason"] in UNAVAILABLE_REASONS, (system, path)
            else:
                assert "reason" not in declaration, (system, path)


def usable_rentals(offers, system: str):
    return [o for o in offers.rented if o.system_id == system and o.rate_kind == "on_demand" and o.eligibility == "standard"]


def test_rented_declarations_match_the_offers(offers, declared):
    for system, paths in declared.items():
        declaration = paths["rented"]
        any_listed = any(o.system_id == system for o in offers.rented)
        if usable_rentals(offers, system):
            assert declaration["status"] == "priced", f"{system} has a standard on-demand rental; declare it priced."
        elif any_listed:
            assert declaration == {"status": "unavailable", "reason": "no-on-demand-offer"}, system
        else:
            assert declaration == {"status": "unavailable", "reason": "no-curated-offer"}, system


def test_purchased_declarations_match_the_offers(offers, declared):
    for system, paths in declared.items():
        declaration = paths["purchased"]
        if any(o.system_id == system for o in offers.purchased):
            assert declaration["status"] == "priced", f"{system} has a complete-server price; declare it priced."
        else:
            assert declaration == {"status": "unavailable", "reason": "no-curated-offer"}, system


def test_every_offer_names_a_system_a_simulator_reports(simulators, offers):
    known = all_simulator_systems(simulators)
    orphans = sorted({o.system_id for o in [*offers.rented, *offers.purchased]} - known)
    assert not orphans, f"Offers name {orphans}, which no simulator in the snapshot reports (a typo, or a retired system)."


def test_board_power_agrees_wherever_two_sources_state_it(simulators):
    stated: dict[str, dict[str, float]] = {}
    for simulator, systems in simulators.items():
        for system, watts in systems.items():
            stated.setdefault(system, {})[simulator] = watts
    hardware = yaml.safe_load(HARDWARE.read_text())["systems"]
    for entry in hardware:
        if entry.get("tdp_watts") is not None and entry["id"] in stated:
            stated[entry["id"]]["hardware-costs.yaml"] = entry["tdp_watts"]
    disagreements = {
        system: sources for system, sources in stated.items() if len(set(sources.values())) > 1
    }
    assert not disagreements, (
        f"Board power differs between sources: {disagreements}. The same GPU must cost the same "
        "electricity whichever simulator sized it."
    )


def test_every_simulator_states_board_power_for_each_system(simulators):
    unstated = {
        simulator: sorted(system for system, watts in systems.items() if not watts or watts <= 0)
        for simulator, systems in simulators.items()
    }
    assert not any(unstated.values()), (
        f"Systems with no stated board power: {unstated}. A purchase price cannot be costed without it."
    )


def test_hardware_costs_name_only_known_systems(simulators):
    known = all_simulator_systems(simulators)
    unknown = sorted(entry["id"] for entry in yaml.safe_load(HARDWARE.read_text())["systems"] if entry["id"] not in known)
    assert not unknown, f"hardware-costs.yaml prices {unknown}, which no simulator reports."
