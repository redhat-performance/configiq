"""Run BLIS's decision stage (`blis front`) over a sweep's own Results.

`blis front` predicts, from the Result documents of one decision case, which
candidates are likely to sit on each Pareto front, how strongly it ranks them,
and whether its artifact can certify a pairwise dominance judgement. It reads
existing Results; it runs and measures nothing. The sweep's measured frontier
stays authoritative, so this report is carried beside it and never replaces it.

The stage is fitted on a fixed case context. A model or chip that context does
not hold cannot be given figures, and a figure this command cannot fill is an
error rather than a guessed value. That error is reported as an unavailable
front with a machine-readable `reason_code` and a plain-language `reason`, so a
caller sees why no prediction exists instead of a fabricated one. The command's
own diagnostic is written for an operator at a terminal; it is logged, and the
public reason never repeats it or advises a flag a caller cannot pass.
"""

from __future__ import annotations

import json
import logging
import math
import tempfile
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from .runner import BlisExecutionError, BlisTimeoutError, run_blis_command
from .runtime import BlisRuntime

logger = logging.getLogger(__name__)

#: The report generation this module reads. A newer report may add fields, but
#: a different generation can change what `fronts` and `front_score` mean.
FRONT_SCHEMA_VERSION = 2

_BASES = frozenset({"simulated", "estimated", "not_simulated"})

#: The classes `blis front` gives a dimension the case's points differ along:
#: (a) training varied it, (b) the simulator carries it with upstream code,
#: (c) neither, so verdicts resting on it are extrapolated.
_DIMENSION_CLASSES = frozenset({"a", "b", "c"})

#: How long `blis front` may take. It reads Result documents and evaluates small
#: trees, so this only bounds a wedged binary.
FRONT_TIMEOUT_SECONDS = 60.0


