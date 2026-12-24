#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Render every deployment target through a running service and check the answers.

The image smoke for `/health` proves the process started. It does not prove the
renderer can render: that needs the SDK, its offline model configs, the vendored
llm-d tree and kustomize to work together in the image, on the architecture the
image was built for. This posts one evaluated engine section per target
(`tests/fixtures/deploy-requests/`) and checks what comes back.

Usage:
  python scripts/smoke_render.py [base-url]    # default http://127.0.0.1:8080
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

REQUESTS = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "deploy-requests"


def call(url: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(
        url,
        data=None if body is None else json.dumps(body).encode(),
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"{url} answered {exc.code}: {exc.read().decode()[:500]}") from exc


def main(argv: list[str]) -> int:
    base = (argv[1] if len(argv) > 1 else "http://127.0.0.1:8080").rstrip("/")
    capabilities = call(f"{base}/capabilities")
    if capabilities["render"] != {"available": True, "reason": None}:
        print(f"render is not available: {capabilities['render']}", file=sys.stderr)
        return 1
    targets = {item["id"]: item for item in call(f"{base}/deploy/targets")["targets"]}
    for path in sorted(REQUESTS.glob("*.json")):
        request = json.loads(path.read_text())
        target = request["target"]
        if not targets.get(target, {}).get("available"):
            print(f"{target}: not available: {targets.get(target, {}).get('unavailable_reason')}", file=sys.stderr)
            return 1
        artifact = call(f"{base}/deploy", request)
        failed = [check["id"] for check in artifact["checks"] if check["status"] == "failed"]
        if failed or not artifact["files"]:
            print(f"{target}: failed checks {failed} or no files", file=sys.stderr)
            return 1
        if target == "llm-d" and not any(c["id"] == "kustomize-build" and c["status"] == "passed" for c in artifact["checks"]):
            print("llm-d: the overlay was not built with kustomize", file=sys.stderr)
            return 1
        review = artifact.get("review")
        if (artifact.get("manifest") is None) != (review is None):
            print(f"{target}: the review and the manifest disagree about whether there is an object", file=sys.stderr)
            return 1
        print(f"{target}: rendered {len(artifact['files'])} files, {len(artifact['checks'])} checks"
              + (", with a review" if review else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
