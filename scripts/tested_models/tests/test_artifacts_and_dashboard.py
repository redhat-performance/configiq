from __future__ import annotations

import json
import sys

import build_dashboard
import build_registry
import pandas as pd
import pytest
import validate_artifacts


def _write_labeled_pair(labeled_dir, pair: str, *, records: int = 600) -> None:
    labeled_dir.mkdir(parents=True, exist_ok=True)
    levels = (1, 2, 4, 8, 16)
    frame = pd.DataFrame(
        {
            "isl": [1000.0] * records,
            "osl": [1000.0] * records,
            "turns": [1.0] * records,
            "tp": [1.0] * records,
            "concurrency": [levels[index % len(levels)] for index in range(records)],
            "output_tok/sec": [float(index % 100) for index in range(records)],
            "request_latency_median": [float(index % 50) for index in range(records)],
            "label_knee": [index % 10 == 0 for index in range(records)],
            "within_tested_region": [index % 3 != 0 for index in range(records)],
            "backend_version": ["vLLM-0.10.2" for _ in range(records)],
        }
    )
    for split, part in (("train", frame.iloc[:400]), ("validation", frame.iloc[400:500]), ("test", frame.iloc[500:])):
        part.to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)


def _dashboard_payload(pair: str) -> dict:
    """A minimal payload the pair page can draw, matching dashboard schema v2."""
    return {
        "schemaVersion": 2,
        "id": pair,
        "throughputCurves": [
            {
                "isl": 1000.0,
                "osl": 1000.0,
                "turns": 1.0,
                "tp": 1.0,
                "sweepId": "sweep-1",
                "backend": "vllm",
                "backendVersions": ["vLLM-0.10.2"],
                "configLabel": "vLLM-0.10.2",
                "points": [
                    {
                        "concurrency": 1.0,
                        "measuredConcurrency": 1.0,
                        "throughput": 100.0,
                        "throughputMin": 90.0,
                        "throughputMax": 110.0,
                        "latency": 10.0,
                        "observations": 1,
                    }
                ],
            }
        ],
    }


def _write_artifacts(model_dir, triton_dir, dashboard_dir, pair: str, report_entry: dict) -> None:
    model_dir.mkdir(parents=True, exist_ok=True)
    report_path = model_dir / "training-report.json"
    report = json.loads(report_path.read_text()) if report_path.exists() else {"pairs": {}}
    report["pairs"][pair] = report_entry
    report_path.write_text(json.dumps(report))
    (model_dir / f"{pair}.json").write_text("{}")
    (model_dir / f"{pair}.metadata.json").write_text("{}")
    (triton_dir / pair / "1").mkdir(parents=True, exist_ok=True)
    (triton_dir / pair / "1" / "xgboost.json").write_text("{}")
    (triton_dir / pair / "config.pbtxt").write_text(
        'backend: "fil"\ninput [ { dims: [ 1 ] } ]\nparameters: { key: "is_classifier" value: { string_value: "true" } }'
    )
    dashboard_dir.mkdir(parents=True, exist_ok=True)
    (dashboard_dir / f"{pair}.json").write_text(json.dumps(_dashboard_payload(pair)))


def _run_validator(registry_dir, dashboard_dir) -> int:
    sys.argv = [
        "validate_artifacts.py",
        "--registry",
        str(registry_dir / "registry.json"),
        "--triton-dir",
        str(registry_dir / "triton"),
        "--dashboard-dir",
        str(dashboard_dir),
    ]
    return validate_artifacts.main()


