# SPDX-License-Identifier: Apache-2.0

"""What this instance is configured with, read from the environment.

Every input is optional, and each missing one turns a capability off with a
reason the service reports, rather than stopping the process. An operator who
supplies a catalog or a snapshot that cannot be used gets the same: the
capability is unavailable and `/capabilities` says why.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_CATALOG = "/opt/catalog/catalog.json.gz"
DEFAULT_PROVENANCE = "/opt/catalog/build-provenance.json"


@dataclass(frozen=True)
class Settings:
    catalog_path: Path = Path(DEFAULT_CATALOG)
    provenance_path: Path = Path(DEFAULT_PROVENANCE)
    snapshot_path: Path | None = None
    inventory_namespace: str | None = None
    target_project: str | None = None
    additional_projects: tuple[str, ...] = ()
    kubeconfig: Path | None = None
    problems: tuple[str, ...] = field(default_factory=tuple)

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Settings:
        env = dict(os.environ if env is None else env)
        problems: list[str] = []

        def path(name: str) -> Path | None:
            value = env.get(name, "").strip()
            return Path(value) if value else None

        projects: tuple[str, ...] = ()
        raw = env.get("ADDITIONAL_PROJECTS", "").strip()
        if raw:
            try:
                parsed = json.loads(raw)
                if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
                    raise ValueError
                projects = tuple(parsed)
            except ValueError:
                problems.append("ADDITIONAL_PROJECTS must be a JSON list of project names.")
        return cls(
            catalog_path=path("CATALOG_PATH") or Path(DEFAULT_CATALOG),
            provenance_path=path("CATALOG_PROVENANCE_PATH") or Path(DEFAULT_PROVENANCE),
            snapshot_path=path("HARDWARE_SNAPSHOT_PATH"),
            inventory_namespace=env.get("INVENTORY_NAMESPACE", "").strip() or None,
            target_project=env.get("TARGET_PROJECT", "").strip() or None,
            additional_projects=projects,
            kubeconfig=path("KUBECONFIG"),
            problems=tuple(problems),
        )
