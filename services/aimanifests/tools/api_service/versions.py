# SPDX-License-Identifier: Apache-2.0

"""Where a recipe's platform release sits relative to the cluster's."""

from __future__ import annotations

import re

# Adapted from the recipes draft by Thameem Abbas.


def version_group(identity: list[str] | tuple[str, ...], installed: str | None) -> str | None:
    """`exact`, `older` or `newer` for an RHOAI recipe, or None when not comparable.

    A recipe for another stack has no relation to the installed release, and a
    missing or unparsable version on either side cannot be compared, so both are
    None. Callers treat None as "not offered": nothing here guesses a relation.
    """
    if identity[2] != "rhoai":
        return None

    def release(value: str | None) -> tuple[int, ...] | None:
        match = re.fullmatch(r"v?(\d{1,5})\.(\d{1,5})(?:\.\d{1,5})?", value or "")
        return tuple(map(int, match.groups())) if match else None

    target, current = release(identity[3]), release(installed)
    if not target or not current:
        return None
    return "exact" if target == current else "older" if target < current else "newer"