def test_registry_v2_publishes_validated_pairs_and_keeps_weak_pairs_measured(tmp_path) -> None:
    validated_pair = "model__h200"
    weak_pair = "model__b200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({
        "source": "org/ground-truth",
        "revision": "a" * 40,
        "pairs": [
            {"id": validated_pair, "model_id": "model", "accelerator": "H200", "records": 600},
            {"id": weak_pair, "model_id": "model", "accelerator": "B200", "records": 600},
        ],
    }))
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"approvedModels": ["model", "approved-only"]}))
    labeled_dir = tmp_path / "labeled"
    _write_labeled_pair(labeled_dir, validated_pair)
    _write_labeled_pair(labeled_dir, weak_pair)
    model_dir = tmp_path / "models"
    triton_dir = tmp_path / "triton"
    dashboard_dir = tmp_path / "dashboard"
    _write_artifacts(model_dir, triton_dir, dashboard_dir, validated_pair, {
        "status": "trained",
        "model_format": "xgboost-json",
        "feature_schema": {"feature_names": ["tp"]},
        "validation": {"roc_auc": 0.91, "f1": 0.72},
        "test": {"roc_auc": 0.88, "f1": 0.66},
    })
    _write_artifacts(model_dir, triton_dir, dashboard_dir, weak_pair, {
        "status": "trained",
        "model_format": "xgboost-json",
        "feature_schema": {"feature_names": ["tp"]},
        "test": {"roc_auc": 0.27, "f1": 0.0},
    })

    registry_dir = tmp_path / "registry"
    registry = build_registry.build_registry(
        manifest, model_dir, triton_dir, registry_dir, dashboard_dir,
        labeled_dir=labeled_dir, config_path=config,
    )

    assert registry["schemaVersion"] == 2
    assert registry["gate"] == {
        "minRecords": 100,
        "minTestAuc": 0.70,
        "minTestF1": 0.30,
        "minConcurrencyLevels": 5,
    }
    assert registry["approvedModels"] == ["model", "approved-only"]
    assert registry["dataset"] == {"repo": "org/ground-truth", "revision": "a" * 40}
    by_id = {pair["id"]: pair for pair in registry["pairs"]}
    assert by_id[validated_pair]["status"] == "validated"
    assert by_id[validated_pair]["coverage"]["records"] == 600
    assert by_id[validated_pair]["coverage"]["concurrencyLevelCount"] == 5
    assert by_id[validated_pair]["coverage"]["backendVersions"] == ["vLLM-0.10.2"]
    assert by_id[validated_pair]["coverage"]["backends"] == ["vllm"]
    assert by_id[validated_pair]["coverage"]["workloads"] == [
        {"isl": 1000, "osl": 1000, "turns": 1},
    ]
    assert by_id[validated_pair]["coverage"]["tensorParallelSizes"] == [1]
    assert by_id[weak_pair]["status"] == "measured_no_envelope"
    assert by_id[weak_pair]["diagnostics"]["reasons"] == ["test_auc_below_minimum", "test_f1_below_minimum"]
    assert "classifier" not in by_id[weak_pair]
    assert (registry_dir / "triton" / validated_pair).is_dir()
    assert not (registry_dir / "triton" / weak_pair).exists()

    assert _run_validator(registry_dir, dashboard_dir) == 0

    # A validated pair stays strict about its Triton artifact.
    (registry_dir / "triton" / validated_pair / "config.pbtxt").unlink()
    with pytest.raises(FileNotFoundError):
        _run_validator(registry_dir, dashboard_dir)


def test_validator_rejects_non_immutable_dataset_revision(tmp_path) -> None:
    registry = {
        "schemaVersion": 2,
        "gate": {"minRecords": 100, "minTestAuc": 0.7, "minTestF1": 0.3, "minConcurrencyLevels": 5},
        "approvedModels": [],
        "dataset": {"repo": "org/data", "revision": "main"},
        "pairs": [],
    }
    with pytest.raises(ValueError, match="40-character"):
        validate_artifacts._validate_v2(registry, tmp_path, tmp_path / "dashboard")


