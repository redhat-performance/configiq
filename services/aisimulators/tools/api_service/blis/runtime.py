"""Resolve the pinned BLIS runtime without accepting arbitrary executables."""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from pathlib import Path

from .errors import BlisCatalogError

#: The release the pinned BLIS image is, with the leading `v` upstream tags use.
#: The footer shows this release plus the pinned commit. The image copies
#: upstream's published release image, pinned by tag and index digest.
DEFAULT_BLIS_RELEASE = "v0.24.2"
#: The same release without the leading `v`. The image sets BLIS_VERSION to this;
#: `/simulators` adds the prefix for display. The release image is built without
#: VCS stamping, so the binary itself reports no build identity; the image's OCI
#: labels state the release, and `scripts/smoke_blis_pin.py` checks them.
DEFAULT_BLIS_VERSION = "0.24.2"
#: The commit the pinned release tag points at, matching the image's
#: `org.opencontainers.image.revision` label. The binary embeds no revision, so
#: the image states it as BLIS_COMMIT.
DEFAULT_BLIS_COMMIT = "c8497614624cdeaa6853928c86042e72fe7661a2"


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
    """Return the upstream release this image's BLIS build is.

    The image copies upstream's published release image, so the release is a tag
    (`v0.24.2`) from the image, shown with the build's commit in the footer. The
    binary itself reports no release because the release image is built without
    VCS stamping.
    """
    version = os.environ.get("BLIS_VERSION", "").strip()
    if version:
        return _with_v_prefix(version)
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
