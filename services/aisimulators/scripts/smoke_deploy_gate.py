#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Render the pinned llm-d overlay with the deployment gate's own command.

The gate shells out to kustomize over the tree the image vendors at build time,
so a binary that runs but cannot build that tree — a missing vendor path, a
kustomize that predates the pinned release — leaves `/deploy` broken on a host
whose only other health signal (`/systems`) answers fine. This runs the pair the
gate really uses, through the service's own constants and command builder, so
the check cannot drift from the code path it stands for.

Runs wherever the service imports: inside the release image (which carries the
vendored tree and kustomize), or on a host that has both, with
``PYTHONPATH=services/aisimulators/tools``. That is the module path the image
uses — it copies the wrapper to ``/app/api_service`` — so one import works in
both places.
"""

from __future__ import annotations

import subprocess
import sys

# The service keeps this package under `tools/` in the repository and copies it
# to `/app/api_service` in the image, so the smoke resolves whichever layout it
# is running in rather than being edited to match.
try:
    from tools.api_service.deploy.catalog import (
        LLM_D_BASE_BY_MODE,
        kustomize_command,
        llm_d_vendor_dir,
    )
except ModuleNotFoundError:  # pragma: no cover - the image's layout
    from api_service.deploy.catalog import (  # type: ignore[no-redef]
        LLM_D_BASE_BY_MODE,
        kustomize_command,
        llm_d_vendor_dir,
    )

#: Both layouts the target renders. A failure in either is a broken deployment
#: gate, so the check covers each rather than trusting one to stand for the pair.
MODES = ("agg", "disagg")


def main() -> int:
    command = kustomize_command()
    if command is None:
        print("no kustomize binary is available to the deployment gate", file=sys.stderr)
        return 1
    root = llm_d_vendor_dir()
    if not root.is_dir():
        print(f"the llm-d tree is not vendored at {root}", file=sys.stderr)
        return 1
    for mode in MODES:
        directory = root / LLM_D_BASE_BY_MODE[mode]
        completed = subprocess.run(
            command + [str(directory)],
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout).strip().splitlines()
            print(
                f"the gate could not render {mode} from {directory}: "
                f"{detail[-1] if detail else completed.returncode}",
                file=sys.stderr,
            )
            return 1
        if "kind: " not in completed.stdout:
            print(f"the gate rendered no objects for {mode} from {directory}", file=sys.stderr)
            return 1
        print(f"the gate rendered {mode} from {directory}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
