#!/usr/bin/env python3
"""Prove the pinned BLIS image still answers everything this service reads.

The image copies BLIS from the release image ``services/aisimulators/Containerfile``
pins by tag and index digest, so a bump replaces the binary the adapter was
written against. This gate pulls that same image, extracts its binary, and reads
it the way the service does, before a bump merges:

* the image's OCI `version`/`revision` labels name the pinned release and commit,
  and ``blis version --json`` lists the serving engines with the roles each one
  models (the release image is built without VCS stamping, so the binary itself
  reports no build identity);
* ``blis catalog list --json`` carries the catalog's models, chips, and
  fabrics, and a chip states its board power; when the build publishes the
  catalog document schema, the report also validates against it;
* a catalog-backed prediction succeeds and reports the catalog's modelled
  engine release, its own provenance, and the pool memory the build states;
* a disaggregated prediction reports memory for both its prefill and decode
  pools.

It is deliberately narrower than ``docs/RELEASE_PROCESS.md`` steps 4 and 5:
the service image and the deployed API are checked there, and this gate does not
build either. Everything here is read from the pinned artifact, so a rewritten
pin, a digest that resolved to another release, a dropped command, or a catalog
the adapter cannot parse fails with the pin named.

Run from ``services/aisimulators``:

    uv run python scripts/smoke_blis_pin.py

The pull uses ``docker`` or ``podman`` (or ``$CONTAINER_ENGINE``) and resolves
the multi-arch index to this host's platform, so no Go toolchain is involved.
Pass ``--binary`` to check an already-extracted binary instead of pulling the
image again; because that path has no image labels to check, the binary has to
state the release itself. A failed run keeps its work directory so the binary
that failed can be inspected; ``--keep`` keeps it after a passing run too.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from tools.api_service.blis.catalog import load_catalog, parse_catalog
from tools.api_service.blis.errors import (
    BlisCatalogError,
    BlisUnsupportedRequest,
)
from tools.api_service.blis.service import (
    EstimateInput,
    estimate,
    supported_model_ids,
)

DEFAULT_CONTAINERFILE = SERVICE_ROOT / "Containerfile"

_ARG = re.compile(r"^ARG\s+(BLIS_[A-Z_]+)=(.*)$")
_PREFERRED_MODELS = (
    "01-ai/Yi-34B",
    "Qwen/Qwen3-32B",
    "meta-llama/Llama-3.1-8B-Instruct",
    "Qwen/Qwen2.5-7B-Instruct",
)
_PREFERRED_SYSTEMS = ("h100_sxm", "h200_sxm", "a100_sxm", "l40s", "b200_sxm")
_PREFERRED_TP = (2, 1, 4)
_MAX_PREDICT_ATTEMPTS = 18
#: Catalog and version reports are local reads; minutes mean the binary is stuck.
_REPORT_TIMEOUT_SECONDS = 120
#: A first pull of the release image; minutes mean the registry is stuck.
_PULL_TIMEOUT_SECONDS = 600
#: The tag-and-digest form the Containerfile has to use for its BLIS stage.
_BLIS_FROM = "FROM ${BLIS_IMAGE}@${BLIS_IMAGE_DIGEST} AS blis"
#: An uncommented instruction, not a mention of one in a comment: a commented
#: pin beside an active `FROM ${BLIS_IMAGE}` would pass a substring search while
#: the build used the tag alone.
_BLIS_FROM_INSTRUCTION = re.compile(
    r"^FROM\s+\$\{BLIS_IMAGE\}@\$\{BLIS_IMAGE_DIGEST\}\s+AS\s+blis(\s|$)"
)
_IMAGE = re.compile(r"^[a-z0-9][a-z0-9._/-]*:v\d+\.\d+\.\d+$")
_DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
_COMMIT = re.compile(r"^[0-9a-f]{40}$")


class SmokeFailure(RuntimeError):
    """A checked fact did not hold; the message says which one."""


@dataclass(frozen=True)
class BlisPin:
    """The release facts the Containerfile states for the image's BLIS binary."""

    image: str
    digest: str
    version: str
    commit: str

    @property
    def reference(self) -> str:
        """The image reference the pull uses: the tag and the index digest."""
        return f"{self.image}@{self.digest}"

    @property
    def release(self) -> str:
        """The upstream release `/simulators` reports for this build."""
        return f"v{self.version}"


