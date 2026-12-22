"""The reference router configuration the evaluated deployment runs.

BLIS pins a fork of the llm-d router and embeds that fork's reference
EndpointPicker configurations. The deployment target installs its router values
from the same fork at the same commit, so a run is reproducible only if the
scenario names the file the run routed with. Naming one of the build's files
keeps the two in step and gives the artifact a digest to verify: a copy
authored here could drift from both without anything noticing.
"""

from __future__ import annotations

import functools
import hashlib
import json
from dataclasses import dataclass
from typing import Any

from .errors import BlisUnsupportedRequest
from .runner import BlisExecutionError, run_blis_command
from .runtime import BlisRuntime

#: The reference policy each layout evaluates. The fork's index, not this table,
#: decides the file and whether the policy applies to the layout.
POLICY_BY_MODE = {
    "agg": "llm-d-optimized-baseline",
    "disagg": "llm-d-pd-disaggregation",
}

#: How the fork's index names each layout in ``policies[].files``.
_LAYOUT_BY_MODE = {"agg": "colocated", "disagg": "pd"}

_ROUTER_CONFIGS_TIMEOUT_SECONDS = 30.0


@dataclass(frozen=True)
class RouterConfig:
    """A reference EndpointPicker configuration, as the pinned build ships it."""

    policy: str
    layout: str
    path: str
    sha256: str
    content: str
    router_version: str


@functools.cache
def _reference_configs(binary: str) -> dict[str, Any]:
    """The pinned fork's ``router-configs --json`` report, read once per binary.

    The report is ``{router_module, version, index, files}``: ``index`` is the
    fork's own ``policies.json`` and ``files`` maps each shipped path to its
    digest and bytes. Cached because every run in one process uses the same
    embedded build.
    """
    output = run_blis_command(
        [binary, "router-configs", "--json"],
        operation="router-configs",
        timeout_seconds=_ROUTER_CONFIGS_TIMEOUT_SECONDS,
    )
    try:
        report = json.loads(output)
    except json.JSONDecodeError as exc:
        raise BlisExecutionError(f"BLIS router-configs printed invalid JSON: {exc}") from exc
    if not isinstance(report, dict):
        raise BlisExecutionError("BLIS router-configs did not print a report object")
    return report


def _policies(report: dict[str, Any]) -> list[dict[str, Any]]:
    index = report.get("index")
    policies = index.get("policies") if isinstance(index, dict) else None
    return [item for item in policies or [] if isinstance(item, dict)]


def router_config(runtime: BlisRuntime, mode: str) -> RouterConfig:
    """The reference configuration this build ships for a layout.

    Refuses rather than substituting: a policy that does not name the layout, or
    a file the index names but the build does not carry, is an error.
    """
    policy = POLICY_BY_MODE.get(mode)
    layout = _LAYOUT_BY_MODE.get(mode)
    if policy is None or layout is None:
        raise BlisUnsupportedRequest(
            f"BLIS has no reference router configuration for {mode!r} deployments"
        )
    report = _reference_configs(runtime.binary)
    entry = next((item for item in _policies(report) if item.get("name") == policy), None)
    if entry is None:
        raise BlisUnsupportedRequest(f"the pinned router build ships no {policy!r} policy")
    files = entry.get("files")
    path = files.get(layout) if isinstance(files, dict) else None
    if not isinstance(path, str) or not path:
        raise BlisUnsupportedRequest(
            f"the pinned router policy {policy!r} does not apply to {layout!r} deployments"
        )
    shipped = report.get("files")
    record = shipped.get(path) if isinstance(shipped, dict) else None
    if not isinstance(record, dict) or not isinstance(record.get("content"), str):
        raise BlisExecutionError(f"the pinned router build names {path!r} but does not ship it")
    content = record["content"]
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    if digest != record.get("sha256"):
        raise BlisExecutionError(
            f"the router file {path!r} does not match the digest the build reports for it"
        )
    return RouterConfig(
        policy=policy,
        layout=layout,
        path=path,
        sha256=digest,
        content=content,
        router_version=str(report.get("version") or ""),
    )
