from __future__ import annotations

import json
import sys

import pandas as pd
import split_dataset
from stage5_common import feature_matrix, normalize_backend_version, normalize_features, read_manifest


def test_training_reads_only_whole_run_summaries(tmp_path) -> None:
    source = tmp_path / "pair.parquet"
    pd.DataFrame([
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "turn_index": None, "ttft_median": 100},
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "turn_index": 0, "ttft_median": 900},
    ]).to_parquet(source, index=False)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))

    [frame] = read_manifest(manifest)
    assert len(frame) == 1
    assert frame["ttft_median"].iloc[0] == 100


def test_training_ignores_rows_with_an_unrecorded_workload_shape(tmp_path) -> None:
    source = tmp_path / "pair.parquet"
    pd.DataFrame([
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "isl": 0, "osl": 0, "turn_index": None},
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "isl": 1000, "osl": 1000, "turn_index": None},
    ]).to_parquet(source, index=False)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))

    [frame] = read_manifest(manifest)

    assert frame[["isl", "osl"]].values.tolist() == [[1000.0, 1000.0]]


def test_split_is_deterministic_and_keeps_configuration_groups_together(tmp_path, monkeypatch) -> None:
    source_dir = tmp_path / "data" / "tested-models" / "datasets"
    source_dir.mkdir(parents=True)
    rows = [{"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": value} for value in range(10)]
    rows += [{"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": value} for value in range(10)]
    source = source_dir / "model__h200.parquet"
    pd.DataFrame(rows).to_parquet(source, index=False)
    manifest = tmp_path / "data" / "tested-models" / "dataset-manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))

    def run(output_dir):
        monkeypatch.setattr(
            sys,
            "argv",
            ["split_dataset.py", "--manifest", str(manifest), "--output-dir", str(output_dir)],
        )
        assert split_dataset.main() == 0
        return {split: pd.read_parquet(output_dir / f"model__h200.{split}.parquet") for split in ("train", "validation", "test")}

    first = run(tmp_path / "splits-one")
    second = run(tmp_path / "splits-two")
    assert [frame["configuration_group"].tolist() for frame in first.values()] == [
        frame["configuration_group"].tolist() for frame in second.values()
    ]
    groups_by_split = {split: set(frame["configuration_group"]) for split, frame in first.items()}
    assert not groups_by_split["train"] & groups_by_split["validation"]
    assert not groups_by_split["train"] & groups_by_split["test"]
    assert not groups_by_split["validation"] & groups_by_split["test"]


def test_training_drops_a_recorded_zero_even_when_the_other_length_is_absent(tmp_path) -> None:
    source = tmp_path / "pair.parquet"
    pd.DataFrame([
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "isl": 0},
        {"model_id": "model", "accelerator": "H200", "concurrency": 8, "isl": 1000},
    ]).to_parquet(source, index=False)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))

    [frame] = read_manifest(manifest)

    # A recorded zero is unrecorded even when the other length column is
    # missing; a positive length with no output length keeps the fallback.
    assert frame["isl"].tolist() == [1000]


def test_split_and_label_keep_a_pair_with_no_recorded_shape_out_of_training(tmp_path, monkeypatch) -> None:
    import label_data

    source = tmp_path / "model__h200.parquet"
    pd.DataFrame([
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": 8, "isl": 0, "osl": 0},
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": 16, "isl": 0, "osl": 0},
    ]).to_parquet(source, index=False)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))
    split_dir = tmp_path / "splits"
    labeled_dir = tmp_path / "labeled"

    monkeypatch.setattr(sys, "argv", ["split_dataset.py", "--manifest", str(manifest), "--output-dir", str(split_dir)])
    assert split_dataset.main() == 0
    summary = json.loads((split_dir / "split-summary.json").read_text())
    # The pair is still known, so a report can name it, but it contributes no
    # rows to any split.
    assert summary["pairs"]["model__h200"]["rows"] == 0

    monkeypatch.setattr(
        sys,
        "argv",
        [
            "label_data.py",
            "--manifest", str(manifest),
            "--split-dir", str(split_dir),
            "--output-dir", str(labeled_dir),
        ],
    )
    assert label_data.main() == 0
    rules = json.loads((labeled_dir / "label-rules.json").read_text())
    assert rules["model__h200"]["status"] == "skipped_no_aggregate_rows"


def test_split_summary_records_per_version_family_support(tmp_path, monkeypatch) -> None:
    source_dir = tmp_path / "data" / "tested-models" / "datasets"
    source_dir.mkdir(parents=True)
    rows = [
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": value, "version": "vLLM-0.24.0", "backend": "vllm"}
        for value in range(10)
    ] + [
        {"model_id": "model", "accelerator": "H200", "tp": 2, "concurrency": value, "version": "0.31.0", "backend": "vllm"}
        for value in range(10)
    ]
    source = source_dir / "model__h200.parquet"
    pd.DataFrame(rows).to_parquet(source, index=False)
    manifest = tmp_path / "data" / "tested-models" / "dataset-manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": "model__h200", "model_id": "model", "path": str(source)}]}))
    output = tmp_path / "splits"

    monkeypatch.setattr(
        sys,
        "argv",
        ["split_dataset.py", "--manifest", str(manifest), "--output-dir", str(output)],
    )
    assert split_dataset.main() == 0

    summary = json.loads((output / "split-summary.json").read_text())
    support = summary["pairs"]["model__h200"]["versions"]
    assert set(support) == {"vLLM-0.24", "vLLM-0.31"}
    for family in support.values():
        assert set(family) == {"train", "validation", "test"}
        assert sum(frame["rows"] for frame in family.values()) == 10
    # Aggregate rows exist, so train must be able to fit an envelope.
    assert summary["pairs"]["model__h200"]["aggregate_train"] == "present"