@dataclass(frozen=True)
class PulledImage:
    """The extracted binary plus the OCI labels that prove which release it is."""

    binary: Path
    #: The release the image's `org.opencontainers.image.version` label states.
    version: str
    #: The commit the image's `org.opencontainers.image.revision` label states.
    revision: str


def parse_containerfile(path: Path = DEFAULT_CONTAINERFILE) -> BlisPin:
    """Read the BLIS release pin the image states.

    The pin is one release image, named by tag and multi-arch index digest. The
    digest is what the pull resolves, so the tag alone cannot move it; the final
    stage repeats the release and the commit it reports, documenting that they
    stay in step with the copied image. Two different non-empty values for one
    argument mean the stages disagree about the pin, so the gate rejects them
    instead of checking only the first.
    """
    text = path.read_text()
    values: dict[str, str] = {}
    for line in text.splitlines():
        match = _ARG.match(line.strip())
        if match is None:
            continue
        key, value = match.group(1), match.group(2).strip().strip('"')
        if not value:
            continue
        pinned = values.get(key)
        if pinned is None:
            values[key] = value
        elif pinned != value:
            raise SmokeFailure(
                f"{path} states {key}={pinned!r} and {key}={value!r}; the stages have to agree on the pin"
            )
    required = {
        "BLIS_IMAGE": "image",
        "BLIS_IMAGE_DIGEST": "digest",
        "BLIS_VERSION": "version",
        "BLIS_COMMIT": "commit",
    }
    missing = [key for key in required if key not in values]
    if missing:
        raise SmokeFailure(f"{path} does not pin {', '.join(missing)}")
    pin = BlisPin(**{field: values[key] for key, field in required.items()})

    if not _IMAGE.fullmatch(pin.image):
        raise SmokeFailure(f"{path} names BLIS_IMAGE={pin.image!r}; want a registry image tagged vX.Y.Z")
    if not _DIGEST.fullmatch(pin.digest):
        raise SmokeFailure(f"{path} names BLIS_IMAGE_DIGEST={pin.digest!r}; want a sha256 index digest")
    if pin.image.rsplit(":", 1)[-1] != pin.release:
        raise SmokeFailure(
            f"{path} names BLIS_IMAGE={pin.image!r} but BLIS_VERSION={pin.version!r}; "
            "the image tag and the version the image states have to agree"
        )
    if not _COMMIT.fullmatch(pin.commit):
        raise SmokeFailure(f"{path} names BLIS_COMMIT={pin.commit!r}; want a full commit id")
    if not _copies_the_pinned_image(text):
        raise SmokeFailure(
            f"{path} has no active {_BLIS_FROM!r}; the BLIS stage has to copy the pinned image by tag and digest"
        )
    return pin


def _copies_the_pinned_image(text: str) -> bool:
    """Return whether an uncommented instruction copies the pin by tag and digest.

    Dockerfile comments cannot be distinguished from instructions by substring,
    so a commented-out pin beside an active tag-only `FROM` would otherwise pass
    this gate while the image built without the digest.
    """
    for line in text.splitlines():
        instruction = line.strip()
        if instruction.startswith("#"):
            continue
        if _BLIS_FROM_INSTRUCTION.match(instruction):
            return True
    return False


