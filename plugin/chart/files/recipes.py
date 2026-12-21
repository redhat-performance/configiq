"""Read-only ConfigIQ projection over the Alpha 5 adapter. Never creates resources."""

import gzip
import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yaml
from inference_hardware_adapter import Kubernetes, SharedInventory, load_yaml, match_snapshot
from inference_hardware_adapter.core import digest
from inference_hardware_adapter.inventory import InventoryError
from inference_hardware_adapter.playbooks import verified_entry


class Dumper(yaml.SafeDumper):
    def represent_str(self, value):
        return self.represent_scalar("tag:yaml.org,2002:str", value, style="|" if "\n" in value else None)


Dumper.add_representer(str, Dumper.represent_str)


def display(value):
    if value is None:
        return ""
    return yaml.dump(value, Dumper=Dumper, sort_keys=False, allow_unicode=True).rstrip()


def placement(text):
    keys = {
        "nodeSelector": "node_selector",
        "roleSelectors": "role_selectors",
        "requiredAffinity": "required_affinity",
        "roleAffinities": "role_affinities",
    }
    raw = load_yaml(text.encode()) if text.strip() else {}
    if not raw.keys() <= keys.keys() or not all(isinstance(v, dict) for v in raw.values()):
        raise ValueError("Invalid placement")
    return {keys[k]: v for k, v in raw.items()}


def benchmark(evidence):
    result = evidence.get("result") or {}
    metrics = result.get("metrics") or {}
    attribution = evidence.get("attribution") or {}
    origin = attribution.get("origin") or "unknown"
    comparison = (attribution.get("configuration") or {}).get("state") or "unproven"
    return dict(
        run=result.get("run_id") or "Unknown run",
        hardware=result.get("accelerator_key") or "Hardware not recorded",
        attribution=f"{origin}; configuration: {comparison}",
        throughput=metrics.get("output_tok_s"),
        ttft=metrics.get("ttft_ms_p50"),
        itl=metrics.get("itl_ms_p50"),
        concurrency=result.get("reference_concurrency"),
    )