def _number(value: Any) -> float | None:
    """A finite JSON number, or None for anything else.

    ``json.loads`` accepts an out-of-range literal such as ``1e400`` and
    returns infinity. A report that states a non-finite figure is outside this
    adapter's contract, so it is refused here rather than passed to a client as
    a measurement or a score.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except (OverflowError, ValueError):
        return None
    return number if math.isfinite(number) else None


#: Why a front is unavailable. The set is closed so a client can word each case
#: without reading `reason`:
#: - `case_not_covered`: the artifact's case context holds no figures for this
#:   model or chip, so none can be given without inventing them.
#: - `no_candidates`: the sweep produced no Result to predict from.
#: - `out_of_budget`: no time remained in the sweep's budget for the prediction.
#: - `timeout`: the prediction ran past its time limit.
#: - `failed`: the prediction could not be produced or read.
REASON_CODES = frozenset({"case_not_covered", "no_candidates", "out_of_budget", "timeout", "failed"})

#: What the command's diagnostic says when the artifact's case context lacks a
#: model or a chip. The wording is the binary's; a change there falls through to
#: `failed` (a generic reason) rather than being guessed at.
_NOT_COVERED_MARKERS = ("cannot be filled", "is not in the artifact's case context")

_REASONS = {
    "case_not_covered": "The predicted frontier does not cover this model on this GPU.",
    "timeout": "The predicted frontier took too long to compute for this sweep and was skipped.",
    "failed": "The predicted frontier could not be computed for this sweep.",
}


def _unavailable(reason_code: str, reason: str | None = None) -> dict[str, Any]:
    if reason_code not in REASON_CODES:
        raise ValueError(f"unknown front reason code: {reason_code}")
    return {
        "available": False,
        "reason_code": reason_code,
        "reason": reason if reason is not None else _REASONS[reason_code],
        "epsilon": None,
        "points": [],
        "certification": None,
        "artifact": None,
        "extrapolated": False,
        "dimensions": [],
        "front_basis": None,
    }


def _parse_membership(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    if not isinstance(value.get("answered"), bool) or not isinstance(value.get("on_front"), bool):
        return None
    score = _number(value.get("front_score"))
    if score is None:
        return None
    return {
        "answered": value["answered"],
        "estimated": value.get("estimated") is True,
        "on_front": value["on_front"],
        "front_score": score,
    }


def _parse_point(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    name = value.get("name")
    basis = value.get("basis")
    if not isinstance(name, str) or not name.strip():
        return None
    if not isinstance(basis, str) or basis not in _BASES:
        return None
    raw_fronts = value.get("fronts")
    fronts: dict[str, dict[str, Any]] = {}
    if isinstance(raw_fronts, dict):
        for front, membership in raw_fronts.items():
            if not isinstance(front, str):
                continue
            parsed = _parse_membership(membership)
            # A membership this reads is stated in full, or the report is not
            # one this adapter can read. Drop nothing and score nothing.
            if parsed is None:
                return None
            fronts[front] = parsed
    return {
        "name": name,
        "basis": basis,
        "estimated_because": (
            value.get("estimated_because") if isinstance(value.get("estimated_because"), str) else None
        ),
        "excluded": value.get("excluded") if isinstance(value.get("excluded"), str) else None,
        "fronts": fronts,
    }


def _parse_coverage(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    integer_fields = (
        "training_pairs",
        "pairs",
        "certified",
        "dominance_pairs",
        "certified_dominance",
    )
    parsed: dict[str, Any] = {}
    for field in integer_fields:
        raw = value.get(field)
        if not isinstance(raw, int) or isinstance(raw, bool):
            return None
        parsed[field] = raw
    coverage = _number(value.get("coverage"))
    if coverage is None:
        return None
    bound = value.get("bound")
    if bound is not None and _number(bound) is None:
        return None
    parsed["coverage"] = coverage
    parsed["bound"] = _number(bound)
    return parsed


def _parse_certification(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    available = value.get("available")
    if not isinstance(available, bool):
        return None
    raw_fronts = value.get("fronts")
    fronts: dict[str, dict[str, Any]] = {}
    if isinstance(raw_fronts, dict):
        for front, coverage in raw_fronts.items():
            if not isinstance(front, str):
                continue
            parsed = _parse_coverage(coverage)
            if parsed is None:
                return None
            fronts[front] = parsed
    alpha = value.get("alpha")
    if alpha is not None and _number(alpha) is None:
        alpha = None
    return {
        "available": available,
        "alpha": _number(alpha),
        "fronts": fronts,
    }


def _parse_artifact(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    role_counts = value.get("role_counts")
    parsed_counts: dict[str, int] = {}
    if isinstance(role_counts, dict):
        for role, count in role_counts.items():
            if isinstance(role, str) and isinstance(count, int) and not isinstance(count, bool):
                parsed_counts[role] = count
    return {
        "dir": value.get("dir") if isinstance(value.get("dir"), str) else None,
        "training_data_hash": (
            value.get("training_data_hash") if isinstance(value.get("training_data_hash"), str) else None
        ),
        "writer_commit": (value.get("writer_commit") if isinstance(value.get("writer_commit"), str) else None),
        "role_counts": parsed_counts,
        "features": (
            value.get("features")
            if isinstance(value.get("features"), int) and not isinstance(value.get("features"), bool)
            else None
        ),
    }


def _parse_dimension(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    name = value.get("name")
    dimension_class = value.get("class")
    if not isinstance(name, str) or not name.strip():
        return None
    # (a) varied in training, (b) carried by the simulator's upstream model,
    # (c) neither. A class outside that set cannot be explained to a client.
    if not isinstance(dimension_class, str) or dimension_class not in _DIMENSION_CLASSES:
        return None
    note = value.get("note")
    return {
        "name": name,
        "class": dimension_class,
        "note": note if isinstance(note, str) else None,
    }


def _parse_dimensions(value: Any) -> list[dict[str, Any]] | None:
    if value is None:
        return []
    if not isinstance(value, list):
        return None
    dimensions = [dimension for dimension in (_parse_dimension(raw) for raw in value) if dimension is not None]
    if len(dimensions) != len(value):
        return None
    return dimensions


def parse_front_report(document: Any) -> dict[str, Any] | None:
    """Parse one `blis front` report, or None when it is not a report this reads.

    Unknown fields are ignored, but a field this module reads must have the
    type the report generation states. A malformed report is not repaired: the
    caller reports the front as unavailable.
    """
    if not isinstance(document, dict):
        return None
    if document.get("kind") != "FrontReport":
        return None
    if document.get("schema_version") != FRONT_SCHEMA_VERSION:
        return None
    epsilon = _number(document.get("epsilon"))
    raw_points = document.get("points")
    if epsilon is None or not isinstance(raw_points, list):
        return None
    points = [point for point in (_parse_point(raw) for raw in raw_points) if point is not None]
    if len(points) != len(raw_points):
        return None
    dimensions = _parse_dimensions(document.get("dimensions"))
    if dimensions is None:
        return None
    extrapolated = document.get("extrapolated")
    if extrapolated is not None and not isinstance(extrapolated, bool):
        return None
    # The one basis this generation states. Absent otherwise; an unknown value
    # means the fronts are the stage's, so it is not claimed as the simulator's.
    front_basis = "simulator" if document.get("front_basis") == "simulator" else None
    return {
        "available": True,
        "reason_code": None,
        "reason": None,
        "epsilon": epsilon,
        "points": points,
        "certification": _parse_certification(document.get("certification")),
        "artifact": _parse_artifact(document.get("artifact")),
        "extrapolated": extrapolated is True,
        "dimensions": dimensions,
        "front_basis": front_basis,
    }


def _context(isl: int, osl: int) -> dict[str, dict[str, float]]:
    """The case figures every point of this sweep shares.

    The workload lengths are the request's full ISL and OSL, in logs as the
    stage's training rows state them. The Result's own prompt length is the
    fresh suffix when prefix caching is on, so it is not the case's input
    length; supplying the full length keeps every candidate in one case.
    """
    return {"*": {"lisl": math.log(isl), "losl": math.log(osl)}}


def _run_front(
    runtime: BlisRuntime,
    results: Iterable[tuple[str, dict[str, Any]]],
    *,
    isl: int,
    osl: int,
    deadline: float,
) -> str | None:
    with tempfile.TemporaryDirectory(prefix="configiq-blis-front-") as directory:
        root = Path(directory)
        files: list[str] = []
        for index, (name, result) in enumerate(results):
            # `blis front` names a point by the Result's own `name`; the sweep's
            # candidate id is the label every row in this response already uses.
            document = dict(result)
            document["name"] = name
            path = root / f"result-{index}.json"
            path.write_text(json.dumps(document), encoding="utf-8")
            files.append(str(path))
        context = root / "context.json"
        context.write_text(json.dumps(_context(isl, osl)), encoding="utf-8")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            # Serializing the Results is part of the prediction's cost. A budget
            # that ran out while preparing must not launch the command.
            return None
        return run_blis_command(
            [runtime.binary, "front", "--context", str(context), *files],
            operation="front",
            timeout_seconds=remaining,
        )


def build_front(
    runtime: BlisRuntime,
    results: Iterable[tuple[str, dict[str, Any]]],
    *,
    isl: int,
    osl: int,
    timeout_seconds: float = FRONT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Predict the decision-stage fronts for a sweep's own Results.

    The report is optional. A build without the decision stage, a case the
    artifact does not cover, or a malformed report yields `available: false`
    with a `reason_code` and a plain reason, never a substitute prediction.
    """
    collected = [(name, result) for name, result in results if name and isinstance(result, dict)]
    if not collected:
        return _unavailable("no_candidates", "BLIS did not simulate any candidate to predict a front from.")
    if timeout_seconds <= 0:
        # The prediction is optional; it must never push the measured answer
        # past the caller's deadline.
        return _unavailable("out_of_budget", "No time remained in the Pareto budget to predict a front.")
    deadline = time.monotonic() + timeout_seconds
    try:
        stdout = _run_front(
            runtime,
            collected,
            isl=isl,
            osl=osl,
            deadline=deadline,
        )
    except BlisExecutionError as exc:
        # The diagnostic names a scratch file and advises a flag; it is for the
        # operator's log, not for the response.
        detail = str(exc).strip()
        logger.warning("blis front could not predict this case: %s", detail)
        if isinstance(exc, BlisTimeoutError):
            return _unavailable("timeout")
        if all(marker in detail for marker in _NOT_COVERED_MARKERS):
            return _unavailable("case_not_covered")
        return _unavailable("failed")
    if stdout is None:
        return _unavailable("out_of_budget", "No time remained in the Pareto budget to prepare the front prediction.")
    try:
        document = json.loads(stdout)
    except json.JSONDecodeError:
        logger.warning("blis front printed a report that was not JSON")
        return _unavailable("failed")
    parsed = parse_front_report(document)
    if parsed is None:
        logger.warning("blis front printed a report this adapter cannot read")
        return _unavailable("failed")
    return parsed
