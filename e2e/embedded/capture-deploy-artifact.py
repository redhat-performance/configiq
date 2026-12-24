"""Regenerate deploy-artifact.json: the `POST /deploy` body the suite replays.

The service is Python and the suite is JavaScript, so the embedded suite stubs
`/api/deploy` with a captured response rather than a hand-written object: this
script posts the request the dialog sends to the render service's own app and
writes exactly the JSON the endpoint answers with, including its `review`.

Run it with an interpreter that can import the service, from the repository
root:

    cd services/aimanifests
    PYTHONPATH=. uv run python ../../e2e/embedded/capture-deploy-artifact.py \\
        ../../e2e/embedded/deploy-artifact.json

The engine section below, the request fields and the fixture in
`site-fixtures.ts` describe one configuration, so the dialog's request and the
service's answer stay in step. Changing one means regenerating this file.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from fastapi.testclient import TestClient

from tools.api_service.app import State, create_app
from tools.api_service.settings import Settings

TARGET = "llminferenceservice"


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
    request = {
        "target": TARGET,
        "engine": engine(),
        "system": "h200_sxm",
        "isl": 1024,
        "osl": 128,
        "concurrency": 1,
        "namespace": "configiq",
        "name_prefix": "qwen3-06b",
        "model": {"uri": "pvc://models/Qwen3-0.6B", "weight_bytes": 1_610_612_736},
        "node_selector": {"nvidia.com/gpu.product": "NVIDIA-H200"},
        "cpu_cores": 8,
        "memory_gib": 32,
    }
    response = TestClient(create_app(State(settings=Settings()), observe=False)).post("/deploy", json=request)
    response.raise_for_status()
    artifact = response.json()
    with open(destination, "w", encoding="utf-8") as handle:
        json.dump(artifact, handle, indent=2)
        handle.write("\n")
    print(f"{destination}: {len(artifact['warnings'])} warning(s), kind {artifact['manifest']['kind']}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(f"usage: {sys.argv[0]} <output.json>")
    raise SystemExit(main(sys.argv[1]))
