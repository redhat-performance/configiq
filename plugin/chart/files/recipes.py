"""Read-only ConfigIQ projection over the Alpha 5 adapter. Never creates resources."""

import gzip
import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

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
    platform = (evidence.get("run") or {}).get("platform") or {}
    workload = (evidence.get("run") or {}).get("workload") or {}
    profiles = {test.get("benchmark_key") for test in workload.get("tests") or []}
    if workload.get("profile"):
        profiles.add(workload["profile"])
    profiles.discard(None)
    return dict(
        profile=next(iter(profiles)) if len(profiles) == 1 else None,
        harness=result.get("harness") or "Unknown harness",
        completeness=result.get("completeness") or "unknown",
        tested=" ".join(str(platform[k]) for k in ("stack", "version") if platform.get(k)),
        path=(evidence.get("result_source") or {}).get("path"),
        sweep=[
            dict(
                concurrency=p["concurrency"],
                throughput=p.get("output_tok_s"),
                ttft=p.get("ttft_ms_p50"),
                itl=p.get("itl_ms_p50"),
                failed=p.get("failed_requests"),
            )
            for p in result.get("sweep") or []
            if p.get("concurrency") is not None
        ],
        run=result.get("run_id") or "Unknown run",
        hardware=result.get("accelerator_key") or "Hardware not recorded",
        attribution=f"{origin}; configuration: {comparison}",
        throughput=metrics.get("output_tok_s"),
        ttft=metrics.get("ttft_ms_p50"),
        itl=metrics.get("itl_ms_p50"),
        concurrency=result.get("reference_concurrency"),
    )


class DeploymentError(ValueError):
    pass


def deployment_fields(manifest):
    meta = manifest["metadata"]
    annotations = meta.get("annotations") or {}
    return dict(
        name=meta["name"],
        uri=manifest["spec"]["model"]["uri"],
        displayName=annotations.get("openshift.io/display-name", ""),
        description=annotations.get("openshift.io/description", ""),
    )


def customize(manifest, edits):
    """Only identity and location may change after adapter verification."""
    original = deployment_fields(manifest)
    if (
        not isinstance(edits, dict)
        or edits.keys() != original.keys()
        or not all(isinstance(v, str) for v in edits.values())
    ):
        raise DeploymentError("Invalid deployment fields.")
    if not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", edits["name"]):
        raise DeploymentError(
            "Use up to 63 lowercase letters, digits or hyphens. Start and end with a letter or digit."
        )
    uri = edits["uri"]
    if not re.fullmatch(r"[a-z][a-z0-9+.-]*://[^/\s?#@]+(?:/[^\s?#]*)?", uri) or len(uri) > 2048:
        raise DeploymentError("Enter a model URI without credentials or query parameters, e.g. pvc://weights/model.")
    if len(edits["displayName"]) > 128 or len(edits["description"]) > 1024:
        raise DeploymentError("Use up to 128 characters for the display name and 1024 for the description.")
    meta = manifest["metadata"]
    meta["name"] = edits["name"]
    manifest["spec"]["model"]["uri"] = uri
    for key, annotation in (("displayName", "openshift.io/display-name"), ("description", "openshift.io/description")):
        if edits[key] != original[key]:
            if edits[key]:
                meta.setdefault("annotations", {})[annotation] = edits[key]
            else:
                meta["annotations"].pop(annotation)
    return {key: {"from": original[key], "to": value} for key, value in edits.items() if original[key] != value}


def version_group(identity, installed):
    if identity[2] != "rhoai":
        return None

    def release(value):
        match = re.fullmatch(r"v?(\d{1,5})\.(\d{1,5})(?:\.\d{1,5})?", value or "")
        return tuple(map(int, match.groups())) if match else None

    target, current = release(identity[3]), release(installed)
    if not target or not current:
        return None
    return "exact" if target == current else "older" if target < current else "newer"


