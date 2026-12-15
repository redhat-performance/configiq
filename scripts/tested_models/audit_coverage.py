#!/usr/bin/env python3
"""Summarize measured coverage, validation status, and preset gaps.

Reads a downloaded dataset manifest and a built registry, then prints a
Markdown report. It never trains, downloads, or writes artifacts unless an
explicit ``--output`` path is given, so it is safe to run against a published
bundle when deciding what to measure next.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import pandas as pd
from build_registry import GATE_MIN_RECORDS
from dataset_common import load_approved_models
from stage5_common import read_manifest

# The first workload option every page offers. Keep in sync with
# DEFAULT_WORKLOAD in lib/workload-presets.ts.
DEFAULT_WORKLOAD = {"key": "default", "label": "Default", "isl": 2048, "osl": 128}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=Path("data/tested-models/dataset-manifest.json"))
    parser.add_argument("--registry", type=Path, default=Path("data/tested-models/stage6/registry/registry.json"))
    parser.add_argument("--config", type=Path, default=Path("public/config.json"))
    parser.add_argument("--output", type=Path, help="Write the report here instead of stdout.")
    return parser.parse_args()


def _numeric(frame: pd.DataFrame, column: str) -> pd.Series:
    if column not in frame.columns:
        return pd.Series(dtype="float64")
    return pd.to_numeric(frame[column], errors="coerce")


def _pair_summary(pair_id: str, frame: pd.DataFrame, registry_pair: dict[str, Any] | None) -> dict[str, Any]:
    concurrency = _numeric(frame, "concurrency").dropna()
    # Keep recorded values exact: rounding a fractional length would make it
    # look like an exact match for an integral preset.
    shapes_frame = pd.DataFrame(
        {"isl": _numeric(frame, "isl"), "osl": _numeric(frame, "osl")}
    ).dropna()
    shapes = sorted({(float(row.isl), float(row.osl)) for row in shapes_frame.itertuples()})
    tensor_parallel = sorted({int(value) for value in _numeric(frame, "tp").dropna()})
    versions = frame.get("backend_version", pd.Series(dtype="object"))
    gate = (registry_pair or {}).get("gate") or {}
    test = ((registry_pair or {}).get("metrics") or {}).get("test") or {}
    return {
        "id": pair_id,
        "status": (registry_pair or {}).get("status", "not_in_registry"),
        "records": len(frame),
        "concurrency_min": float(concurrency.min()) if len(concurrency) else None,
        "concurrency_max": float(concurrency.max()) if len(concurrency) else None,
        "concurrency_levels": int(concurrency.nunique()),
        "shapes": shapes,
        "tensor_parallel": tensor_parallel,
        "version_count": int(versions.dropna().nunique()),
        "auc": test.get("roc_auc"),
        "f1": test.get("f1"),
        "gate_reasons": list(gate.get("reasons") or []),
    }


def _preset_rows(config: dict[str, Any]) -> list[dict[str, Any]]:
    presets = [DEFAULT_WORKLOAD, *(config.get("workloadPresets") or [])]
    return [
        {
            "key": str(preset.get("key")),
            "label": str(preset.get("label") or preset.get("key")),
            "isl": int(preset["isl"]),
            "osl": int(preset["osl"]),
        }
        for preset in presets
        if preset.get("isl") is not None and preset.get("osl") is not None
    ]


def build_report(manifest: Path, registry: Path, config: Path) -> dict[str, Any]:
    manifest_json = json.loads(manifest.read_text())
    frames = read_manifest(manifest)
    # A pair whose every row lacks a recorded shape still exists in the
    # manifest; name it from the manifest so it reports zero coverage instead
    # of disappearing or raising.
    by_pair = {
        str(entry["id"]): frame
        for entry, frame in zip(manifest_json.get("pairs", []), frames)
    }
    registry_json = json.loads(registry.read_text())
    config_json = json.loads(config.read_text())
    registry_pairs = {
        str(pair["id"]): pair
        for pair in registry_json.get("pairs", [])
        if isinstance(pair, dict) and pair.get("id")
    }

    pairs = [
        _pair_summary(pair_id, frame, registry_pairs.get(pair_id))
        for pair_id, frame in sorted(by_pair.items())
    ]
    presets = _preset_rows(config_json)
    preset_coverage = []
    for preset in presets:
        shape = (float(preset["isl"]), float(preset["osl"]))
        matching = [pair for pair in pairs if shape in pair["shapes"]]
        preset_coverage.append({
            **preset,
            "pairs": [pair["id"] for pair in matching],
            "validated": [pair["id"] for pair in matching if pair["status"] == "validated"],
        })

    measured_models = {
        str(pair.get("modelId") or "")
        for pair in registry_pairs.values()
        if pair.get("modelId")
    }
    approved = load_approved_models(config)
    return {
        "pairs": pairs,
        "presets": preset_coverage,
        "approved_without_pair": [model for model in approved if model not in measured_models],
        "under_record_gate": [
            pair["id"] for pair in pairs
            if pair["records"] < GATE_MIN_RECORDS
        ],
        "unmatched_presets": [
            preset["key"] for preset in preset_coverage if not preset["pairs"]
        ],
        "dataset_revision": manifest_json.get("revision"),
        "registry_generated_at": registry_json.get("generatedAt"),
        "validated_count": sum(1 for pair in pairs if pair["status"] == "validated"),
        "pair_count": len(pairs),
    }


def render_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Tested-model coverage audit",
        "",
        f"- Dataset revision: `{report['dataset_revision'] or 'unknown'}`",
        f"- Registry built: {report['registry_generated_at'] or 'unknown'}",
        f"- Pairs: {report['pair_count']} ({report['validated_count']} validated)",
        "",
        "| pair | status | records | concurrency | shapes | TP | versions | test AUC / F1 | gate |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for pair in report["pairs"]:
        concurrency = (
            f"{pair['concurrency_min']:g}–{pair['concurrency_max']:g} ({pair['concurrency_levels']})"
            if pair["concurrency_min"] is not None else "—"
        )
        metrics = (
            f"{pair['auc']:.3f} / {pair['f1']:.3f}"
            if pair["auc"] is not None and pair["f1"] is not None else "—"
        )
        gate = ", ".join(pair["gate_reasons"]) or ("pass" if pair["status"] == "validated" else "—")
        lines.append(
            f"| `{pair['id']}` | {pair['status']} | {pair['records']} | {concurrency} | "
            f"{len(pair['shapes'])} | {', '.join(map(str, pair['tensor_parallel'])) or '—'} | "
            f"{pair['version_count']} | {metrics} | {gate} |"
        )

    lines += [
        "",
        "## Preset coverage",
        "",
        "| preset | isl / osl | exact pairs | validated |",
        "|---|---|---|---|",
    ]
    for preset in report["presets"]:
        lines.append(
            f"| {preset['label']} | {preset['isl']} / {preset['osl']} | "
            f"{len(preset['pairs'])} | {len(preset['validated'])} |"
        )

    lines += ["", "## Gaps", ""]
    if report["under_record_gate"]:
        lines.append(
            f"- Fewer than {GATE_MIN_RECORDS} whole-run records: "
            + ", ".join(f"`{pair}`" for pair in report["under_record_gate"])
        )
    if report["approved_without_pair"]:
        lines.append(
            "- Approved models with no measured pair: "
            + ", ".join(f"`{model}`" for model in report["approved_without_pair"])
        )
    if report["unmatched_presets"]:
        lines.append(
            "- Presets with no exact measured shape: "
            + ", ".join(f"`{preset}`" for preset in report["unmatched_presets"])
        )
    if not any((report["under_record_gate"], report["approved_without_pair"], report["unmatched_presets"])):
        lines.append("- No coverage gaps found.")
    return "\n".join(lines) + "\n"


def main() -> int:
    args = parse_args()
    report = build_report(args.manifest, args.registry, args.config)
    text = render_markdown(report)
    if args.output:
        args.output.write_text(text)
        print(f"wrote {args.output}")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