def test_registry_keeps_pairs_that_were_never_trained(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200", "records": 20}]}))
    labeled_dir = tmp_path / "labeled"
    _write_labeled_pair(labeled_dir, pair, records=20)
    model_dir = tmp_path / "models"
    triton_dir = tmp_path / "triton"
    dashboard_dir = tmp_path / "dashboard"
    _write_artifacts(model_dir, triton_dir, dashboard_dir, pair, {"status": "skipped_insufficient_groups"})

    registry_dir = tmp_path / "registry"
    registry = build_registry.build_registry(
        manifest, model_dir, triton_dir, registry_dir, dashboard_dir, labeled_dir=labeled_dir,
    )

    entry = registry["pairs"][0]
    assert entry["status"] == "measured_no_envelope"
    assert entry["diagnostics"]["trainingStatus"] == "skipped_insufficient_groups"
    assert entry["diagnostics"]["reasons"] == [
        "classifier_not_trained",
        "records_below_minimum",
        "test_auc_unavailable",
        "test_f1_unavailable",
    ]
    assert _run_validator(registry_dir, dashboard_dir) == 0


def test_registry_surfaces_split_warnings_and_selection_basis(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200", "records": 120}]}))
    labeled_dir = tmp_path / "labeled"
    _write_labeled_pair(labeled_dir, pair, records=120)
    model_dir = tmp_path / "models"
    triton_dir = tmp_path / "triton"
    dashboard_dir = tmp_path / "dashboard"
    _write_artifacts(model_dir, triton_dir, dashboard_dir, pair, {
        "status": "trained",
        "warnings": ["validation_single_class", "test_single_class"],
        "selection_basis": "train_fallback",
        "test": {"roc_auc": None, "f1": 0.0},
    })

    registry_dir = tmp_path / "registry"
    registry = build_registry.build_registry(
        manifest, model_dir, triton_dir, registry_dir, dashboard_dir, labeled_dir=labeled_dir,
    )

    entry = registry["pairs"][0]
    assert entry["status"] == "measured_no_envelope"
    assert entry["diagnostics"]["warnings"] == ["validation_single_class", "test_single_class"]
    assert entry["diagnostics"]["selectionBasis"] == "train_fallback"
    # reasons mirror the gate only; split warnings are reported separately.
    assert entry["diagnostics"]["reasons"] == ["test_auc_unavailable", "test_f1_below_minimum"]
    assert _run_validator(registry_dir, dashboard_dir) == 0


def test_validated_pair_keeps_split_warnings_out_of_gate_reasons(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200", "records": 600}]}))
    labeled_dir = tmp_path / "labeled"
    _write_labeled_pair(labeled_dir, pair)
    model_dir = tmp_path / "models"
    triton_dir = tmp_path / "triton"
    dashboard_dir = tmp_path / "dashboard"
    _write_artifacts(model_dir, triton_dir, dashboard_dir, pair, {
        "status": "trained",
        "model_format": "xgboost-json",
        "feature_schema": {"feature_names": ["tp"]},
        "warnings": ["validation_single_class"],
        "selection_basis": "train_fallback",
        "test": {"roc_auc": 0.88, "f1": 0.66},
    })

    registry_dir = tmp_path / "registry"
    registry = build_registry.build_registry(
        manifest, model_dir, triton_dir, registry_dir, dashboard_dir, labeled_dir=labeled_dir,
    )

    entry = registry["pairs"][0]
    assert entry["status"] == "validated"
    assert entry["gate"] == {"passed": True, "reasons": [], "thresholds": registry["gate"]}
    assert entry["diagnostics"]["warnings"] == ["validation_single_class"]
    assert entry["diagnostics"]["selectionBasis"] == "train_fallback"
    assert "reasons" not in entry["diagnostics"]
    assert _run_validator(registry_dir, dashboard_dir) == 0


def test_validator_rejects_measured_pairs_that_expose_a_classifier(tmp_path) -> None:
    pair = "model__h200"
    registry_dir = tmp_path / "registry"
    registry_dir.mkdir()
    dashboard_dir = tmp_path / "dashboard"
    dashboard_dir.mkdir()
    (dashboard_dir / f"{pair}.json").write_text(json.dumps(_dashboard_payload(pair)))
    (registry_dir / "registry.json").write_text(json.dumps({
        "schemaVersion": 2,
        "gate": {"minRecords": 100, "minTestAuc": 0.7, "minTestF1": 0.3, "minConcurrencyLevels": 5},
        "approvedModels": ["model"],
        "pairs": [{
            "id": pair,
            "modelId": "model",
            "systemId": "h200_sxm",
            "status": "measured_no_envelope",
            "coverage": {"records": 10, "concurrencyLevelCount": 1},
            "dashboardPath": f"dashboard/{pair}.json",
            "classifier": "xgboost",
        }],
    }))

    with pytest.raises(ValueError, match="exposes classifier artifacts"):
        _run_validator(registry_dir, dashboard_dir)


def test_dashboard_validator_rejects_a_stale_schema(tmp_path) -> None:
    pair = "model__h200"
    path = tmp_path / f"{pair}.json"
    payload = _dashboard_payload(pair)
    payload["schemaVersion"] = 1
    path.write_text(json.dumps(payload))

    with pytest.raises(ValueError, match="schemaVersion 1"):
        validate_artifacts._validate_dashboard(pair, path)


def test_dashboard_validator_rejects_a_payload_with_no_drawable_curve(tmp_path) -> None:
    pair = "model__h200"
    path = tmp_path / f"{pair}.json"
    payload = _dashboard_payload(pair)
    payload["throughputCurves"][0]["points"] = []
    path.write_text(json.dumps(payload))

    with pytest.raises(ValueError, match="has no points"):
        validate_artifacts._validate_dashboard(pair, path)

    path.write_text(json.dumps({"schemaVersion": 2, "id": pair, "throughputCurves": []}))
    with pytest.raises(ValueError, match="has no throughput curves"):
        validate_artifacts._validate_dashboard(pair, path)


def test_dashboard_validator_rejects_points_without_coordinates(tmp_path) -> None:
    pair = "model__h200"
    path = tmp_path / f"{pair}.json"
    payload = _dashboard_payload(pair)
    payload["throughputCurves"][0]["points"] = [{}]
    path.write_text(json.dumps(payload))

    with pytest.raises(ValueError, match="has an invalid throughput"):
        validate_artifacts._validate_dashboard(pair, path)


def test_dashboard_validator_rejects_a_missing_file(tmp_path) -> None:
    with pytest.raises(ValueError, match="unreadable"):
        validate_artifacts._validate_dashboard("model__h200", tmp_path / "model__h200.json")


def test_validator_rejects_a_pair_with_measurements_but_no_dashboard_path(tmp_path) -> None:
    registry_dir = tmp_path / "registry"
    registry_dir.mkdir()
    (registry_dir / "registry.json").write_text(json.dumps({
        "schemaVersion": 2,
        "gate": {"minRecords": 100, "minTestAuc": 0.7, "minTestF1": 0.3, "minConcurrencyLevels": 5},
        "approvedModels": [],
        "pairs": [{
            "id": "model__h200",
            "modelId": "model",
            "systemId": "h200_sxm",
            "status": "measured_no_envelope",
            "coverage": {"records": 600, "concurrencyLevelCount": 5},
            "diagnostics": {"trainingStatus": "trained"},
        }],
    }))

    with pytest.raises(ValueError, match="no dashboard path"):
        _run_validator(registry_dir, tmp_path / "dashboard")


def test_dashboard_payload_contains_only_sanitized_derived_data(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200"}]}))
    labeled_dir = tmp_path / "labeled"
    model_dir = tmp_path / "models"
    labeled_dir.mkdir()
    model_dir.mkdir()
    levels = (1, 2, 4, 8, 16)
    rows = [
        {
            "isl": 1000.0,
            "osl": 1000.0,
            "turns": 1.0,
            "tp": 1.0,
            "concurrency": levels[index % len(levels)],
            "output_tok/sec": float(index % 100),
            "request_latency_median": float(index % 50),
            "label_knee": index % 10 == 0,
            "within_tested_region": index % 3 != 0,
            "runtime_args": "https://secret.invalid",
        }
        for index in range(120)
    ]
    frame = pd.DataFrame(rows)
    for split in ("train", "validation", "test"):
        frame.to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)
    (model_dir / f"{pair}.metadata.json").write_text(
        json.dumps({
            "status": "trained",
            "feature_schema": {"feature_names": ["tp"]},
            "validation": {"roc_auc": 0.9, "f1": 0.75},
            "test": {"roc_auc": 0.88, "f1": 0.7},
        })
    )
    (model_dir / f"{pair}.json").write_text("{}")

    class FakeModel:
        feature_importances_: list[float]

        def __init__(self):
            self.feature_importances_ = [1.0]

        def load_model(self, path):
            assert path == model_dir / f"{pair}.json"

    monkeypatch.setattr(build_dashboard, "XGBClassifier", FakeModel)
    output_dir = tmp_path / "dashboard"
    assert build_dashboard.build_dashboard(manifest, labeled_dir, model_dir, output_dir) == 1

    payload = json.loads((output_dir / f"{pair}.json").read_text())
    serialized = json.dumps(payload)
    assert "runtime_args" not in serialized
    assert "secret.invalid" not in serialized
    assert payload["records"] == 360
    assert payload["hasEnvelope"] is True
    assert payload["schemaVersion"] == 2
    assert payload["labelDistribution"] == {"within": 240, "outside": 120}
    assert payload["featureImportance"] == [{"feature": "tp", "importance": 1.0}]
    assert payload["test"] == {"roc_auc": 0.88, "f1": 0.7}
    assert payload["throughputCurves"]
    assert "throughputLatencyByConcurrency" not in payload


def test_dashboard_hides_classifier_evidence_for_gate_failing_pairs(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200", "records": 600}]}))
    labeled_dir = tmp_path / "labeled"
    model_dir = tmp_path / "models"
    _write_labeled_pair(labeled_dir, pair)
    model_dir.mkdir(parents=True)
    (model_dir / f"{pair}.metadata.json").write_text(
        json.dumps({
            "status": "trained",
            "feature_schema": {"feature_names": ["tp"]},
            "validation": {"roc_auc": 0.55, "f1": 0.2},
            "test": {"roc_auc": 0.52, "f1": 0.18},
        })
    )
    (model_dir / f"{pair}.json").write_text("{}")

    class _UnexpectedModel:
        def __init__(self) -> None:
            raise AssertionError("a gate-failing pair must not load its classifier")

    monkeypatch.setattr(build_dashboard, "XGBClassifier", _UnexpectedModel)
    output_dir = tmp_path / "dashboard"
    assert build_dashboard.build_dashboard(manifest, labeled_dir, model_dir, output_dir) == 1

    payload = json.loads((output_dir / f"{pair}.json").read_text())
    assert payload["hasEnvelope"] is False
    assert "validation" not in payload
    assert "test" not in payload
    assert payload["featureImportance"] == []
    assert payload["throughputCurves"]


def test_dashboard_keeps_measurements_when_no_classifier_was_trained(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200"}]}))
    labeled_dir = tmp_path / "labeled"
    model_dir = tmp_path / "models"
    labeled_dir.mkdir()
    model_dir.mkdir()
    frame = pd.DataFrame([{"concurrency": 1, "within_tested_region": 1}])
    for split in ("train", "validation", "test"):
        frame.to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)
    (model_dir / f"{pair}.metadata.json").write_text(json.dumps({"status": "skipped_single_class_train"}))

    output_dir = tmp_path / "dashboard"
    assert build_dashboard.build_dashboard(manifest, labeled_dir, model_dir, output_dir) == 1

    payload = json.loads((output_dir / f"{pair}.json").read_text())
    assert payload["hasEnvelope"] is False
    assert payload["trainingStatus"] == "skipped_single_class_train"
    assert payload["featureImportance"] == []
    assert payload["records"] == 3


def test_dashboard_removes_a_stale_payload_for_a_pair_without_labeled_rows(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200"}]}))
    labeled_dir = tmp_path / "labeled"
    model_dir = tmp_path / "models"
    labeled_dir.mkdir()
    model_dir.mkdir()
    (model_dir / f"{pair}.metadata.json").write_text(json.dumps({"status": "skipped_no_aggregate_rows"}))
    output_dir = tmp_path / "dashboard"
    output_dir.mkdir()
    stale = output_dir / f"{pair}.json"
    stale.write_text(json.dumps({"schemaVersion": 2, "throughputCurves": []}))

    # The pair has no labeled frame this run, so the older payload must not
    # survive alongside the freshly skipped pairs.
    assert build_dashboard.build_dashboard(manifest, labeled_dir, model_dir, output_dir) == 0
    assert not stale.exists()


def test_dashboard_curves_separate_workloads_sweeps_and_turn_counts(tmp_path) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair, "model_id": "model", "accelerator": "H200"}]}))
    labeled_dir = tmp_path / "labeled"
    model_dir = tmp_path / "models"
    labeled_dir.mkdir()
    model_dir.mkdir()
    base = {
        "isl": 1000.0, "osl": 1000.0, "turns": 1.0, "tp": 1.0,
        "within_tested_region": 1,
        "backend": "vllm",
    }
    rows = [
        {**base, "concurrency": 10.0, "output_tok/sec": 1000.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "measurement_kind": "aggregate"},
        {**base, "concurrency": 20.0, "output_tok/sec": 1800.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "measurement_kind": "aggregate"},
        # Same workload and TP, different run configuration: a second sweep.
        {**base, "concurrency": 10.0, "output_tok/sec": 1200.0, "backend_version": "vLLM-0.31.0", "chunked_prefill_enabled": True, "measurement_kind": "aggregate"},
        # Same everything but a different token budget: a distinct sweep.
        {**base, "concurrency": 10.0, "output_tok/sec": 1100.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "max_num_batched_tokens": 8192.0, "measurement_kind": "aggregate"},
        # Same workload and sweep, different TP: its own line.
        {**base, "tp": 2.0, "concurrency": 10.0, "output_tok/sec": 2000.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "measurement_kind": "aggregate"},
        # A multi-turn aggregate run is a different workload.
        {**base, "turns": 5.0, "concurrency": 10.0, "output_tok/sec": 1500.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "measurement_kind": "aggregate"},
        # A per-turn window belongs to neither family and must never be plotted.
        {**base, "turns": 5.0, "concurrency": 10.0, "output_tok/sec": 10.0, "backend_version": "vLLM-0.24.0", "chunked_prefill_enabled": False, "measurement_kind": "per_turn"},
    ]
    frame = pd.DataFrame(rows)
    for split in ("train", "validation", "test"):
        frame.to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)
    (model_dir / f"{pair}.metadata.json").write_text(json.dumps({"status": "skipped_single_class_train"}))

    output_dir = tmp_path / "dashboard"
    assert build_dashboard.build_dashboard(manifest, labeled_dir, model_dir, output_dir) == 1

    payload = json.loads((output_dir / f"{pair}.json").read_text())
    curves = payload["throughputCurves"]
    assert all(
        point["throughput"] != 10.0
        for curve in curves
        for point in curve["points"]
    )

    single_turn = [curve for curve in curves if curve["turns"] == 1 and curve["tp"] == 1]
    assert len(single_turn) == 3
    assert {tuple(curve["backendVersions"]) for curve in single_turn} == {
        ("vLLM-0.24.0",),
        ("vLLM-0.31.0",),
    }

    assert any(curve["turns"] == 1 and curve["tp"] == 2 for curve in curves)
    multi_turn = [curve for curve in curves if curve["turns"] == 5]
    assert len(multi_turn) == 1
    assert [point["throughput"] for point in multi_turn[0]["points"]] == [1500.0]


