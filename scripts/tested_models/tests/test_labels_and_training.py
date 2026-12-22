from __future__ import annotations

import json
import sys

import build_registry
import label_data
import numpy as np
import pandas as pd
import pytest
import train_classifiers


def test_labels_do_not_flag_latency_when_training_baseline_is_missing() -> None:
    train = pd.DataFrame([{"model_id": "model", "accelerator": "H200", "tp": 1, "isl": 1000, "osl": 1000, "concurrency": 1, "measured rps": 1.0, "output_tok/sec": 10}])
    validation = train.copy()
    test = train.copy()

    labeled, rules = label_data.label_pair(train, validation, test)

    assert rules["train_latency_baseline"] is None
    assert labeled["train"]["label_latency"].tolist() == [0]
    assert labeled["train"]["within_tested_region"].tolist() == [1]


def test_labels_exclude_per_turn_windows_from_every_split() -> None:
    aggregate = {
        "model_id": "model", "accelerator": "H200", "tp": 1,
        "isl": 1000, "osl": 1000, "turns": 1, "concurrency": 10,
        "measured rps": 2.0, "output_tok/sec": 2000.0,
    }
    per_turn = {
        **aggregate,
        "turns": 5,
        "measured rps": None,
        "output_tok/sec": 10.0,
    }
    frame = pd.DataFrame([aggregate, per_turn])

    labeled, rules = label_data.label_pair(frame, frame, frame)

    for split in ("train", "validation", "test"):
        assert labeled[split]["output_tok/sec"].tolist() == [2000.0]
    assert rules["train_aggregate_rows"] == 1
    assert rules["train_rows_excluded"] == 1
    assert rules["train_median_efficiency"] == 2000.0


def test_labels_reject_a_split_without_aggregate_measurements() -> None:
    frame = pd.DataFrame([{
        "model_id": "model", "accelerator": "H200", "tp": 1,
        "isl": 1000, "osl": 1000, "turns": 5, "concurrency": 10,
        "measured rps": None, "output_tok/sec": 10.0,
    }])

    with pytest.raises(ValueError, match="no aggregate measurements"):
        label_data.label_pair(frame, frame, frame)


def _single_run_frame(**overrides) -> pd.DataFrame:
    row = {
        "model_id": "model", "accelerator": "H200", "tp": 1,
        "isl": 1000, "osl": 1000, "turns": 1, "concurrency": 10,
        "measured rps": 2.0, "output_tok/sec": 2000.0,
        "errored_requests": 0, "successful_requests": 1000,
    }
    row.update(overrides)
    return pd.DataFrame([row])


def test_labels_accept_a_small_error_share() -> None:
    frame = _single_run_frame(errored_requests=1, successful_requests=999)

    labeled, rules = label_data.label_pair(frame, frame, frame)

    assert labeled["train"]["label_failure"].tolist() == [0]
    assert labeled["train"]["within_tested_region"].tolist() == [1]
    assert rules["error_rate_ceiling"] == 0.05


def test_labels_flag_an_error_dominated_run() -> None:
    frame = _single_run_frame(errored_requests=600, successful_requests=400)

    labeled, _ = label_data.label_pair(frame, frame, frame)

    assert labeled["train"]["label_failure"].tolist() == [1]


def test_labels_flag_a_run_with_no_successful_requests() -> None:
    frame = _single_run_frame(errored_requests=0, successful_requests=0)

    labeled, _ = label_data.label_pair(frame, frame, frame)

    assert labeled["train"]["label_failure"].tolist() == [1]


