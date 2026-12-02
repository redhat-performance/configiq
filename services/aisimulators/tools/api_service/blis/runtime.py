"""Resolve the pinned BLIS runtime without accepting arbitrary executables."""

from __future__ import annotations

import os
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

from .errors import BlisCatalogError

#: The upstream release the pinned BLIS commit descends from. The footer shows
#: this release plus the pinned commit; the Go pseudo-version `blis version`
#: prints names that commit, not a release, and is too long to read there.
#: A commit build sets BLIS_BASE_TAG to its release; a release build sets
#: BLIS_VERSION to its tag.
DEFAULT_BLIS_RELEASE = "v0.20.0"
#: The build fact the pinned binary reports: the pseudo-version `blis version`
#: prints for the pinned commit because no release tag contains it. The image
#: sets BLIS_VERSION to this and the build fails if the binary prints otherwise.
DEFAULT_BLIS_VERSION = "0.20.1-0.20261202091837-58100f20d860"
#: The commit the pinned BLIS binary was built from. The binary embeds no
#: revision in the version string, so the image sets BLIS_COMMIT alongside
#: BLIS_VERSION; the literal mirrors the commit a source checkout gets.
DEFAULT_BLIS_COMMIT = "58100f20d860f0b98eb6dad0ab4861a598f4551e"

#: A Go pseudo-version (`vX.Y.Z-0.<timestamp>-<commit>`) names a commit, not a
#: release. It is build provenance; blis_release() reports the release the
#: commit descends from instead.
_PSEUDO_VERSION = re.compile(r"^v?\d+\.\d+\.\d+-(?:\d+\.)?\d{14}-[0-9a-f]+(?:\+.*)?$")


def _with_v_prefix(version: str) -> str:
    """Render a release with the leading `v` upstream tags use."""
    version = version.strip()
    return version if version.startswith("v") else f"v{version}"


@dataclass(frozen=True)
class BlisRuntime:
    """The one deployment fact the adapter needs: which binary to run.

    The catalog, coefficient registry, and engine facts are all embedded in that
    binary and reported by it, so there is no data directory to configure and
    nothing can pair this binary with another build's data.
    """

    binary: str


def blis_release() -> str:
    """Return the upstream release this image's BLIS build descends from.

    A release build reports its tag (`v0.20.0`). For the pinned commit build it
    is the release the commit descends from (`v0.20.0`), shown with the build's
    commit in the footer. The pseudo-version `blis version` prints is build
    provenance: it names a commit, not a release.
    """
    version = os.environ.get("BLIS_VERSION", "").strip()
    if version and not _PSEUDO_VERSION.fullmatch(version):
        return _with_v_prefix(version)
    base = os.environ.get("BLIS_BASE_TAG", "").strip()
    if base:
        return _with_v_prefix(base)
    return DEFAULT_BLIS_RELEASE


def blis_commit() -> str | None:
    """Return the BLIS git commit this image was built from, if known.

    The binary embeds no revision. A build that overrides BLIS_VERSION without
    passing the matching BLIS_COMMIT must report no revision rather than the
    default build's commit.
    """
    commit = os.environ.get("BLIS_COMMIT", "").strip()
    if commit:
        return commit
    version = os.environ.get("BLIS_VERSION", "").strip()
    if version and version.removeprefix("v").split("+")[0] != DEFAULT_BLIS_VERSION:
        return None
    return DEFAULT_BLIS_COMMIT


def resolve_runtime() -> BlisRuntime:
    raw_binary = os.environ.get("BLIS_BINARY") or shutil.which("blis")
    if not raw_binary:
        raise BlisCatalogError("BLIS binary is unavailable; set BLIS_BINARY or install blis on PATH")
    binary_path = Path(raw_binary).expanduser()
    if not binary_path.is_absolute():
        located = shutil.which(raw_binary)
        if not located:
            raise BlisCatalogError(f"BLIS_BINARY {raw_binary!r} is not on PATH")
        binary_path = Path(located)
    binary_path = binary_path.resolve()
    if binary_path.name not in {"blis", "blis.exe"}:
        raise BlisCatalogError("BLIS_BINARY must refer to the BLIS executable")
    if not binary_path.is_file() or not os.access(binary_path, os.X_OK):
        raise BlisCatalogError(f"BLIS_BINARY is not executable: {binary_path}")

    blis_home = os.environ.get("BLIS_HOME")
    if blis_home and not binary_path.is_relative_to(Path(blis_home).expanduser().resolve()):
        raise BlisCatalogError("BLIS_BINARY must be located inside BLIS_HOME")

    return BlisRuntime(binary=str(binary_path))
