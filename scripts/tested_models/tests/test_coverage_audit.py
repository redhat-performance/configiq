from __future__ import annotations

import json
from pathlib import Path

import audit_coverage
import pandas as pd


def _manifest(tmp_path, frames: dict[str, pd.DataFrame]) -> Path:
    pairs = []
    for pair_id, frame in frames.items():
        path = tmp_path / f"{pair_id}.parquet"
        frame.to_parquet(path, index=False)
        model_id = str(frame["model_id"].iloc[0])
        pairs.append({
            "id": pair_id,
            "model_id": model_id,
            "accelerator": str(frame["accelerator"].iloc[0]),
            "path": str(path),
        })
    manifest = tmp_path / "dataset-manifest.json"
    manifest.write_text(json.dumps({"revision": "abc123", "pairs": pairs}))
    return manifest


def _registry(tmp_path, pairs: list[dict]) -> Path:
    registry = tmp_path / "registry.json"
    registry.write_text(json.dumps({"generatedAt": "2026-12-14T00:00:00Z", "pairs": pairs}))
    return registry


def _config(tmp_path) -> Path:
    config = tmp_path / "config.json"
    config.write_text(json.dumps({
        "approvedModels": ["model-a", "model-missing"],
        "workloadPresets": [{"key": "rag", "label": "RAG / Search", "isl": 16384, "osl": 512}],
    }))
    return config


def _frame(*, model_id: str, records: int, isl: float, osl: float) -> pd.DataFrame:
    return pd.DataFrame({
        "model_id": [model_id] * records,
        "accelerator": ["H200"] * records,
        "isl": [isl] * records,
        "osl": [osl] * records,
        "turns": [1.0] * records,
        "tp": [[1.0, 2.0][index % 2] for index in range(records)],
        "concurrency": [[1.0, 4.0, 8.0][index % 3] for index in range(records)],
        "backend_version": ["vLLM-0.24.0"] * records,
    })


def test_audit_reports_coverage_presets_and_gaps(tmp_path) -> None:
    manifest = _manifest(tmp_path, {
        "model-a__h200": _frame(model_id="model-a", records=120, isl=2048, osl=128),
        "model-b__h200": _frame(model_id="model-b", records=60, isl=16384, osl=512),
    })
    registry = _registry(tmp_path, [
        {
            "id": "model-a__h200",
            "modelId": "model-a",
            "status": "validated",
            "gate": {"reasons": []},
            "metrics": {"test": {"roc_auc": 0.9, "f1": 0.8}},
        },
        {
            "id": "model-b__h200",
            "modelId": "model-b",
            "status": "insufficient_data",
            "gate": {"reasons": ["records"]},
            "metrics": {},
        },
    ])

    report = audit_coverage.build_report(manifest, registry, _config(tmp_path))

    assert report["dataset_revision"] == "abc123"
    assert report["pair_count"] == 2
    assert report["validated_count"] == 1
    assert report["approved_without_pair"] == ["model-missing"]
    assert report["under_record_gate"] == ["model-b__h200"]

    pair = next(item for item in report["pairs"] if item["id"] == "model-a__h200")
    assert pair["status"] == "validated"
    assert pair["shapes"] == [(2048, 128)]
    assert pair["tensor_parallel"] == [1, 2]
    assert pair["concurrency_levels"] == 3

    default_preset = next(item for item in report["presets"] if item["key"] == "default")
    assert default_preset["validated"] == ["model-a__h200"]
    rag_preset = next(item for item in report["presets"] if item["key"] == "rag")
    assert rag_preset["pairs"] == ["model-b__h200"]
    assert rag_preset["validated"] == []


def test_audit_treats_a_fractional_shape_as_its_own_workload(tmp_path) -> None:
    manifest = _manifest(tmp_path, {
        "model-a__h200": _frame(model_id="model-a", records=120, isl=2048.5, osl=128),
    })
    registry = _registry(tmp_path, [{"id": "model-a__h200", "modelId": "model-a", "status": "validated"}])

    report = audit_coverage.build_report(manifest, registry, _config(tmp_path))

    # 2048.5 is not the default 2048/128 preset, so it must not hide the gap.
    assert report["pairs"][0]["shapes"] == [(2048.5, 128.0)]
    assert "default" in report["unmatched_presets"]


def test_audit_reads_the_legacy_tested_models_approved_list(tmp_path) -> None:
    manifest = _manifest(tmp_path, {
        "model-a__h200": _frame(model_id="model-a", records=120, isl=2048, osl=128),
    })
    registry = _registry(tmp_path, [{"id": "model-a__h200", "modelId": "model-a", "status": "validated"}])
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"testedModels": ["model-a", "model-missing"]}))

    report = audit_coverage.build_report(manifest, registry, config)

    assert report["approved_without_pair"] == ["model-missing"]


def test_audit_ignores_unrecorded_zero_length_workloads(tmp_path) -> None:
    manifest = _manifest(tmp_path, {
        "model-a__h200": _frame(model_id="model-a", records=3, isl=0, osl=0),
    })
    registry = _registry(tmp_path, [{"id": "model-a__h200", "modelId": "model-a", "status": "validated"}])

    report = audit_coverage.build_report(manifest, registry, _config(tmp_path))

    assert report["pairs"][0]["shapes"] == []


def test_audit_markdown_names_each_gap(tmp_path) -> None:
    manifest = _manifest(tmp_path, {
        "model-a__h200": _frame(model_id="model-a", records=6, isl=2048, osl=128),
    })
    registry = _registry(tmp_path, [
        {"id": "model-a__h200", "modelId": "model-a", "status": "insufficient_data", "gate": {"reasons": ["records"]}},
    ])

    text = audit_coverage.render_markdown(audit_coverage.build_report(manifest, registry, _config(tmp_path)))

    assert "# Tested-model coverage audit" in text
    assert "`model-a__h200`" in text
    assert "`model-missing`" in text
    assert "`rag`" in text