def test_labeling_skips_a_pair_without_aggregate_rows_and_removes_stale_files(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair}]}))
    split_dir = tmp_path / "splits"
    split_dir.mkdir()
    frame = pd.DataFrame([{
        "model_id": "model", "accelerator": "H200", "tp": 1,
        "isl": 1000, "osl": 1000, "turns": 5, "concurrency": 10,
        "measured rps": None, "output_tok/sec": 10.0,
    }])
    for split in ("train", "validation", "test"):
        frame.to_parquet(split_dir / f"{pair}.{split}.parquet", index=False)
    output_dir = tmp_path / "labeled"
    output_dir.mkdir()
    stale = output_dir / f"{pair}.train.parquet"
    frame.to_parquet(stale, index=False)

    monkeypatch.setattr(label_data, "read_manifest", lambda _: [pd.DataFrame({"pair_id": [pair]})])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "label_data.py",
            "--manifest",
            str(manifest),
            "--split-dir",
            str(split_dir),
            "--output-dir",
            str(output_dir),
        ],
    )

    assert label_data.main() == 0
    rules = json.loads((output_dir / "label-rules.json").read_text())
    assert rules[pair]["status"] == "skipped_no_aggregate_rows"
    # A previous run must not leave a frame that training would still consume.
    assert not stale.exists()


def test_training_skips_a_pair_without_labeled_files_and_removes_a_stale_model(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair}]}))
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    (labeled_dir / "label-rules.json").write_text(json.dumps({pair: {"status": "skipped_no_aggregate_rows"}}))
    model_dir = tmp_path / "models"
    model_dir.mkdir()
    stale = [model_dir / f"{pair}{suffix}" for suffix in (".json", ".metadata.json", ".config.pbtxt")]
    for path in stale:
        path.write_text("stale")

    monkeypatch.setattr(train_classifiers, "read_manifest", lambda _: [pd.DataFrame({"pair_id": [pair]})])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "train_classifiers.py",
            "--manifest",
            str(manifest),
            "--labeled-dir",
            str(labeled_dir),
            "--output-dir",
            str(model_dir),
        ],
    )

    assert train_classifiers.main() == 0
    report = json.loads((model_dir / "training-report.json").read_text())
    assert report["pairs"][pair]["status"] == "skipped_no_aggregate_rows"
    assert not any(path.exists() for path in stale)


def test_training_treats_unexpected_missing_labeled_files_as_an_error(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair}]}))
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    (labeled_dir / "label-rules.json").write_text(json.dumps({pair: {}}))
    frame = pd.DataFrame([{"within_tested_region": 1}])
    frame.to_parquet(labeled_dir / f"{pair}.train.parquet", index=False)
    model_dir = tmp_path / "models"
    model_dir.mkdir()
    stale = [model_dir / f"{pair}{suffix}" for suffix in (".json", ".metadata.json", ".config.pbtxt")]
    for path in stale:
        path.write_text("stale")

    monkeypatch.setattr(train_classifiers, "read_manifest", lambda _: [pd.DataFrame({"pair_id": [pair]})])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "train_classifiers.py",
            "--manifest",
            str(manifest),
            "--labeled-dir",
            str(labeled_dir),
            "--output-dir",
            str(model_dir),
        ],
    )

    assert train_classifiers.main() == 1
    report = json.loads((model_dir / "training-report.json").read_text())
    assert report["pairs"][pair]["status"] == "error_missing_labeled_rows"
    assert report["pairs"][pair]["missing_splits"] == ["validation", "test"]
    # An incomplete run is not a skip: the previous bundle stays in place.
    assert all(path.exists() for path in stale)


def test_training_reports_single_class_train_data_without_fitting(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair}]}))
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    frame = pd.DataFrame([{"within_tested_region": 1, "model_id": "model", "accelerator": "H200"}])
    for split in ("train", "validation", "test"):
        frame.to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)
    (labeled_dir / "label-rules.json").write_text(json.dumps({pair: {}}))

    monkeypatch.setattr(train_classifiers, "read_manifest", lambda _: [pd.DataFrame({"pair_id": [pair]})])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "train_classifiers.py",
            "--manifest",
            str(manifest),
            "--labeled-dir",
            str(labeled_dir),
            "--output-dir",
            str(tmp_path / "models"),
        ],
    )

    assert train_classifiers.main() == 0
    report = json.loads((tmp_path / "models" / "training-report.json").read_text())
    assert report["pairs"][pair]["status"] == "skipped_single_class_train"