class Recipes:
    def __init__(self, catalog, snapshot, inventory=None, project=None):
        self.catalog = catalog
        self.snapshot = snapshot
        self.inventory = inventory
        if inventory and not project:
            raise ValueError("Live review requires a fixed target project")
        self.project = project
        self.entries = {e["id"]: e for e in catalog["entries"]}
        # Validate both inputs before serving; never trust a browser-supplied catalog.
        report = match_snapshot(catalog, snapshot)
        self.revision = digest([report["catalogDigest"], report["snapshotRevision"], project])

    def options(self):
        return dict(
            revision=self.revision,
            capturedAt=self.snapshot["capturedAt"],
            platform=self.snapshot["rhoai"].get("version"),
            liveReview=self.inventory is not None,
            project=self.project,
            labels=self.snapshot["labelKeys"],
            models=sorted({entry["identity"][0] for entry in self.entries.values()}),
            classes=[
                dict(
                    name=c["nodeType"],
                    product=c["hardware"]["product"],
                    gpus=c["hardware"]["gpusPerNode"],
                    nodes=len(c["members"]),
                )
                for c in self.snapshot["classes"]
            ],
        )

    def describe(self, match, suggested, project):
        entry = self.entries[match["entryId"]]
        model, recipe, platform, version = match["identity"]
        serving = entry.get("serving") or {}
        source = None
        if platform == "rhoai" and not entry.get("blocked"):
            try:
                body, _ = verified_entry(entry)
                source = body.decode()
            except (ValueError, KeyError, TypeError):
                # Keep the screening explanation, never present unverified YAML.
                pass
        checkpoint = next(
            (
                s["value"]
                for s in entry.get("specs") or []
                if s.get("source") == "model.yaml#/huggingface_id"
                and s.get("state") == "resolved"
                and isinstance(s.get("value"), str)
            ),
            serving.get("model") or model,
        )
        return dict(
            entryId=entry["id"],
            model=model,
            recipe=recipe,
            checkpoint=checkpoint,
            platform=f"{platform} {version}",
            maturity=entry.get("maturity") or "unknown",
            scope=entry["scope"],
            decision=match["decision"],
            suggested=suggested,
            deployable=bool(
                suggested
                and self.inventory
                and project == self.project
                and match["platformStatus"] == "exact"
                and [platform, version] == ["rhoai", "3.6"]
            ),
            reasons=match["reasons"],
            configuration=display(
                dict(
                    precision=entry.get("quantization"),
                    engine=(entry.get("engine") or {}).get("version"),
                    parallelism=serving.get("parallelism"),
                    resources=serving.get("resources"),
                    placement=match.get("placement", {}),
                )
            ),
            servingArgs=display(serving.get("args")),
            sourceManifest=source,
            notes=display(entry.get("notes")),
            benchmarks=[benchmark(e) for e in entry.get("evidence") or []],
        )

    def query(self, path, data):
        expected = {"model", "project", "nodeType", "placement", "revision"}
        if path == "/review":
            expected.add("entryId")
        if not isinstance(data, dict) or set(data) != expected or not all(isinstance(v, str) for v in data.values()):
            raise ValueError("Invalid selection")
        if data["revision"] != self.revision:
            raise InventoryError("snapshot_changed")
        project = data["project"] or None
        if self.project and project != self.project:
            raise InventoryError("project_mismatch")
        if project and not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", project):
            raise ValueError("Invalid project")
        constraints = placement(data["placement"])
        report = match_snapshot(self.catalog, self.snapshot, project=project, **constraints)
        (group,) = [c for c in report["classes"] if c["nodeType"] == data["nodeType"]]
        matches = [m for m in group["entries"] if m["identity"][0] == data["model"]]
        ranking = {key: i for i, key in enumerate(group["suggestedEntryIds"])}
        matches.sort(key=lambda m: ranking.get(m["entryId"], len(ranking)))
        if path == "/match":
            return [self.describe(m, m["entryId"] in ranking, project) for m in matches]
        (match,) = [m for m in matches if m["entryId"] == data["entryId"]]
        if not self.describe(match, match["entryId"] in ranking, project)["deployable"]:
            raise InventoryError("not_deployable")
        result = self.inventory.render(
            self.catalog,
            recipe=match["identity"][1],
            node_type=group["nodeType"],
            project=project,
            expected_revision=group["decisionId"],
            expected_placement=match.get("placementRevision"),
            **constraints,
        )
        if "manifest" not in result:
            return {"blocked": [r["message"] for r in result["compatibility"]["reasons"]]}
        manifest = result["manifest"]
        text = display(manifest) + "\n"
        if (
            digest(load_yaml(text.encode())) != result["manifestDigest"]
            or result["inputs"]["catalog"] != report["catalogDigest"]
            or result["inputs"]["binding"] != group["decisionId"]
            or result["inputs"].get("placement") != match.get("placementRevision")
        ):
            raise InventoryError("review_changed")
        return dict(
            manifest=manifest,
            yaml=text,
            changes=display(result["diff"]),
            warnings=[r["message"] for r in result["compatibility"]["reasons"]],
            revision=result["compatibility"]["evaluatedRevision"],
        )


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data):
        body = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/options":
            return self.reply(200, self.server.recipes.options())
        return self.reply(404, {})

    def do_POST(self):
        if self.path not in ("/match", "/review"):
            return self.reply(404, {})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 32768 or self.headers.get_content_type() != "application/json":
                return self.reply(400, {})
            result = self.server.recipes.query(self.path, json.loads(self.rfile.read(length)))
        except InventoryError:
            return self.reply(409, {"message": "Live review unavailable or evidence changed. Reload and review again."})
        except (ValueError, KeyError, TypeError, RecursionError):
            return self.reply(422, {"message": "Check the project, recipe selection and placement YAML."})
        return self.reply(200, result)


if __name__ == "__main__":
    namespace = os.getenv("INVENTORY_NAMESPACE")
    inventory = SharedInventory(Kubernetes(Path(os.environ["KUBECONFIG"])), namespace) if namespace else None
    server = ThreadingHTTPServer((os.getenv("BIND", "127.0.0.1"), 8081), Handler)
    server.recipes = Recipes(
        json.loads(gzip.decompress(Path(os.environ["CATALOG"]).read_bytes())),
        load_yaml(Path(os.environ["CAPABILITIES"]).read_bytes()),
        inventory,
        os.getenv("TARGET_PROJECT"),
    )
    server.serve_forever()
