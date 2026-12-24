# SPDX-License-Identifier: Apache-2.0

"""Small, valid inputs for the tests: a catalog, a hardware snapshot and a fake inventory.

They are built the way the adapter builds its own, so every digest and signature
is real. Nothing here is copied from a live catalog or a live cluster.
"""

from __future__ import annotations

import hashlib
from copy import deepcopy
from pathlib import Path
from typing import Any

from tools.api_service import hardware

MANIFEST = (Path(__file__).parent / "fixtures" / "llminferenceservice.yaml").read_bytes()
SHA = "a" * 40


def pin(seed: str) -> str:
    return "sha256:" + hashlib.sha256(seed.encode()).hexdigest()


def hardware_facts(model: str = "H200", count: int = 8, network: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "accelerators": {
            "vendor": "nvidia",
            "model": model,
            "form_factor": "SXM",
            "count_per_node": count,
            "intra_node_interconnect": "nvlink",
        },
        "network": network or {"required": False},
    }


def entry(
    recipe: str,
    *,
    version: str = "3.6",
    stack: str = "rhoai",
    model: str = "chat",
    scope: str = "single-node",
    body: bytes = MANIFEST,
    maturity: str = "validated",
    gpu: str = "H200",
) -> dict[str, Any]:
    facts = hardware_facts(gpu)
    identity = [model, recipe, stack, version]
    return {
        "id": f'["{model}","{recipe}","{stack}","{version}"]',
        "identity": identity,
        "model_id": model,
        "recipe_id": recipe,
        "platform": {"stack": stack, "version": version},
        "scope": scope,
        "blocked": False,
        "maturity": maturity,
        "quantization": "fp8",
        "hardware": {"data": facts},
        "artifacts": [{"body": body.decode(), "sha256": hardware.digest(body)[7:]}],
        "compatibility_signature": {"hardware_sha256": _canonical_digest(facts)},
        "serving": {"model": "org/chat", "parallelism": {"tensor": 8}, "args": [{"flag": "--dtype", "value": "bf16"}]},
        "engine": {"version": "0.31.0"},
        "specs": [],
        "notes": None,
        "source": {"path": f"models/{model}/recipes/{recipe}/recipe.yaml"},
        "evidence": [],
    }


def _canonical_digest(value: Any) -> str:
    import json

    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode()).hexdigest()


def make_catalog(*entries: dict[str, Any]) -> dict[str, Any]:
    entries = entries or (entry("chat-h200-tp8"),)
    models = sorted({e["identity"][0] for e in entries})
    return {
        "schema_version": 2,
        "build": {"source_sha": SHA, "dirty": False},
        "models": [
            {"id": m, "name": m.title(), "metadata": {"family": m.title(), "huggingface_id": f"org/{m}"},
             "entry_ids": [e["id"] for e in entries if e["identity"][0] == m]}
            for m in models
        ],
        "entries": list(entries),
    }


def make_snapshot(*, version: str = "3.6", product: str = "NVIDIA-H200", gpus: int = 8, nodes: int = 2) -> dict[str, Any]:
    members = [
        {"token": pin(f"member-{i}"), "labels": {"nvidia.com/gpu.product": product},
         "allocatableMilliCPU": 96000, "allocatableBytes": 1_000_000_000_000}
        for i in range(nodes)
    ]
    body = {
        "apiVersion": hardware.SNAPSHOT_API_VERSION,
        "kind": "HardwareCapabilitySnapshot",
        "capturedAt": "2026-12-22T00:00:00Z",
        "publicationRevision": None,
        "rhoai": {"version": version},
        "labelKeys": ["nvidia.com/gpu.product"],
        "outsideLabels": [],
        "classes": [{
            "nodeType": "h200-8", "classId": pin("class"), "revision": pin("revision"), "decisionId": pin("decision"),
            "selector": {"nvidia.com/gpu.product": product},
            "hardware": {"product": product, "architecture": "hopper", "gpusPerNode": gpus,
                         "domainSizes": [gpus], "rdmaPorts": None},
            "infrastructure": None, "formFactor": "SXM", "gpuResource": "nvidia.com/gpu", "network": None,
            "schedulingTaints": False, "members": members,
        }],
    }
    return {**body, "snapshotRevision": hardware.digest(body)}


class FakeInventory:
    """Stands in for the adapter's shared inventory: renders what the class approved."""

    def __init__(self, catalog: dict[str, Any], *, blocked: list[str] | None = None, drift: str | None = None) -> None:
        self.catalog = catalog
        self.blocked = blocked
        self.drift = drift
        self.calls: list[dict[str, Any]] = []
        self.evaluated = pin("evaluated")

    def render(self, catalog: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        self.calls.append(kwargs)
        if self.blocked is not None:
            return {"compatibility": {"reasons": [{"message": m} for m in self.blocked]}}
        body = hardware.load_yaml(MANIFEST)
        body["metadata"]["namespace"] = kwargs["project"]
        inputs = {
            "catalog": hardware.digest(catalog),
            "binding": kwargs["expected_revision"] if self.drift != "binding" else pin("other"),
            "placement": kwargs.get("expected_placement"),
        }
        from tools.api_service.recipes import to_yaml

        text = to_yaml(body) + "\n"
        return {
            "manifest": body,
            "manifestDigest": hardware.digest(hardware.load_yaml(text.encode())),
            "inputs": inputs,
            "diff": {"project": kwargs["project"]},
            "compatibility": {"reasons": [{"message": "Single-node placement."}], "evaluatedRevision": self.evaluated},
        }


def clone(value: Any) -> Any:
    return deepcopy(value)


def deploy_request() -> dict[str, Any]:
    """A render request for the serving-resource target, from an evaluated aggregated section."""

    def stated(value: Any, source: str = "evaluated") -> dict[str, Any]:
        return {"value": value, "source": source}

    agg = {
        "replicas": stated(2), "tensor_parallel_size": stated(2), "pipeline_parallel_size": stated(1),
        "data_parallel_size": stated(1), "context_parallel_size": stated(1),
        "decode_context_parallel_size": stated(1), "moe_tensor_parallel_size": stated(2),
        "moe_expert_parallel_size": stated(1), "max_model_len": stated(5056), "max_num_seqs": stated(128),
        "max_num_batched_tokens": stated(8192), "block_size": stated(64), "gpu_memory_utilization": stated(0.9),
        "enable_prefix_caching": stated(False), "enable_chunked_prefill": stated(None, "not-modeled"),
        "kv_cache_dtype": stated("auto", "backend-default"), "quantization": stated(None, "backend-default"),
    }
    return {
        "target": "llminferenceservice",
        "engine": {"model": "Qwen/Qwen3-32B", "backend": "vllm", "backend_version": "0.31.0", "mode": "agg", "agg": agg},
        "system": "h200_sxm", "isl": 4000, "osl": 1000,
        "model": {"uri": "pvc://models/Qwen3-32B", "weight_bytes": 64 * 1024**3},
    }
