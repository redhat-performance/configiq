#!/usr/bin/env python3
"""Fail when the services that install the aisim SDK do not pin the same wheels.

Each service lists one requirement per Linux architecture, by exact download URL.
A service on a different SDK build than the others would evaluate, render and cost
with different code, so the pins are one decision made in every file at once.

Usage:
  python services/scripts/check-aisim-pins.py [services-directory]

Prints the pins and exits 0 when every service that pins the SDK pins the same set,
and exits 1 and names the services that differ when they do not. A repository where
fewer than two services pin the SDK also fails: the check would be passing by
finding nothing to compare.
"""

from __future__ import annotations

import re
import sys
import tomllib
from pathlib import Path


def normalize(requirement: str) -> str:
    """One spelling per requirement, so `aisim @ url ; marker` and `aisim@url;marker` agree.

    Whitespace around the `@` and the marker separator carries no meaning in a
    dependency specifier, and nor does the case of the package name. The URL and
    the marker are kept exactly, so a different wheel, or a different or missing
    architecture, still differs.
    """
    spaced = re.sub(r"\s*([@;])\s*", r"\1", requirement.strip())
    # Package names are case-insensitive. Only the name is folded: the URL is case-sensitive.
    return SDK.sub("aisim", spaced, count=1)


# The SDK by name, so `aisim==0.15`, `aisim[extra] @ url` and `aisim @ url` are all
# found, and `aisimulate` or `aisim-tools` are not.
SDK = re.compile(r"^aisim(?![A-Za-z0-9_.-])", re.IGNORECASE)
URL_PIN = re.compile(r"^aisim@https?://", re.IGNORECASE)


def pins(pyproject: Path) -> frozenset[str]:
    dependencies = tomllib.loads(pyproject.read_text())["project"].get("dependencies", [])
    return frozenset(normalize(item) for item in dependencies if SDK.match(item.strip()))


def collect(services: Path) -> dict[str, frozenset[str]]:
    found = {}
    for pyproject in sorted(services.glob("*/pyproject.toml")):
        service_pins = pins(pyproject)
        if service_pins:
            found[pyproject.parent.name] = service_pins
    return found


def problems(found: dict[str, frozenset[str]]) -> list[str]:
    if len(found) < 2:
        return [f"found {len(found)} service(s) that pin the aisim SDK; there is nothing to compare"]
    reference_name, reference = next(iter(found.items()))
    messages = []
    for name, service_pins in found.items():
        for item in sorted(service_pins):
            if not URL_PIN.match(item):
                messages.append(
                    f"{name} pins the SDK as {item!r}, which this check cannot compare. "
                    "Pin each architecture's wheel by its download URL, as the other services do.\n"
                )
    for name, service_pins in found.items():
        if service_pins != reference:
            only_here = sorted(service_pins - reference)
            only_there = sorted(reference - service_pins)
            messages.append(
                f"{name} pins different aisim wheels than {reference_name}\n"
                + "".join(f"  only in {name}: {item}\n" for item in only_here)
                + "".join(f"  only in {reference_name}: {item}\n" for item in only_there)
            )
    return messages


def main(argv: list[str]) -> int:
    services = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parents[1]
    found = collect(services)
    messages = problems(found)
    if messages:
        for message in messages:
            print(f"error: {message}", file=sys.stderr)
        print("Move every service to the same wheels in one commit, then run `uv lock` in each.", file=sys.stderr)
        return 1
    print(f"{len(found)} services pin the same aisim wheels: {', '.join(found)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
