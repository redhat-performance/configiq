# SPDX-License-Identifier: Apache-2.0

"""The one module that imports the hardware adapter.

ConfigIQ does not scan clusters. It consumes approved hardware that another
component publishes, and delegates matching and the adaptation of a manifest to
that component's library. Everything else in the service speaks ConfigIQ's
vocabulary and carries opaque revisions, so a different producer of hardware
information changes this module and nothing else. `tests/unit/test_seam.py`
fails if an adapter import appears anywhere else.

The adapter is a prerelease and its snapshot format is `v1alpha1`. The service
pins one exact release (see `pyproject.toml`), reports it in `/capabilities`, and
refuses a snapshot it does not understand instead of guessing.
"""

from __future__ import annotations

from importlib import metadata
from pathlib import Path
from typing import Any

from inference_hardware_adapter import Kubernetes, SharedInventory, load_yaml, match_snapshot
from inference_hardware_adapter.core import digest
from inference_hardware_adapter.documents import VERSION as SNAPSHOT_API_VERSION
from inference_hardware_adapter.inventory import InventoryError
from inference_hardware_adapter.playbooks import verified_entry

from .errors import ManifestsError

__all__ = [
    "ADAPTER_VERSION",
    "DEPLOYABLE_TARGETS",
    "SNAPSHOT_API_VERSION",
    "Inventory",
    "InventoryError",
    "digest",
    "load_yaml",
    "match_snapshot",
    "open_inventory",
    "screen_snapshot",
    "verified_entry",
]

ADAPTER_VERSION = metadata.version("inference-hardware-adapter")

# The platform releases the pinned adapter can render a deployment for. The
# adapter's renderer selects a recipe's manifest for exactly this release, so a
# recipe for any other release can be browsed and compared but is never offered
# as deployable. The service reports this list in `/capabilities`; neither the
# site nor the plugin carries a copy. Revisit it whenever the adapter is bumped.
DEPLOYABLE_TARGETS: tuple[tuple[str, str], ...] = (("rhoai", "3.6"),)

Inventory = SharedInventory


def open_inventory(kubeconfig: Path, namespace: str) -> SharedInventory:
    """Read the shared inventory the adapter publishes, with a read-only account."""
    return SharedInventory(Kubernetes(kubeconfig), namespace)


def screen_snapshot(catalog: dict[str, Any], snapshot: dict[str, Any]) -> dict[str, Any]:
    """Validate a catalog and a hardware snapshot together and return the report.

    The adapter checks the snapshot's own revision, its schema and that its
    selectors identify its members. Any refusal surfaces as `invalid_request`
    with the adapter's reason, so an operator learns what to fix.
    """
    try:
        return match_snapshot(catalog, snapshot)
    except (ValueError, KeyError, TypeError) as exc:
        raise ManifestsError("invalid_request", f"The hardware snapshot or catalog was rejected: {exc}") from exc