class Recipes:
    def __init__(self, catalog, snapshot, inventory=None, project=None, additional_projects=()):
        self.catalog = catalog
        self.snapshot = snapshot
        self.inventory = inventory
        if inventory and not project:
            raise ValueError("Live review requires a fixed target project")
        self.project = project
        self.projects = sorted({project, *additional_projects}) if project else []
        if any(not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", p) for p in self.projects):
            raise ValueError("Invalid target project")
        self.entries = {e["id"]: e for e in catalog["entries"]}
        self.groups = {
            key: version_group(e["identity"], snapshot["rhoai"].get("version")) for key, e in self.entries.items()
        }
        # Validate both inputs before serving; never trust a browser-supplied catalog.
        report = match_snapshot(catalog, snapshot)
        self.revision = digest([report["catalogDigest"], report["snapshotRevision"], project, self.projects])

    def cards(self, entries_by_id):
        for model in self.catalog.get("models") or []:
            entries = [e for e in entries_by_id.values() if e["identity"][0] == model["id"]]
            if not entries:
                continue
            metadata = model.get("metadata") or {}
            profiles = [(e.get("hardware") or {}).get("data") or {} for e in entries]
            accelerators = [p.get("accelerators") or {} for p in profiles]
            yield dict(
                id=model["id"],
                name=model.get("name") or model["id"],
                family=metadata.get("family") or model["id"],
                hub=metadata.get("huggingface_id"),
                recipes=len({e["identity"][1] for e in entries}),
                runs=len(
                    {
                        ev["result"]["run_id"]
                        for e in entries
                        for ev in e.get("evidence") or []
                        if (ev.get("result") or {}).get("run_id")
                    }
                ),
                precision=sorted({e["quantization"] for e in entries if e.get("quantization")}),
                hardware=sorted({a["model"] for a in accelerators if a.get("model")}),
            )

    def visible(self, versions):
        allowed = {"exact"} | ({"older", "newer"} & set(versions))
        return {key: e for key, e in self.entries.items() if self.groups[key] in allowed}

    def options(self, versions=()):
        entries = self.visible(versions)
        return dict(
            cards=list(self.cards(entries)),
            revision=self.revision,
            capturedAt=self.snapshot["capturedAt"],
            platform=self.snapshot["rhoai"].get("version"),
            liveReview=self.inventory is not None,
            project=self.project,
            projects=self.projects,
            labels=self.snapshot["labelKeys"],
            models=sorted({entry["identity"][0] for entry in entries.values()}),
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
        defaults = None
        if platform == "rhoai" and not entry.get("blocked"):
            try:
                body, _ = verified_entry(entry)
                source = body.decode()
                defaults = deployment_fields(load_yaml(body))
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
            newer=self.groups[entry["id"]] == "newer",
            sourceSha=(self.catalog.get("build") or {}).get("source_sha"),
            path=(entry.get("source") or {}).get("path"),
            precision=entry.get("quantization"),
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
                and project in self.projects
                and defaults is not None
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
            defaults=defaults,
            notes=display(entry.get("notes")),
            benchmarks=[benchmark(e) for e in entry.get("evidence") or []],
        )

    def query(self, path, data, versions=()):
        edits = None
        if path == "/review" and isinstance(data, dict) and "edits" in data:
            data = data.copy()
            edits = data.pop("edits")
            if not isinstance(edits, dict):
                raise DeploymentError("Invalid deployment fields.")
        expected = {"model", "project", "nodeType", "placement", "revision"}
        if path == "/review":
            expected.add("entryId")
        if not isinstance(data, dict) or set(data) != expected or not all(isinstance(v, str) for v in data.values()):
            raise ValueError("Invalid selection")
        if data["revision"] != self.revision:
            raise InventoryError("snapshot_changed")
        project = data["project"] or None
        if self.project and project not in self.projects:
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
            visible = self.visible(versions)
            return [self.describe(m, m["entryId"] in ranking, project) for m in matches if m["entryId"] in visible]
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
        changes = result["diff"]
        warnings = [r["message"] for r in result["compatibility"]["reasons"]]
        if edits is not None:
            overrides = customize(manifest, edits)
            if overrides:
                changes = {"adapter": changes, "deployment": overrides}
                if "uri" in overrides:
                    warnings.append(
                        "The model URI differs from the recipe. Make sure it points to the same checkpoint."
                    )
                text = display(manifest) + "\n"
                if digest(load_yaml(text.encode())) != digest(manifest):
                    raise InventoryError("review_changed")
        return dict(
            manifest=manifest,
            yaml=text,
            changes=display(changes),
            warnings=warnings,
            revision=result["compatibility"]["evaluatedRevision"],
        )


class Handler(BaseHTTPRequestHandler):
    def route(self):
        url = urlsplit(self.path)
        return url.path, parse_qs(url.query).get("include", [])

    def reply(self, status, data):
        body = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path, versions = self.route()
        if path == "/options":
            return self.reply(200, self.server.recipes.options(versions))
        return self.reply(404, {})

    def do_POST(self):
        path, versions = self.route()
        if path not in ("/match", "/review"):
            return self.reply(404, {})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 32768 or self.headers.get_content_type() != "application/json":
                return self.reply(400, {})
            result = self.server.recipes.query(path, json.loads(self.rfile.read(length)), versions)
        except DeploymentError as exc:
            return self.reply(422, {"message": str(exc)})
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
        json.loads(os.getenv("ADDITIONAL_PROJECTS", "[]")),
    )
    server.serve_forever()