class _FixedModel:
    """Stand-in classifier so a threshold can be exercised without fitting."""

    def __init__(self, probabilities: list[float]) -> None:
        self._probabilities = np.array(probabilities)

    def predict_proba(self, _matrix: pd.DataFrame) -> np.ndarray:
        return np.column_stack([1.0 - self._probabilities, self._probabilities])


def test_metrics_apply_the_requested_threshold() -> None:
    matrix = pd.DataFrame(index=range(3))
    labels = pd.Series([1, 1, 0])

    strict = train_classifiers._metrics(_FixedModel([0.9, 0.6, 0.4]), matrix, labels, 0.85)
    loose = train_classifiers._metrics(_FixedModel([0.9, 0.6, 0.4]), matrix, labels, 0.5)

    assert strict["recall"] == pytest.approx(0.5)
    assert loose["recall"] == pytest.approx(1.0)
    assert loose["f1"] > strict["f1"]


def test_decision_bands_keep_the_near_boundary_below_the_confident_one() -> None:
    for within in train_classifiers.THRESHOLD_GRID:
        bands = train_classifiers._bands(within)
        assert bands["within_region_probability"] == within
        assert bands["uncertain_probability"] < bands["within_region_probability"]


def test_decision_bands_leave_the_historical_mid_point_in_place() -> None:
    # A pair that keeps the default boundary must keep the published mid point;
    # only a boundary below it may pull the near-band down with it.
    assert train_classifiers._bands(train_classifiers.WITHIN_THRESHOLD) == {
        "within_region_probability": train_classifiers.WITHIN_THRESHOLD,
        "uncertain_probability": train_classifiers.UNCERTAIN_THRESHOLD,
    }
    lowered = train_classifiers._bands(0.42)
    assert lowered["uncertain_probability"] < 0.42
    assert lowered["uncertain_probability"] > 0


def _training_frame(split: str) -> pd.DataFrame:
    """Configuration groups with both label classes, unique to one split."""
    rows = []
    for group in range(4):
        for step in range(6):
            inside = step < 3
            rows.append({
                "model_id": "model",
                "accelerator": "H200",
                "tp": 1 + group % 3,
                "isl": 1000,
                "osl": 1000,
                "turns": 1,
                "concurrency": 10 * (step + 1),
                "output_tok/sec": 20000.0 if inside else 100.0,
                "within_tested_region": 1 if inside else 0,
                "configuration_group": f"{split}-group-{group}",
            })
    return pd.DataFrame(rows)


def test_calibration_is_deterministic_and_reports_its_decision() -> None:
    frame = _training_frame("train")
    matrix, _ = train_classifiers.feature_matrix(frame, frame)
    labels = frame["within_tested_region"].astype(int)
    params = train_classifiers._candidates()[0]

    first = train_classifiers._calibrate_threshold(frame, matrix, labels, params, 7)
    second = train_classifiers._calibrate_threshold(frame, matrix, labels, params, 7)

    assert first == second
    assert first["source"] in {"default", "calibrated"}
    assert isinstance(first["reason"], str)
    assert first["reference"]["threshold"] == train_classifiers.WITHIN_THRESHOLD
    if first["source"] == "calibrated":
        calibrated = first["calibrated"]
        assert first["threshold"] == calibrated["threshold"]
        assert calibrated["precision"] >= train_classifiers.THRESHOLD_PRECISION_FLOOR
        assert calibrated["positive_predictions"] >= train_classifiers.THRESHOLD_MIN_POSITIVE_PREDICTIONS
        assert calibrated["f1"] >= first["reference"]["f1"] + train_classifiers.THRESHOLD_MIN_OOF_GAIN
    else:
        assert first["threshold"] == train_classifiers.WITHIN_THRESHOLD


def test_threshold_selection_adopts_a_cut_that_improves_out_of_fold_f1() -> None:
    # Perfect separation at 0.60/0.20: the default 0.85 cut predicts nothing, so
    # the lower cut is a real gain and must be adopted.
    labels = pd.Series([1] * 12 + [0] * 12)
    probabilities = pd.Series([0.60] * 12 + [0.20] * 12)

    best, reason = train_classifiers._select_threshold(labels, probabilities)

    assert reason == "out_of_fold_f1_improved"
    assert best is not None
    assert best["threshold"] == 0.60
    assert best["precision"] == 1.0


