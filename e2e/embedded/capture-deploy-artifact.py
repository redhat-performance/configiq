"""Regenerate deploy-artifact.json: the `POST /deploy` body the suite replays.

The simulator wheel is Linux-only, so the renderer cannot run on macOS or a CI
runner. The embedded suite therefore stubs `/api/deploy` with a captured
response rather than a hand-written object: this script calls the service's own
functions, with the request the dialog sends, and writes exactly the JSON the
endpoint would answer with.

Run it with an interpreter that can import the deploy modules, from the
repository root:

    cd services/aisimulators
    PYTHONPATH=.:../configiq-py <venv>/bin/python \\
        ../../e2e/embedded/capture-deploy-artifact.py \\
        ../../e2e/embedded/deploy-artifact.json

The engine section below, the request fields and the fixture in
`site-fixtures.ts` describe one configuration, so the dialog's request and the
service's answer stay in step. Changing one means regenerating this file.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from tools.api_service.deploy.catalog import TARGETS
from tools.api_service.deploy.llmisvc import render_llmisvc
from tools.api_service.deploy.models import DeployArtifact, DeployRequest

TARGET = TARGETS["llminferenceservice"]


def field(value: Any, source: str = "evaluated") -> dict[str, Any]:
    return {"value": value, "source": source}


def role(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "replicas": field(1),
        "tensor_parallel_size": field(1),
        "pipeline_parallel_size": field(1),
        "data_parallel_size": field(1),
        "context_parallel_size": field(None, "not-modeled"),
        "decode_context_parallel_size": field(None, "not-modeled"),
        "moe_tensor_parallel_size": field(1),
        "moe_expert_parallel_size": field(1),
        "max_model_len": field(40960),
        "max_num_seqs": field(256),
        "max_num_batched_tokens": field(8192),
        "block_size": field(16),
        "gpu_memory_utilization": field(0.9),
        "enable_prefix_caching": field(True),
        "enable_chunked_prefill": field(False),
        "kv_cache_dtype": field("auto"),
        "quantization": field(None, "not-modeled"),
        "extra_args": [],
        "env": {},
    }
    base.update(overrides)
    return base


def engine() -> dict[str, Any]:
    return {
        "model": "Qwen/Qwen3-0.6B",
        "backend": "vllm",
        "backend_version": "0.31.0",
        "mode": "agg",
        "agg": role(),
        "prefill": None,
        "decode": None,
        "router": None,
    }


def main(destination: str) -> int:
    request = DeployRequest(
        target=TARGET.id,
        engine=engine(),
        system="h200_sxm",
        isl=1024,
        osl=128,
        concurrency=1,
        namespace="configiq-nathans",
        name_prefix="qwen3-06b",
        model={"uri": "pvc://models/Qwen3-0.6B", "weight_bytes": 1_610_612_736},
        node_selector={"nvidia.com/gpu.product": "NVIDIA-H200"},
        cpu_cores=8,
        memory_gib=32,
    )
    files, checks, warnings, manifest = render_llmisvc(request, TARGET)
    artifact = DeployArtifact(
        target=TARGET.id,
        artifact_schema_version=TARGET.as_dict()["artifact_schema_version"],
        engine=request.engine,
        pins=dict(TARGET.pins),
        checks=checks,
        warnings=warnings,
        files=files,
        manifest=manifest,
    )
    with open(destination, "w", encoding="utf-8") as handle:
        json.dump(artifact.model_dump(mode="json"), handle, indent=2)
        handle.write("\n")
    print(f"{destination}: {len(warnings)} warning(s), kind {manifest['kind']}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(f"usage: {sys.argv[0]} <output.json>")
    raise SystemExit(main(sys.argv[1]))
