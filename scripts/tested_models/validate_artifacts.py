#!/usr/bin/env python3
"""Validate a tested-model registry and its Triton artifact repository.

Registry schema v2 carries measurements even when a pair has no validated
classifier. Validation therefore checks two different contracts:

* ``validated`` pairs must pass the recorded quality gate and have complete
  Triton artifacts.
* ``measured_no_envelope`` pairs must not expose classifier artifacts, so the
  API can serve their graphs without emitting a verdict.
* every pair that declares a dashboard path must carry a schema-v2 payload with
  at least one drawable curve, so a stale artifact set cannot ship.
"""

from __future__ import annotations

import argparse
import json
import math
import re
from pathlib import Path

VALIDATED = "validated"
MEASURED_NO_ENVELOPE = "measured_no_envelope"
SUPPORTED_STATUSES = {VALIDATED, MEASURED_NO_ENVELOPE}
SUPPORTED_DASHBOARD_SCHEMA_VERSION = 2


def _gate_passes(pair: dict, gate: dict) -> bool:
    coverage = pair.get("coverage", {})
    test = (pair.get("metrics") or {}).get("test") or {}
    auc = test.get("roc_auc")
    f1 = test.get("f1")
    return (
        coverage.get("records", 0) >= gate["minRecords"]
        and coverage.get("concurrencyLevelCount", 0) >= gate["minConcurrencyLevels"]
        and auc is not None
        and auc >= gate["minTestAuc"]
        and f1 is not None
        and f1 >= gate["minTestF1"]
    )


def _require_number(record: dict, key: str, where: str) -> float:
    value = record.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{where} has an invalid {key}")
    return float(value)


def _validate_dashboard(pair_id: str, path: Path) -> int:
    """Reject a dashboard the pair page cannot draw.

    The reader only accepts schema v2 and draws ``throughputCurves``. Checking
    the file here is what makes a bundle built by older code fail at build time
    instead of shipping and rendering an empty chart.
    """
    try:
        payload = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"dashboard for {pair_id} is unreadable: {path}") from error
    if not isinstance(payload, dict):
        raise TypeError(f"dashboard for {pair_id} must be an object")
    schema_version = payload.get("schemaVersion")
    if schema_version != SUPPORTED_DASHBOARD_SCHEMA_VERSION:
        raise ValueError(
            f"dashboard for {pair_id} has schemaVersion {schema_version!r}; "
            f"expected {SUPPORTED_DASHBOARD_SCHEMA_VERSION}. Rebuild the tested-model bundle."
        )
    if payload.get("id") != pair_id:
        raise ValueError(f"dashboard for {pair_id} names a different pair: {payload.get('id')!r}")

    curves = payload.get("throughputCurves")
    if not isinstance(curves, list) or not curves:
        raise ValueError(f"dashboard for {pair_id} has no throughput curves")

    for curve_index, curve in enumerate(curves):
        where = f"dashboard for {pair_id} curve {curve_index}"
        if not isinstance(curve, dict):
            raise TypeError(f"{where} must be an object")
        for key in ("isl", "osl", "turns", "tp"):
            _require_number(curve, key, where)
        points = curve.get("points")
        if not isinstance(points, list) or not points:
            raise ValueError(f"{where} has no points")
        for point_index, point in enumerate(points):
            point_where = f"{where} point {point_index}"
            if not isinstance(point, dict):
                raise TypeError(f"{point_where} must be an object")
            throughput = _require_number(point, "throughput", point_where)
            throughput_min = _require_number(point, "throughputMin", point_where)
            throughput_max = _require_number(point, "throughputMax", point_where)
            _require_number(point, "concurrency", point_where)
            if throughput < 0 or throughput_min < 0 or throughput_max < 0:
                raise ValueError(f"{point_where} has a negative throughput")
            if throughput_min > throughput_max:
                raise ValueError(f"{point_where} has throughputMin above throughputMax")
            observations = point.get("observations")
            if isinstance(observations, bool) or not isinstance(observations, int) or observations < 1:
                raise ValueError(f"{point_where} has an invalid observations count")

    return len(curves)


def _validate_optional_coverage(coverage: dict, pair_id: str) -> None:
    """Validate additive coverage fields when a bundle records them.

    Older bundles omit these keys, which means "not recorded" and must stay
    readable. When they are present they must describe real measurements, so a
    reader never derives support from a malformed shape.
    """
    workloads = coverage.get("workloads")
    if workloads is not None:
        if not isinstance(workloads, list):
            raise TypeError(f"coverage workloads for {pair_id} must be a list")
        for index, workload in enumerate(workloads):
            where = f"coverage workload {index} for {pair_id}"
            if not isinstance(workload, dict):
                raise TypeError(f"{where} must be an object")
            for key in ("isl", "osl", "turns"):
                if _require_number(workload, key, where) < 0:
                    raise ValueError(f"{where} has a negative {key}")
            if not float(workload["turns"]).is_integer():
                raise ValueError(f"{where} has a non-integer turns value")
    sizes = coverage.get("tensorParallelSizes")
    if sizes is not None:
        if not isinstance(sizes, list):
            raise TypeError(f"coverage tensorParallelSizes for {pair_id} must be a list")
        for value in sizes:
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise ValueError(
                    f"coverage tensorParallelSizes for {pair_id} must be positive integers",
                )