def _measurement_frame() -> pd.DataFrame:
    """Three configuration groups: two aggregate, one per-turn only."""
    frame = pd.DataFrame([
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": 4, "measured rps": 1.0, "output_tok/sec": 100.0},
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": 4, "turns": 5, "output_tok/sec": 10.0},
        {"model_id": "model", "accelerator": "H200", "tp": 1, "concurrency": 8, "measured rps": 2.0, "output_tok/sec": 200.0},
    ])
    frame["configuration_group"] = ["aggregate-test", "per-turn", "aggregate-validation"]
    return frame


def test_split_moves_an_aggregate_group_into_train_when_all_are_held_out() -> None:
    frame = _measurement_frame()
    groups = ["aggregate-test", "per-turn", "aggregate-validation"]
    assignments = {
        "aggregate-test": "test",
        "per-turn": "validation",
        "aggregate-validation": "validation",
    }

    moved, status = split_dataset._ensure_aggregate_training_group(frame, assignments, groups)

    # Validation is preferred, and the per-turn group keeps it populated.
    assert status == "moved_from_validation"
    assert moved["aggregate-validation"] == "train"
    assert moved["per-turn"] == "validation"
    assert moved["aggregate-test"] == "test"


def test_split_leaves_assignments_alone_when_train_already_has_an_aggregate_group() -> None:
    frame = _measurement_frame()
    groups = ["aggregate-test", "per-turn", "aggregate-validation"]
    assignments = {
        "aggregate-test": "train",
        "per-turn": "validation",
        "aggregate-validation": "test",
    }

    moved, status = split_dataset._ensure_aggregate_training_group(frame, assignments, groups)

    assert status == "present"
    assert moved == assignments


def test_split_reports_when_a_pair_has_only_per_turn_rows() -> None:
    frame = _measurement_frame()
    groups = ["aggregate-test", "per-turn", "aggregate-validation"]
    assignments = {
        "aggregate-test": "train",
        "per-turn": "validation",
        "aggregate-validation": "test",
    }
    per_turn = frame.copy()
    per_turn["turns"] = 5
    per_turn = per_turn.drop(columns=["measured rps"])

    moved, status = split_dataset._ensure_aggregate_training_group(per_turn, assignments, groups)

    assert status == "no_aggregate_rows"
    assert moved == assignments


def test_feature_matrix_fits_medians_and_categories_from_train_only() -> None:
    train = pd.DataFrame(
        [{"model_id": "a", "accelerator": "H200", "tp": 1, "concurrency": 2, "moe_num_experts": 2}, {"model_id": "a", "accelerator": "H200", "tp": 3, "concurrency": 4, "moe_num_experts": 4}]
    )
    other = pd.DataFrame([{"model_id": "unseen", "accelerator": "B200", "tp": None, "concurrency": 8, "moe_num_experts": None}])

    _, info = feature_matrix(train, other)

    assert info["numeric_medians"]["moe_num_experts"] == 3
    assert info["features"].loc[0, "moe_num_experts"] == 3
    assert "model_id=unseen" not in info["feature_names"]
    assert info["features"].loc[0, "model_id=a"] == 0
    assert "model_id=unseen" not in info["features"]


def test_normalize_backend_version_pools_runtime_and_training_labels() -> None:
    cases = {
        ("vLLM-0.24.0", "vllm"): "vLLM-0.24",
        ("0.24.0", "vllm"): "vLLM-0.24",
        ("AIC-0.10.0-vLLM-0.24.0", "vllm"): "vLLM-0.24",
        ("vLLM-0.24.0", "sglang"): "vLLM-0.24",
        ("sglang-0.5.18-recipe-latency-oriented", "sglang"): "sglang-0.5",
        ("0.5.18", "sglang"): "sglang-0.5",
        ("0.5.18-recipe-latency-oriented", "sglang"): "sglang-0.5",
        ("RHAIIS-3.5-GA", "rhaiis"): "rhaiis-3.5",
        ("RHAIIS-3.2-vLLM-0.9.0", "rhaiis"): "rhaiis-3.2",
        ("current", "vllm"): "unknown",
        (None, None): "unknown",
    }
    for (version, backend), expected in cases.items():
        assert normalize_backend_version(version, backend) == expected


def test_normalize_backend_version_handles_pathological_labels_without_backtracking() -> None:
    assert normalize_backend_version("0." * 5000, "vllm") == "vLLM-0.0"


def test_normalize_features_uses_the_backend_scoped_version_family() -> None:
    frame = pd.DataFrame(
        [
            {"version": "vLLM-0.24.0", "backend": "vllm"},
            {"version": "0.24.0", "backend": "vllm"},
            {"version": "sglang-0.5.18", "backend": "sglang"},
        ]
    )

    result = normalize_features(frame)

    assert result["version"].tolist() == ["vLLM-0.24", "vLLM-0.24", "sglang-0.5"]


def test_request_type_is_not_a_training_feature() -> None:
    frame = pd.DataFrame([
        {
            "model_id": "model",
            "accelerator": "H200",
            "tp": 1,
            "concurrency": 8,
            "request_type": "/v1/chat/completions",
        }
    ])

    assert "request_type" not in normalize_features(frame).columns
    _, info = feature_matrix(frame, frame)
    assert not [name for name in info["feature_names"] if name.startswith("request_type=")]
