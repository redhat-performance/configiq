# SPDX-License-Identifier: Apache-2.0

"""A catalog entry's benchmark evidence, projected for display.

The projection keeps what qualifies a number (which harness, which platform,
whether the configuration was proven the same, how complete the sweep is) next to
the number, so a figure is never shown without its caveats.
"""

from __future__ import annotations

from typing import Any

# Adapted from the recipes draft by Thameem Abbas.


def benchmark(evidence: dict[str, Any]) -> dict[str, Any]:
    result = evidence.get("result") or {}
    metrics = result.get("metrics") or {}
    attribution = evidence.get("attribution") or {}
    origin = attribution.get("origin") or "unknown"
    comparison = (attribution.get("configuration") or {}).get("state") or "unproven"
    run = evidence.get("run") or {}
    platform = run.get("platform") or {}
    workload = run.get("workload") or {}
    profiles = {test.get("benchmark_key") for test in workload.get("tests") or []}
    if workload.get("profile"):
        profiles.add(workload["profile"])
    profiles.discard(None)
    return {
        "profile": next(iter(profiles)) if len(profiles) == 1 else None,
        "harness": result.get("harness") or "Unknown harness",
        "completeness": result.get("completeness") or "unknown",
        "tested": " ".join(str(platform[key]) for key in ("stack", "version") if platform.get(key)),
        "path": (evidence.get("result_source") or {}).get("path"),
        "sweep": [
            {
                "concurrency": point["concurrency"],
                "throughput": point.get("output_tok_s"),
                "ttft": point.get("ttft_ms_p50"),
                "itl": point.get("itl_ms_p50"),
                "failed": point.get("failed_requests"),
            }
            for point in result.get("sweep") or []
            if point.get("concurrency") is not None
        ],
        "run": result.get("run_id") or "Unknown run",
        "hardware": result.get("accelerator_key") or "Hardware not recorded",
        "attribution": f"{origin}; configuration: {comparison}",
        "throughput": metrics.get("output_tok_s"),
        "ttft": metrics.get("ttft_ms_p50"),
        "itl": metrics.get("itl_ms_p50"),
        "concurrency": result.get("reference_concurrency"),
    }