def _validate_v2(registry: dict, triton_dir: Path, dashboard_dir: Path | None = None) -> set[str]:
    gate = registry.get("gate")
    if not isinstance(gate, dict):
        raise TypeError("registry v2 is missing its validation gate")
    for key in ("minRecords", "minTestAuc", "minTestF1", "minConcurrencyLevels"):
        if not isinstance(gate.get(key), (int, float)):
            raise TypeError(f"registry validation gate is missing {key}")

    approved = registry.get("approvedModels")
    if not isinstance(approved, list) or not all(isinstance(model, str) for model in approved):
        raise ValueError("registry approvedModels must be a string array")

    # Optional for bundles built before provenance was recorded.
    dataset = registry.get("dataset")
    if dataset is not None:
        if not isinstance(dataset, dict):
            raise TypeError("registry dataset provenance must be an object")
        repo = dataset.get("repo")
        revision = dataset.get("revision")
        if not isinstance(repo, str) or not repo.strip():
            raise ValueError("registry dataset repo must be a non-empty string")
        if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision):
            raise ValueError("registry dataset revision must be a full 40-character commit SHA")

    pairs = registry.get("pairs")
    if not isinstance(pairs, list) or not pairs:
        raise ValueError("registry contains no measured pairs")
    if dashboard_dir is None:
        raise TypeError("registry v2 requires a dashboard directory")

    ids = set()
    validated = 0
    for pair in pairs:
        pair_id = pair.get("id")
        if not isinstance(pair_id, str) or pair_id in ids:
            raise ValueError(f"invalid or duplicate pair id: {pair_id}")
        ids.add(pair_id)

        status = pair.get("status")
        if status not in SUPPORTED_STATUSES:
            raise ValueError(f"unsupported pair status for {pair_id}: {status}")
        coverage = pair.get("coverage")
        if not isinstance(coverage, dict):
            raise TypeError(f"missing coverage for {pair_id}")
        for key in ("records", "concurrencyLevelCount"):
            if not isinstance(coverage.get(key), int):
                raise TypeError(f"invalid coverage {key} for {pair_id}")
        _validate_optional_coverage(coverage, pair_id)

        dashboard_path = pair.get("dashboardPath")
        if dashboard_path is None:
            # Only a pair with no aggregate rows has nothing to plot.
            diagnostics = pair.get("diagnostics") or {}
            if diagnostics.get("trainingStatus") != "skipped_no_aggregate_rows":
                raise ValueError(f"pair {pair_id} has measurements but no dashboard path")
        else:
            expected = f"dashboard/{pair_id}.json"
            if dashboard_path != expected:
                raise ValueError(f"pair {pair_id} declares an unexpected dashboard path: {dashboard_path!r}")
            _validate_dashboard(pair_id, dashboard_dir / f"{pair_id}.json")

        if status == MEASURED_NO_ENVELOPE:
            leaked = [key for key in ("classifier", "tritonModel", "featureSchema") if key in pair]
            if leaked:
                raise ValueError(f"measured-only pair exposes classifier artifacts: {pair_id} ({leaked})")
            continue

        validated += 1
        if not _gate_passes(pair, gate):
            raise ValueError(f"validated pair does not pass the registry gate: {pair_id}")
        if pair.get("classifier") != "xgboost":
            raise ValueError(f"unsupported classifier: {pair_id}")
        model_dir = triton_dir / pair_id
        config_path = model_dir / "config.pbtxt"
        model_path = model_dir / "1" / "xgboost.json"
        for path in (config_path, model_path):
            if not path.is_file():
                raise FileNotFoundError(path)
        config = config_path.read_text()
        feature_count = len(pair.get("featureSchema", {}).get("feature_names", []))
        if 'backend: "fil"' not in config or "is_classifier" not in config:
            raise ValueError(f"invalid FIL config: {config_path}")
        if f"dims: [ {feature_count} ]" not in config:
            raise ValueError(f"FIL input dimension does not match feature schema: {config_path}")

    print(f"validated {validated} classifier artifacts, {len(ids) - validated} measured-only pairs")
    return ids


def _validate_v1(registry: dict, triton_dir: Path) -> set[str]:
    pairs = registry.get("pairs")
    if not isinstance(pairs, list) or not pairs:
        raise ValueError("registry contains no classifier pairs")

    ids = set()
    for pair in pairs:
        pair_id = pair.get("id")
        if not isinstance(pair_id, str) or pair_id in ids:
            raise ValueError(f"invalid or duplicate pair id: {pair_id}")
        ids.add(pair_id)
        if pair.get("classifier") != "xgboost":
            raise ValueError(f"unsupported classifier: {pair_id}")
        model_dir = triton_dir / pair_id
        config_path = model_dir / "config.pbtxt"
        model_path = model_dir / "1" / "xgboost.json"
        for path in (config_path, model_path):
            if not path.is_file():
                raise FileNotFoundError(path)
        config = config_path.read_text()
        feature_count = len(pair.get("featureSchema", {}).get("feature_names", []))
        if 'backend: "fil"' not in config or "is_classifier" not in config:
            raise ValueError(f"invalid FIL config: {config_path}")
        if f"dims: [ {feature_count} ]" not in config:
            raise ValueError(f"FIL input dimension does not match feature schema: {config_path}")

    print(f"validated {len(ids)} legacy schema-v1 classifier artifacts")
    return ids


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", type=Path, default=Path("data/tested-models/stage6/registry/registry.json"))
    parser.add_argument("--triton-dir", type=Path, default=Path("data/tested-models/stage6/registry/triton"))
    parser.add_argument("--dashboard-dir", type=Path, default=Path("data/tested-models/stage6/registry/dashboard"))
    args = parser.parse_args()

    registry = json.loads(args.registry.read_text())
    schema_version = registry.get("schemaVersion")
    if schema_version == 2:
        _validate_v2(registry, args.triton_dir, args.dashboard_dir)
    elif schema_version == 1:
        _validate_v1(registry, args.triton_dir)
    else:
        raise ValueError("unsupported registry schema")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
