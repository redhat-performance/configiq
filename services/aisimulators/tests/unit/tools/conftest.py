"""Shared fixtures for the AISimulators API unit tests."""

from __future__ import annotations

import pytest

from tests.unit.tools.blis_router_fixtures import serve_router_report


@pytest.fixture(autouse=True)
def _reference_router_build(monkeypatch):
    """Answer `router-configs` for the placeholder binaries the tests name.

    Every BLIS scenario now names the router configuration the run routed with,
    which the service reads from the pinned binary. The tests never have that
    binary, so the one subcommand is answered from a fixture report.
    """
    serve_router_report(monkeypatch)