def test_coverage_records_workload_shapes_and_tensor_parallel_widths(tmp_path) -> None:
    pair = "model__h200"
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    frame = pd.DataFrame([
        {
            "isl": 1000.0, "osl": 1000.0, "turns": 1.0, "tp": 1.0,
            "concurrency": 1.0, "backend_version": "vLLM-0.24.0",
        },
        {
            "isl": 8000.0, "osl": 1000.0, "turns": 5.0, "tp": 2.0,
            "concurrency": 2.0, "backend_version": "vLLM-0.24.0",
        },
        {
            # A duplicate shape must appear once, not once per row.
            "isl": 1000.0, "osl": 1000.0, "turns": 1.0, "tp": 1.0,
            "concurrency": 4.0, "backend_version": "vLLM-0.24.0",
        },
    ])
    frame.to_parquet(labeled_dir / f"{pair}.train.parquet", index=False)

    coverage = build_registry.coverage_for(pair, labeled_dir, 0)

    assert coverage["workloads"] == [
        {"isl": 1000, "osl": 1000, "turns": 1},
        {"isl": 8000, "osl": 1000, "turns": 5},
    ]
    assert coverage["tensorParallelSizes"] == [1, 2]


def test_coverage_treats_a_missing_turn_count_as_single_turn(tmp_path) -> None:
    pair = "model__h200"
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    # turns is frequently unrecorded on whole-run summaries. Training and the
    # dashboard read that as one turn, so coverage must keep the measured shape
    # instead of hiding it.
    frame = pd.DataFrame([
        {
            "isl": 100000.0, "osl": 1000.0, "turns": None, "tp": 1.0,
            "concurrency": 1.0, "backend_version": "vLLM-0.24.0",
        },
    ])
    frame.to_parquet(labeled_dir / f"{pair}.train.parquet", index=False)

    coverage = build_registry.coverage_for(pair, labeled_dir, 0)

    assert coverage["workloads"] == [{"isl": 100000, "osl": 1000, "turns": 1}]


