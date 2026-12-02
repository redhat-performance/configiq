"""A stand-in for `blis router-configs --json`, shaped like the pinned build.

A BLIS run asks the pinned binary which reference router configuration it ships
for the layout. The real binary only exists in the image, so the tests answer
that one subcommand from this report. A binary path that does exist is a script
a test wrote, and is executed, so the resolver is still exercised against its
own output rather than only against this fixture.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from tools.api_service.blis import router as blis_router
from tools.api_service.blis.runtime import BlisRuntime

#: The reference files the pinned build reports, keyed by the path the index
#: names. The contents are stand-ins: what matters is that a scenario writes
#: these exact bytes rather than a document this service authored.
ROUTER_FILES = {
    "guides/optimized-baseline.yaml": (
        "apiVersion: inference.networking.x-k8s.io/v1alpha1\n"
        "kind: EndpointPickerConfig\n"
        "plugins:\n"
        "  - type: prefix-cache-scorer\n"
    ),
    "guides/pd-disaggregation.yaml": (
        "apiVersion: inference.networking.x-k8s.io/v1alpha1\n"
        "kind: EndpointPickerConfig\n"
        "plugins:\n"
        "  - type: always-disagg-pd-decider\n"
    ),
}

#: The fork's index: each policy names the file for each layout, with a null
#: where the policy does not apply to that layout.
ROUTER_POLICIES = [
    {
        "name": "llm-d-optimized-baseline",
        "files": {"colocated": "guides/optimized-baseline.yaml", "pd": None},
    },
    {
        "name": "llm-d-pd-disaggregation",
        "files": {"colocated": None, "pd": "guides/pd-disaggregation.yaml"},
    },
]


def router_report(
    *,
    policies: list[dict] | None = None,
    files: dict[str, str] | None = None,
    digests: dict[str, str] | None = None,
) -> dict:
    """A report shaped exactly like `blis router-configs --json`."""
    shipped = dict(ROUTER_FILES if files is None else files)
    digests = digests or {}
    return {
        "router_module": "github.com/llm-d/llm-d-router",
        "version": "v1.0.0-blis.6",
        "index": {"policies": ROUTER_POLICIES if policies is None else policies},
        "files": {
            name: {
                "sha256": digests.get(
                    name, hashlib.sha256(content.encode("utf-8")).hexdigest()
                ),
                "content": content,
            }
            for name, content in shipped.items()
        },
    }


def router_runtime(tmp_path: Path, report: dict | None = None) -> BlisRuntime:
    """A runtime whose `router-configs --json` prints the report.

    The script is named from the report so two reports never share the cached
    entry the resolver keys by binary path.
    """
    payload = json.dumps(report if report is not None else router_report(), sort_keys=True)
    script = tmp_path / f"blis-{hashlib.sha256(payload.encode('utf-8')).hexdigest()[:16]}"
    script.write_text(f"#!/bin/sh\ncat <<'BLIS_ROUTER_CONFIGS'\n{payload}\nBLIS_ROUTER_CONFIGS\n")
    script.chmod(0o755)
    return BlisRuntime(str(script))


def serve_router_report(monkeypatch) -> None:
    """Answer `router-configs` for the placeholder binary paths a test names."""
    original = blis_router.run_blis_command
    report = json.dumps(router_report())

    def fake(command, *, operation, timeout_seconds=30.0):
        if Path(command[0]).is_file():
            return original(command, operation=operation, timeout_seconds=timeout_seconds)
        assert command[1:] == ["router-configs", "--json"], command
        return report

    monkeypatch.setattr(blis_router, "run_blis_command", fake)