def test_threshold_selection_keeps_the_default_when_it_already_separates() -> None:
    # The reference cut is already perfect, so any other perfect cut is only a
    # tie and the caller keeps the default boundary rather than moving it.
    labels = pd.Series([1] * 12 + [0] * 12)
    probabilities = pd.Series([0.95] * 12 + [0.05] * 12)

    best, reason = train_classifiers._select_threshold(labels, probabilities)

    assert reason == "calibrated_threshold_does_not_improve_f1"
    assert best is not None and best["f1"] == 1.0


def test_threshold_selection_refuses_a_cut_that_breaks_the_precision_floor() -> None:
    # Only four rows are confidently inside, below the minimum positive
    # predictions, and every cut that emits enough of them also labels most of
    # the overloaded rows "within". No cut is acceptable, so none is adopted.
    labels = pd.Series([1] * 4 + [1] * 8 + [0] * 12)
    probabilities = pd.Series([0.95] * 4 + [0.50] * 8 + [0.50] * 12)

    best, reason = train_classifiers._select_threshold(labels, probabilities)

    assert reason == "no_threshold_meets_precision_floor"
    assert best is None


def test_calibration_keeps_the_default_boundary_without_configuration_groups() -> None:
    frame = _training_frame("train").drop(columns=["configuration_group"])
    matrix, _ = train_classifiers.feature_matrix(frame, frame)
    labels = frame["within_tested_region"].astype(int)

    report = train_classifiers._calibrate_threshold(
        frame, matrix, labels, train_classifiers._candidates()[0], 7
    )

    assert report["reason"] == "missing_configuration_groups"
    assert report["source"] == "default"
    assert report["threshold"] == train_classifiers.WITHIN_THRESHOLD


def test_training_records_a_boundary_and_the_reference_figure(tmp_path, monkeypatch) -> None:
    pair = "model__h200"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [{"id": pair}]}))
    labeled_dir = tmp_path / "labeled"
    labeled_dir.mkdir()
    for split in ("train", "validation", "test"):
        _training_frame(split).to_parquet(labeled_dir / f"{pair}.{split}.parquet", index=False)
    (labeled_dir / "label-rules.json").write_text(json.dumps({pair: {}}))

    monkeypatch.setattr(train_classifiers, "read_manifest", lambda _: [pd.DataFrame({"pair_id": [pair]})])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "train_classifiers.py",
            "--manifest",
            str(manifest),
            "--labeled-dir",
            str(labeled_dir),
            "--output-dir",
            str(tmp_path / "models"),
        ],
    )

    assert train_classifiers.main() == 0
    entry = json.loads((tmp_path / "models" / "training-report.json").read_text())["pairs"][pair]
    bands = entry["thresholds"]
    assert bands["uncertain_probability"] < bands["within_region_probability"]
    assert entry["threshold_calibration"]["threshold"] == bands["within_region_probability"]
    # Both figures score the same held-out rows; only the boundary differs.
    assert entry["test_at_reference_threshold"]["rows"] == entry["test"]["rows"]
    assert entry["test"]["rows"] > 0


def test_registry_rejects_a_pair_whose_bands_cross() -> None:
    with pytest.raises(ValueError, match="must stay below"):
        build_registry.pair_thresholds({
            "thresholds": {"within_region_probability": 0.40, "uncertain_probability": 0.50},
        })
    with pytest.raises(ValueError, match="both decision thresholds"):
        build_registry.pair_thresholds({"thresholds": {"within_region_probability": 0.40}})


def test_registry_accepts_a_pair_that_records_no_thresholds() -> None:
    # Bundle artefacts predating calibration stay readable; the API client falls
    # back to its own defaults rather than the build inventing a boundary.
    assert build_registry.pair_thresholds({}) == {}