def test_coverage_omits_unrecorded_zero_length_workloads(tmp_path) -> None:
    pair = "model__h200"
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    # A zero length means the run did not record its shape. It must never be
    # advertised as a measured zero-token workload, even if an older labeled
    # split predates the manifest filter.
    frame = pd.DataFrame([
        {
            "isl": 0.0, "osl": 0.0, "turns": 1.0, "tp": 1.0,
            "concurrency": 1.0, "backend_version": "vLLM-0.24.0",
        },
        {
            "isl": 1000.0, "osl": 1000.0, "turns": 1.0, "tp": 1.0,
            "concurrency": 2.0, "backend_version": "vLLM-0.24.0",
        },
    ])
    frame.to_parquet(labeled_dir / f"{pair}.train.parquet", index=False)

    coverage = build_registry.coverage_for(pair, labeled_dir, 0)

    assert coverage["workloads"] == [{"isl": 1000, "osl": 1000, "turns": 1}]


def test_coverage_omits_dimensions_the_bundle_does_not_record(tmp_path) -> None:
    pair = "model__h200"
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    # Older labeled frames carry only concurrency; the workload and tensor
    # columns are absent, so support must not see an empty "measured" list.
    frame = pd.DataFrame({
        "concurrency": [1.0, 2.0],
        "backend_version": ["vLLM-0.24.0", "vLLM-0.24.0"],
    })
    frame.to_parquet(labeled_dir / f"{pair}.train.parquet", index=False)

    coverage = build_registry.coverage_for(pair, labeled_dir, 0)

    assert "workloads" not in coverage
    assert "tensorParallelSizes" not in coverage
    assert coverage["concurrencyLevels"] == [1.0, 2.0]


