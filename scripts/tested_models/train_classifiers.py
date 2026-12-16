#!/usr/bin/env python3
"""Train leakage-safe XGBoost envelope classifiers and export Triton FIL bundles."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.metrics import (
    accuracy_score,
    balanced_accuracy_score,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.model_selection import GroupKFold
from stage5_common import feature_matrix, pair_id_of, read_manifest
from xgboost import XGBClassifier

WITHIN_THRESHOLD = 0.85
UNCERTAIN_THRESHOLD = 0.50
# One probability scale does not fit every pair, so each classifier fits its own
# "within the validated range" boundary. The fitted boundary must still clear a
# precision floor on out-of-fold predictions: lowering it until recall looks
# good would tell users an overloaded configuration is safe.
THRESHOLD_PRECISION_FLOOR = 0.90
THRESHOLD_MIN_POSITIVE_PREDICTIONS = 5
THRESHOLD_MIN_OOF_GAIN = 0.02
THRESHOLD_OOF_FOLDS = 5
THRESHOLD_MIN_GROUPS = 3
THRESHOLD_GRID = tuple(round(float(value), 2) for value in np.arange(0.10, 0.91, 0.01))
# The near-boundary band is a fixed widening below the confident boundary. A
# fitted boundary can fall under the historical 0.50 mid point, which would make
# the near-boundary band unreachable, so derive it from the boundary instead.
UNCERTAIN_BAND_RATIO = 0.8


def _metrics(
    model: XGBClassifier,
    matrix: pd.DataFrame,
    labels: pd.Series,
    threshold: float = WITHIN_THRESHOLD,
) -> dict[str, Any]:
    # A held-out split can be empty once per-turn windows are excluded. That
    # split cannot support a metric; report it as unavailable instead of letting
    # scikit-learn raise and stop the rest of the run.
    if len(labels) == 0:
        return {
            "rows": 0,
            "classes": 0,
            "positive": 0,
            "negative": 0,
            "accuracy": None,
            "balanced_accuracy": None,
            "f1": None,
            "precision": None,
            "recall": None,
            "roc_auc": None,
        }
    probabilities = model.predict_proba(matrix)[:, 1]
    predictions = (probabilities >= threshold).astype(int)
    accuracy = float(accuracy_score(labels, predictions))
    balanced_accuracy = accuracy if labels.nunique() < 2 else float(balanced_accuracy_score(labels, predictions))
    result: dict[str, Any] = {"rows": len(labels), "classes": int(labels.nunique()), "positive": int(labels.sum()), "negative": int((labels == 0).sum()), "accuracy": accuracy, "balanced_accuracy": balanced_accuracy, "f1": float(f1_score(labels, predictions, zero_division=0)), "precision": float(precision_score(labels, predictions, zero_division=0)), "recall": float(recall_score(labels, predictions, zero_division=0))}
    result["roc_auc"] = float(roc_auc_score(labels, probabilities)) if labels.nunique() == 2 else None
    return result


def _remove_model_artifacts(pair: str, output_dir: Path) -> None:
    """Delete a stale bundle so a skipped pair cannot keep an older model."""
    for suffix in (".json", ".metadata.json", ".config.pbtxt"):
        (output_dir / f"{pair}{suffix}").unlink(missing_ok=True)


def _candidates() -> list[dict[str, Any]]:
    return [
        {"max_depth": 2, "learning_rate": 0.08, "n_estimators": 80, "min_child_weight": 2},
        {"max_depth": 3, "learning_rate": 0.05, "n_estimators": 120, "min_child_weight": 2},
        {"max_depth": 2, "learning_rate": 0.05, "n_estimators": 160, "min_child_weight": 1},
    ]


def _bands(within: float) -> dict[str, float]:
    """Place the near-boundary band strictly below the confident boundary."""
    uncertain = min(UNCERTAIN_THRESHOLD, round(UNCERTAIN_BAND_RATIO * within, 2))
    if uncertain >= within:
        # Guard the invariant in case the ratio constant changes later. A pair
        # whose bands cross would report every confident result as "near".
        uncertain = round(max(0.0, within - 0.05), 2)
    return {"within_region_probability": within, "uncertain_probability": uncertain}


def _threshold_metrics(
    labels: pd.Series, probabilities: pd.Series, threshold: float
) -> dict[str, Any]:
    predictions = (probabilities >= threshold).astype(int)
    return {
        "f1": float(f1_score(labels, predictions, zero_division=0)),
        "precision": float(precision_score(labels, predictions, zero_division=0)),
        "recall": float(recall_score(labels, predictions, zero_division=0)),
        "positive_predictions": int(predictions.sum()),
    }


def _select_threshold(
    labels: pd.Series, probabilities: pd.Series
) -> tuple[dict[str, Any] | None, str]:
    """Pick the out-of-fold cut with the best F1 that clears the precision floor.

    Returns the chosen cut (``None`` when no cut qualifies) and the reason, so the
    caller can publish the decision beside the numbers it was based on.
    """
    reference = _threshold_metrics(labels, probabilities, WITHIN_THRESHOLD)
    best: dict[str, Any] | None = None
    for threshold in THRESHOLD_GRID:
        candidate = _threshold_metrics(labels, probabilities, threshold)
        if candidate["positive_predictions"] < THRESHOLD_MIN_POSITIVE_PREDICTIONS:
            continue
        if candidate["precision"] < THRESHOLD_PRECISION_FLOOR:
            continue
        # The grid is ascending, so `>=` keeps the highest cut among equal scores:
        # the most conservative boundary that still performs as well.
        if best is None or candidate["f1"] >= best["f1"]:
            best = {"threshold": threshold, **candidate}
    if best is None:
        return None, "no_threshold_meets_precision_floor"
    if best["f1"] < reference["f1"] + THRESHOLD_MIN_OOF_GAIN:
        return best, "calibrated_threshold_does_not_improve_f1"
    return best, "out_of_fold_f1_improved"


def _calibrate_threshold(
    frame: pd.DataFrame,
    matrix: pd.DataFrame,
    labels: pd.Series,
    params: dict[str, Any],
    seed: int,
) -> dict[str, Any]:
    """Fit a pair's within-boundary from configuration-grouped out-of-fold scores.

    Hyperparameters are still chosen on the validation split, and this only moves
    the probability cut. Fitting the cut on training rows keeps the held-out
    splits measuring a boundary they did not set.

    A candidate cut wins only when out-of-fold predictions at that cut keep
    precision at or above ``THRESHOLD_PRECISION_FLOOR``, emit at least
    ``THRESHOLD_MIN_POSITIVE_PREDICTIONS`` positive predictions, and beat the
    default boundary by ``THRESHOLD_MIN_OOF_GAIN``. Otherwise the pair keeps the
    default boundary and the report says why.
    """
    report: dict[str, Any] = {
        "threshold": WITHIN_THRESHOLD,
        "source": "default",
        "precision_floor": THRESHOLD_PRECISION_FLOOR,
        "min_positive_predictions": THRESHOLD_MIN_POSITIVE_PREDICTIONS,
        "min_oof_gain": THRESHOLD_MIN_OOF_GAIN,
        "reference": None,
        "calibrated": None,
    }
    if "configuration_group" not in frame.columns:
        report["reason"] = "missing_configuration_groups"
        return report
    groups = frame["configuration_group"].astype(str).to_numpy()
    group_count = len(set(groups))
    if group_count < THRESHOLD_MIN_GROUPS:
        report["reason"] = "too_few_configuration_groups"
        return report
    positives = int(labels.sum())
    negatives = int((labels == 0).sum())
    # A cut cannot emit the minimum number of positive predictions from a class
    # thinner than that minimum, and a lopsided fold would make precision noise.
    if min(positives, negatives) < THRESHOLD_MIN_POSITIVE_PREDICTIONS:
        report["reason"] = "too_few_training_rows_per_class"
        return report

    folds = min(THRESHOLD_OOF_FOLDS, group_count)
    probabilities = pd.Series(np.nan, index=frame.index, dtype=float)
    for fold_train, fold_test in GroupKFold(n_splits=folds).split(matrix, labels, groups):
        fold_labels = labels.iloc[fold_train]
        if fold_labels.nunique() < 2:
            report["reason"] = "fold_single_class"
            return report
        # Feature medians are refitted on the fold's own training rows so the
        # held-out fold's values never shape the matrix that scores it.
        fold_matrix, fold_info = feature_matrix(frame.iloc[fold_train], frame.iloc[fold_test])
        model = XGBClassifier(**params, objective="binary:logistic", eval_metric="logloss", random_state=seed, n_jobs=1, tree_method="hist")
        model.fit(fold_matrix, fold_labels)
        probabilities.iloc[fold_test] = model.predict_proba(fold_info["features"])[:, 1]

    scored = probabilities.notna()
    oof_labels = labels[scored]
    oof_probabilities = probabilities[scored]
    report["folds"] = folds
    report["oof_rows"] = len(oof_labels)
    report["oof_positive"] = int(oof_labels.sum())
    report["reference"] = {
        "threshold": WITHIN_THRESHOLD,
        **_threshold_metrics(oof_labels, oof_probabilities, WITHIN_THRESHOLD),
    }
    best, reason = _select_threshold(oof_labels, oof_probabilities)
    report["calibrated"] = best
    report["reason"] = reason
    if best is not None and reason == "out_of_fold_f1_improved":
        report.update({"threshold": best["threshold"], "source": "calibrated"})
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=Path("data/tested-models/dataset-manifest.json"))
    parser.add_argument("--labeled-dir", type=Path, default=Path("data/tested-models/stage5/labeled"))
    parser.add_argument("--output-dir", type=Path, default=Path("data/tested-models/stage5/models"))
    parser.add_argument("--seed", type=int, default=20261001)
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    report: dict[str, Any] = {"seed": args.seed, "pairs": {}}
    failed = False
    label_rules = json.loads((args.labeled_dir / "label-rules.json").read_text())
    split_summary_path = args.labeled_dir.parent / "splits" / "split-summary.json"
    split_summary = json.loads(split_summary_path.read_text()) if split_summary_path.exists() else {"pairs": {}}
    for source in read_manifest(args.manifest):
        pair = pair_id_of(source)
        paths = {split: args.labeled_dir / f"{pair}.{split}.parquet" for split in ("train", "validation", "test")}
        version_support = split_summary["pairs"].get(pair, {}).get("versions", {})
        if not all(path.exists() for path in paths.values()):
            # Only an intentional no-aggregate skip may remove a model bundle.
            # Any other missing input is an incomplete run: keep the previous
            # bundle and report the missing splits as an error.
            if label_rules.get(pair, {}).get("status") == "skipped_no_aggregate_rows":
                _remove_model_artifacts(pair, args.output_dir)
                report["pairs"][pair] = {
                    "status": "skipped_no_aggregate_rows",
                    "warnings": ["no_aggregate_labeled_rows"],
                    "split_counts": {
                        split: {"rows": 0, "positive": 0, "negative": 0}
                        for split in paths
                    },
                    "version_support": version_support,
                }
            else:
                report["pairs"][pair] = {
                    "status": "error_missing_labeled_rows",
                    "warnings": ["missing_labeled_splits"],
                    "missing_splits": [
                        split for split, path in paths.items() if not path.exists()
                    ],
                    "split_counts": {
                        split: {"rows": 0, "positive": 0, "negative": 0}
                        for split in paths
                    },
                    "version_support": version_support,
                }
                failed = True
            continue
        frames = {split: pd.read_parquet(path) for split, path in paths.items()}
        target = "within_tested_region"
        y_train, y_validation, y_test = (frames[split][target].astype(int) for split in ("train", "validation", "test"))
        pair_report: dict[str, Any] = {
            "split_counts": {split: {"rows": len(frame), "positive": int(frame[target].sum()), "negative": int((frame[target] == 0).sum())} for split, frame in frames.items()},
            "version_support": version_support,
        }
        pair_report["warnings"] = []
        if split_summary["pairs"].get(pair, {}).get("status") == "insufficient_groups":
            _remove_model_artifacts(pair, args.output_dir)
            pair_report["status"] = "skipped_insufficient_groups"
            pair_report["warnings"].append("too_few_configuration_groups_for_holdout_splits")
            report["pairs"][pair] = pair_report
            continue
        validation_single_class = y_validation.nunique() < 2
        test_single_class = y_test.nunique() < 2
        if validation_single_class:
            pair_report["warnings"].append("validation_single_class")
        if test_single_class:
            pair_report["warnings"].append("test_single_class")
        if y_train.nunique() < 2:
            _remove_model_artifacts(pair, args.output_dir)
            pair_report["status"] = "skipped_single_class_train"
            report["pairs"][pair] = pair_report
            continue
        train_matrix, validation_info = feature_matrix(frames["train"], frames["validation"])
        validation_matrix = validation_info["features"]
        _, test_info = feature_matrix(frames["train"], frames["test"])
        test_matrix = test_info["features"]
        best_model = None
        best_score = float("-inf")
        best_params = None
        for params in _candidates():
            model = XGBClassifier(**params, objective="binary:logistic", eval_metric="logloss", random_state=args.seed, n_jobs=1, tree_method="hist")
            model.fit(train_matrix, y_train)
            score = _metrics(model, train_matrix, y_train)["balanced_accuracy"] if validation_single_class else _metrics(model, validation_matrix, y_validation)["balanced_accuracy"]
            if score > best_score:
                best_model, best_score, best_params = model, score, params
        assert best_model is not None and best_params is not None
        model_path = args.output_dir / f"{pair}.json"
        best_model.save_model(model_path)
        calibration = _calibrate_threshold(frames["train"], train_matrix, y_train, best_params, args.seed)
        threshold = float(calibration["threshold"])
        # This is the only test evaluation; test data is not used for selection, fitting, or calibration.
        pair_report.update({"status": "trained", "selection_basis": "train_fallback" if validation_single_class else "validation", "selected_params": best_params, "validation_selection_score": best_score, "validation": _metrics(best_model, validation_matrix, y_validation, threshold), "test": _metrics(best_model, test_matrix, y_test, threshold), "test_at_reference_threshold": _metrics(best_model, test_matrix, y_test), "feature_schema": {"feature_names": test_info["feature_names"], "numeric_medians": test_info["numeric_medians"]}, "thresholds": _bands(threshold), "threshold_calibration": calibration, "label_rules": label_rules[pair], "model_format": "xgboost-json"})
        (args.output_dir / f"{pair}.metadata.json").write_text(json.dumps(pair_report, indent=2, sort_keys=True, allow_nan=False) + "\n")
        (args.output_dir / f"{pair}.config.pbtxt").write_text(_fil_config(pair, len(test_info["feature_names"])))
        report["pairs"][pair] = pair_report
    (args.output_dir / "training-report.json").write_text(json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n")
    print(json.dumps(report, indent=2, sort_keys=True))
    return 1 if failed else 0


def _fil_config(pair: str, feature_count: int) -> str:
    return f'''name: "{pair}"
platform: "fil"
max_batch_size: 0
input [{{ name: "input__0" data_type: TYPE_FP32 dims: [ {feature_count} ] }}]
output [{{ name: "output__0" data_type: TYPE_FP32 dims: [ 2 ] }}]
instance_group [{{ kind: KIND_CPU count: 1 }}]
parameters: {{ key: "model_type" value: {{ string_value: "xgboost_json" }} }}
parameters: {{ key: "predict_proba" value: {{ string_value: "true" }} }}
parameters: {{ key: "threshold" value: {{ string_value: "0.5" }} }}
'''


if __name__ == "__main__":
    raise SystemExit(main())