def _run(
    command: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            cwd=cwd,
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except FileNotFoundError as exc:
        raise SmokeFailure(f"{command[0]} is required to read the pin: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise SmokeFailure(f"{' '.join(command)} timed out after {exc.timeout}s") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        raise SmokeFailure(f"{' '.join(command)} failed:\n{detail}") from exc


def _container_engine() -> str:
    """The container CLI the gate pulls and extracts with."""
    named = os.environ.get("CONTAINER_ENGINE", "").strip()
    if named:
        return named
    for candidate in ("docker", "podman"):
        if shutil.which(candidate):
            return candidate
    raise SmokeFailure("docker or podman is required to pull the pinned BLIS image; set CONTAINER_ENGINE")


def _check_image_labels(pin: BlisPin, labels: dict[str, Any]) -> tuple[str, str]:
    """Prove the pulled image states the release and commit the pin names.

    A release image is built without VCS stamping, so its binary reports no
    build identity. The image's OCI labels are the release's own statement of
    what it is; the tag plus digest select the artifact, and these labels tie
    that artifact to the release and commit the service reports.
    """
    version = labels.get("org.opencontainers.image.version")
    revision = labels.get("org.opencontainers.image.revision")
    if not isinstance(version, str) or not version:
        raise SmokeFailure(f"{pin.reference} states no org.opencontainers.image.version label")
    if not isinstance(revision, str) or not revision:
        raise SmokeFailure(f"{pin.reference} states no org.opencontainers.image.revision label")
    if version.removeprefix("v") != pin.version:
        raise SmokeFailure(
            f"{pin.reference} labels itself {version!r}, but the pin states BLIS_VERSION={pin.version!r}"
        )
    if revision != pin.commit:
        raise SmokeFailure(
            f"{pin.reference} labels commit {revision!r}, but the pin states BLIS_COMMIT={pin.commit!r}"
        )
    return version, revision


def pull_pinned_binary(pin: BlisPin, workdir: Path) -> PulledImage:
    """Pull the pinned release image, prove its labels, and extract its binary.

    The pull names the index digest, so it resolves to this host's platform and
    the gate reads exactly the artifact the Containerfile copies, with no
    toolchain in between.
    """
    engine = _container_engine()
    binary = workdir / "blis"
    _run([engine, "pull", pin.reference], timeout=_PULL_TIMEOUT_SECONDS)
    try:
        labels = json.loads(
            _run(
                [engine, "image", "inspect", "--format", "{{json .Config.Labels}}", pin.reference],
                timeout=_REPORT_TIMEOUT_SECONDS,
            ).stdout
            or "{}"
        )
    except json.JSONDecodeError as exc:
        raise SmokeFailure(f"{engine} did not report {pin.reference}'s labels as JSON: {exc}") from exc
    version, revision = _check_image_labels(pin, labels or {})
    created = _run([engine, "create", pin.reference], timeout=_REPORT_TIMEOUT_SECONDS).stdout.strip()
    if not created:
        raise SmokeFailure(f"{engine} create {pin.reference} named no container")
    try:
        _run(
            [engine, "cp", f"{created}:/usr/local/bin/blis", str(binary)],
            timeout=_REPORT_TIMEOUT_SECONDS,
        )
    finally:
        # The container exists only to be copied from; never leave it behind,
        # even when the copy failed. Cleanup is best effort: a hung or failing
        # `rm` must not replace the copy failure that sent us here.
        try:
            subprocess.run(
                [engine, "rm", "--force", created],
                capture_output=True,
                text=True,
                check=False,
                timeout=_REPORT_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            print(f"warning: {engine} rm {created} timed out; the container may linger", file=sys.stderr)
    if not binary.is_file():
        raise SmokeFailure(f"{pin.reference} carries no /usr/local/bin/blis")
    binary.chmod(0o755)
    return PulledImage(binary=binary, version=version, revision=revision)


def _blis_json(binary: Path, *arguments: str) -> dict[str, Any]:
    try:
        completed = subprocess.run(
            [str(binary), *arguments, "--json"],
            check=True,
            capture_output=True,
            text=True,
            # A report that never returns would leave the job hanging instead of
            # failing it, and keep the work directory the gate retains on failure.
            timeout=_REPORT_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as exc:
        raise SmokeFailure(f"blis {' '.join(arguments)} timed out after {exc.timeout}s") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        raise SmokeFailure(f"blis {' '.join(arguments)} failed:\n{detail}") from exc
    try:
        document = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise SmokeFailure(f"blis {' '.join(arguments)} did not report JSON: {exc}") from exc
    if not isinstance(document, dict):
        raise SmokeFailure(f"blis {' '.join(arguments)} reported {type(document).__name__}, not an object")
    return document


def check_version(
    version_report: dict[str, Any], pin: BlisPin, *, image_labels: bool = False
) -> dict[str, str]:
    """Prove the binary is the pinned release and report each engine's release.

    The published release image is built without VCS stamping, so its binary
    reports its build as ``unknown``. That is accepted only when the caller has
    proved the release and commit from the pulled image's own labels
    (``image_labels``); a supplied binary with no label proof has to state the
    release itself. Any release it does state has to be the pinned one.
    """
    reported = version_report.get("inference_sim")
    if not isinstance(reported, str) or not reported:
        raise SmokeFailure(f"blis version --json names no inference_sim build: {version_report!r}")
    base, _, suffix = reported.removeprefix("v").partition("+")
    if base == "unknown":
        if not image_labels:
            raise SmokeFailure(
                "the binary reports no build identity and no image labels were checked; "
                "pull the pinned image or pass a binary that states its release"
            )
    elif base != pin.version:
        raise SmokeFailure(
            f"the pinned binary reports {base!r}, but the image states BLIS_VERSION={pin.version!r}; "
            "a digest that resolved to another release has to fail, not be renamed"
        )
    # A release image prints its tag alone. A build suffix, when the binary
    # carries one, is the commit: it has to be the commit the tag pins.
    if suffix and suffix != pin.commit:
        raise SmokeFailure(f"the pinned binary reports commit {suffix!r}, but the image pins {pin.commit!r}")
    engines = version_report.get("engines")
    if not isinstance(engines, list) or not engines:
        raise SmokeFailure("blis version --json reports no serving engines")
    releases: dict[str, str] = {}
    for engine in engines:
        if not isinstance(engine, dict):
            raise SmokeFailure(f"blis version --json reports a malformed engine entry: {engine!r}")
        kind = engine.get("kind")
        modelled = engine.get("kernel_behaviour_version")
        roles = engine.get("roles")
        if not isinstance(kind, str) or not kind:
            raise SmokeFailure(f"an engine entry names no kind: {engine!r}")
        if not isinstance(modelled, str) or not modelled:
            raise SmokeFailure(f"engine {kind!r} reports no modelled release: {engine!r}")
        if not isinstance(roles, list) or not roles:
            raise SmokeFailure(f"engine {kind!r} reports no serving roles: {engine!r}")
        if not all(isinstance(role, str) and role.strip() for role in roles):
            # The adapter drops a role it cannot read; the gate would then be
            # proving roles the service never sees.
            raise SmokeFailure(f"engine {kind!r} reports a serving role that is not a name: {engine!r}")
        releases[kind] = modelled
    return releases


def check_catalog(catalog_report: dict[str, Any]) -> None:
    """Prove the adapter can read every catalog section the build reports."""
    for section in ("models", "chips", "fabrics"):
        entries = catalog_report.get(section)
        if not isinstance(entries, list) or not entries:
            raise SmokeFailure(f"blis catalog list --json reports no {section}")
    try:
        catalog = parse_catalog(catalog_report)
    except BlisCatalogError as exc:
        raise SmokeFailure(f"the adapter cannot parse the catalog report: {exc}") from exc
    # The parser drops an entry that states no name and ignores a board power it
    # cannot read, so check the parsed chips: the gate and the adapter must agree
    # on which hardware has power to report.
    if not any(chip.tdp_watts for chip in catalog.chips.values()):
        raise SmokeFailure(
            "no parsed catalog chip states a positive board power (tdp_watts); the power report would be unavailable"
        )


def check_catalog_schema(binary: Path, catalog_report: dict[str, Any], workdir: Path) -> None:
    """Validate the catalog report against the schema the build publishes.

    The document schema is optional: a build that predates its publication reads
    and prices exactly the same catalog, so the gate reports that the build has
    no schema to validate against rather than failing a pin the adapter can
    still read. A build that publishes the schema must accept its own report.
    """
    try:
        published = subprocess.run(
            [str(binary), "schema", "catalog"],
            capture_output=True,
            text=True,
            timeout=_REPORT_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SmokeFailure(f"blis schema catalog timed out after {exc.timeout}s") from exc
    if published.returncode != 0:
        detail = (published.stderr or published.stdout).strip()[-600:]
        if "no schema for document" in detail:
            print("  schema: the build publishes no catalog document schema; skipped")
            return
        raise SmokeFailure(
            f"blis schema catalog failed (exit {published.returncode}): {detail or 'no diagnostics'}"
        )

    document = workdir / "catalog.json"
    document.write_text(json.dumps(catalog_report))
    try:
        validated = subprocess.run(
            [str(binary), "schema", "validate", "catalog", str(document)],
            capture_output=True,
            text=True,
            timeout=_REPORT_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SmokeFailure(f"blis schema validate catalog timed out after {exc.timeout}s") from exc
    if validated.returncode != 0:
        detail = (validated.stderr or validated.stdout).strip()[-600:]
        raise SmokeFailure(
            "the build refused its own catalog report under the published schema: "
            f"{detail or f'exit {validated.returncode}'}"
        )
    print("  schema: the catalog report validates against the published document schema")


def _candidate_models() -> list[str]:
    catalog = load_catalog()
    listed = supported_model_ids(catalog)
    preferred = [model for model in _PREFERRED_MODELS if model in listed]
    remainder = [model for model in listed if model not in preferred]
    return (preferred + remainder)[:6]


def _candidate_systems() -> list[str]:
    from configiq.systems import supported_systems

    catalog = load_catalog()
    operational = [system for system in sorted(supported_systems()) if catalog.chip(system) is not None]
    preferred = [system for system in _PREFERRED_SYSTEMS if system in operational]
    return (preferred + [system for system in operational if system not in preferred])[:4]


def _estimate(model: str, system: str, tp: int, *, fabric: str | None = None, mode: str = "agg"):
    return estimate(
        EstimateInput(
            model_path=model,
            system=system,
            backend="vllm",
            backend_version=None,
            isl=128,
            osl=8,
            concurrency=1,
            tp=tp,
            pp=1,
            dp=1,
            mode=mode,
            fabric=fabric,
            prefill_tp_size=tp if mode == "disagg" else None,
            decode_tp_size=tp if mode == "disagg" else None,
            prefill_batch_size=1 if mode == "disagg" else None,
            decode_batch_size=1 if mode == "disagg" else None,
        )
    )


def check_prediction(pin: BlisPin, releases: dict[str, str]) -> tuple[str, str, int]:
    """Run one catalog-backed prediction and prove what it reports."""
    last_error: Exception | None = None
    attempts = 0
    for model in _candidate_models():
        for system in _candidate_systems():
            for tp in _PREFERRED_TP:
                if attempts >= _MAX_PREDICT_ATTEMPTS:
                    break
                attempts += 1
                try:
                    prediction = _estimate(model, system, tp)
                except (BlisUnsupportedRequest, BlisCatalogError) as exc:
                    last_error = exc
                    continue
                provenance = prediction.provenance
                if provenance.get("simulator") != "blis":
                    raise SmokeFailure(f"a BLIS prediction reported simulator {provenance.get('simulator')!r}")
                if provenance.get("simulator_version") != pin.release:
                    raise SmokeFailure(
                        f"a prediction reports BLIS {provenance.get('simulator_version')!r}, "
                        f"but the build reports {pin.release!r}"
                    )
                if not provenance.get("resolved_model"):
                    raise SmokeFailure("a prediction resolved no catalog model")
                if provenance.get("engine_version") != releases.get("vllm"):
                    raise SmokeFailure(
                        f"a prediction reports vLLM {provenance.get('engine_version')!r}, "
                        f"but the build models {releases.get('vllm')!r}"
                    )
                if prediction.summary.get("ttft_ms") is None:
                    raise SmokeFailure("a prediction completed without a TTFT aggregate")
                if not prediction.memory_pools:
                    raise SmokeFailure("a prediction states no pool memory for its own run")
                print(f"  predict: {model} on {system} tp={tp} -> {prediction.summary['ttft_ms']} ms TTFT")
                return model, system, tp
    raise SmokeFailure(f"no catalog-backed prediction succeeded after {attempts} attempt(s): {last_error}")


def check_disaggregated_prediction(model: str, system: str, tp: int, catalog: dict[str, Any]) -> None:
    """Prove a P/D run reports memory for both of its pools."""
    fabrics = [fabric["name"] for fabric in catalog["fabrics"] if isinstance(fabric, dict) and fabric.get("name")]
    if not fabrics:
        raise SmokeFailure("the catalog states no fabric, so a P/D run cannot be priced")
    ordered = ["roce-200g", *[fabric for fabric in fabrics if fabric != "roce-200g"]]
    last_error: Exception | None = None
    for fabric in ordered:
        try:
            prediction = _estimate(model, system, tp, fabric=fabric, mode="disagg")
        except (BlisUnsupportedRequest, BlisCatalogError) as exc:
            last_error = exc
            continue
        roles = {pool.role for pool in prediction.memory_pools}
        if roles != {"prefill", "decode"}:
            raise SmokeFailure(f"a P/D run reported pool memory for {sorted(roles) or 'no pool'}, not both pools")
        if any(pool.kv.bytes_per_rank <= 0 for pool in prediction.memory_pools):
            raise SmokeFailure("a P/D run reported a pool with no KV bytes")
        print(f"  predict disagg: {model} on {system} tp={tp} over {fabric} -> {sorted(roles)} pools")
        return
    raise SmokeFailure(f"no disaggregated prediction succeeded over {fabrics}: {last_error}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--containerfile", type=Path, default=DEFAULT_CONTAINERFILE)
    parser.add_argument("--binary", type=Path, help="check this binary instead of pulling the pinned image")
    parser.add_argument("--keep", action="store_true", help="keep the work directory for inspection")
    args = parser.parse_args(argv)

    try:
        pin = parse_containerfile(args.containerfile)
        print(
            f"BLIS pin: {pin.release} ({pin.commit})\n"
            f"  image {pin.reference}"
        )
        # A failed check keeps the pull it was run against: the version or
        # catalog that did not parse is the evidence, and deleting it would
        # leave the failure to be reproduced from scratch.
        workdir = Path(tempfile.mkdtemp(prefix="blis-pin-"))
        keep = args.keep
        try:
            if args.binary:
                # A bare name would be looked up on PATH, so pin the path the
                # caller named before either the report commands or BLIS_BINARY
                # use it.
                supplied = args.binary.expanduser().resolve()
                if not supplied.is_file() or not os.access(supplied, os.X_OK):
                    raise SmokeFailure(f"--binary is not an executable file: {supplied}")
                # The adapter accepts only a binary named blis, so hand it one.
                # A copy keeps that rule and leaves the caller's file untouched.
                binary = workdir / "blis"
                shutil.copy2(supplied, binary)
                print(f"  using the supplied binary: {supplied}")
                labels_verified = False
            else:
                pulled = pull_pinned_binary(pin, workdir)
                binary = pulled.binary
                print(
                    f"  using the extracted binary: {binary}\n"
                    f"  image labels: {pulled.version} ({pulled.revision})"
                )
                labels_verified = True
            # Report and price with the pin under test, not the runtime
            # defaults this checkout happens to state.
            os.environ["BLIS_BINARY"] = str(binary)
            os.environ["BLIS_VERSION"] = pin.version
            os.environ["BLIS_COMMIT"] = pin.commit
            # The gate names the binary it pulled; an inherited BLIS_HOME would
            # only reject it for living outside a layout the image does not have.
            os.environ.pop("BLIS_HOME", None)
            version_report = _blis_json(binary, "version")
            releases = check_version(version_report, pin, image_labels=labels_verified)
            print(f"  version: {', '.join(f'{kind} {release}' for kind, release in sorted(releases.items()))}")

            catalog = _blis_json(binary, "catalog", "list")
            check_catalog(catalog)
            print(
                f"  catalog: {len(catalog['models'])} models, "
                f"{len(catalog['chips'])} chips, {len(catalog['fabrics'])} fabrics"
            )
            check_catalog_schema(binary, catalog, workdir)

            model, system, tp = check_prediction(pin, releases)
            check_disaggregated_prediction(model, system, tp, catalog)
        except Exception:
            # A prediction can fail with an adapter error rather than a
            # SmokeFailure; the pull that produced the failure is the
            # evidence either way.
            keep = True
            raise
        finally:
            if keep:
                print(f"  kept the work directory: {workdir}")
            else:
                shutil.rmtree(workdir, ignore_errors=True)
    except SmokeFailure as exc:
        print(f"BLIS pin smoke failed: {exc}", file=sys.stderr)
        return 1
    print("BLIS pin smoke passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