def test_optional_coverage_is_validated_only_when_present() -> None:
    # A bundle built before the fields existed stays readable.
    validate_artifacts._validate_optional_coverage(
        {"records": 600, "concurrencyLevelCount": 5}, "model__h200",
    )
    validate_artifacts._validate_optional_coverage(
        {
            "workloads": [{"isl": 1000, "osl": 1000, "turns": 1}],
            "tensorParallelSizes": [1, 2, 4],
        },
        "model__h200",
    )
    with pytest.raises(TypeError, match="must be a list"):
        validate_artifacts._validate_optional_coverage({"workloads": {}}, "model__h200")
    with pytest.raises(ValueError, match="negative"):
        validate_artifacts._validate_optional_coverage(
            {"workloads": [{"isl": -1, "osl": 1000, "turns": 1}]}, "model__h200",
        )
    with pytest.raises(ValueError, match="non-integer"):
        validate_artifacts._validate_optional_coverage(
            {"workloads": [{"isl": 1000, "osl": 1000, "turns": 1.5}]}, "model__h200",
        )
    with pytest.raises(ValueError, match="tensorParallelSizes"):
        validate_artifacts._validate_optional_coverage(
            {"tensorParallelSizes": [0]}, "model__h200",
        )


def test_gate_rejects_non_finite_metrics() -> None:
    coverage = {
        "records": 600,
        "concurrencyLevels": [1, 2, 4, 8, 16],
        "concurrencyLevelCount": 5,
        "backendVersions": ["vLLM-0.10.2"],
    }
    for non_finite in (float("nan"), float("inf"), float("-inf")):
        gate = build_registry.evaluate_gate(
            {"status": "trained", "test": {"roc_auc": non_finite, "f1": 0.9}},
            coverage,
        )
        assert gate["passed"] is False
        assert "test_auc_unavailable" in gate["reasons"]

        gate = build_registry.evaluate_gate(
            {"status": "trained", "test": {"roc_auc": 0.9, "f1": non_finite}},
            coverage,
        )
        assert gate["passed"] is False
        assert "test_f1_unavailable" in gate["reasons"]
