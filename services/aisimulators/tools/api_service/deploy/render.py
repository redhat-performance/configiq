# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Render one deployment artifact and prove it assembles.

Rendering is not "write the files and hope": every artifact passes a render gate
before the service returns it. For a Kustomize target that gate runs the pinned
overlay (exactly what an installer runs) and asserts on the manifests it
produced; for a single-manifest target the assertions run on the manifest
directly. A target that cannot pass the gate is an explicit error, not a bundle
the caller discovers is broken after applying it.
"""

from __future__ import annotations

import functools
import hashlib
import json
import re
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import yaml

from ..engine_models import EngineRole, EngineSection
from . import bundle
from . import engine as engine_lowering
from .catalog import (
    LLM_D_BASE_BY_MODE,
    LLM_D_ROUTER_VALUES_BY_MODE,
    LLM_D_SIDECAR_IMAGE,
    LLM_D_SIDECAR_IMAGE_NAME,
    LLM_D_VLLM_IMAGE,
    DeployTarget,
    kustomize_command,
    llm_d_vendor_dir,
)
from .models import DeployCheck, DeployFile, DeployRequest

#: Generous enough for a cold kustomize build, short enough that a wedged child
#: process cannot hold a worker thread until the request times out.
_RENDER_TIMEOUT_SECONDS = 120

#: A placeholder left in a rendered manifest means the upstream base expected an
#: overlay to replace it. Shipping one would deploy an image that does not exist.
_PLACEHOLDER = re.compile(r"REPLACE_[A-Z0-9_]+")

#: Flags that pin behaviour the prediction depended on. Each is asserted to
#: carry the evaluated value in the rendered argv.
_LIMIT_FLAGS = (
    ("--max-model-len", "max_model_len"),
    ("--max-num-seqs", "max_num_seqs"),
    ("--max-num-batched-tokens", "max_num_batched_tokens"),
    ("--tensor-parallel-size", "tensor_parallel_size"),
    ("--pipeline-parallel-size", "pipeline_parallel_size"),
    ("--block-size", "block_size"),
    ("--gpu-memory-utilization", "gpu_memory_utilization"),
)

#: Boolean limits the backend renders as a negation: the flag is present when
#: the evaluated value is False, and absent when it is True.
_NEGATED_FLAGS = (("--no-enable-prefix-caching", "enable_prefix_caching"),)


class DeployRenderError(ValueError):
    """The artifact could not be rendered and verified."""


class DeployModelFactsError(ValueError):
    """The deployment service could not establish a model's architecture facts."""


def _as_dicts(text: str) -> list[dict[str, Any]]:
    return [doc for doc in yaml.safe_load_all(text) if isinstance(doc, dict)]


def _containers_from_pod(pod: dict[str, Any]) -> list[dict[str, Any]]:
    """Every container in a pod, including the init containers.

    The routing sidecar runs as an init container with ``restartPolicy: Always``,
    so leaving init containers out would hide the image the bundle pins.
    """
    containers = list(pod.get("initContainers") or []) + list(pod.get("containers") or [])
    return [item for item in containers if isinstance(item, dict)]


def _roles(docs: list[dict[str, Any]]) -> list[tuple[str, int | None, list[dict[str, Any]]]]:
    """Read a rendered manifest as (role, replicas, containers) triples.

    DGD services, a Deployment, and a DisaggregatedSet all describe roles
    differently, so each shape is read explicitly rather than by guessing at
    nested structures.
    """
    roles: list[tuple[str, int | None, list[dict[str, Any]]]] = []
    for doc in docs:
        kind = doc.get("kind")
        if kind == "DynamoGraphDeployment":
            for name, service in ((doc.get("spec") or {}).get("services") or {}).items():
                if not isinstance(service, dict):
                    continue
                container = (service.get("extraPodSpec") or {}).get("mainContainer")
                roles.append(
                    (str(name), service.get("replicas"), [container] if isinstance(container, dict) else [])
                )
        elif kind == "Deployment":
            spec = doc.get("spec") or {}
            pod = ((spec.get("template") or {}).get("spec")) or {}
            roles.append(("agg", spec.get("replicas"), _containers_from_pod(pod)))
        elif kind == "DisaggregatedSet":
            for role in (doc.get("spec") or {}).get("roles") or []:
                if not isinstance(role, dict):
                    continue
                spec = role.get("spec") or {}
                worker = ((spec.get("leaderWorkerTemplate") or {}).get("workerTemplate")) or {}
                roles.append(
                    (str(role.get("name")), spec.get("replicas"), _containers_from_pod(worker.get("spec") or {}))
                )
    return roles


def _flag(args: list[Any], name: str) -> str | None:
    """The value of ``--name`` in an argv list, or None when absent."""
    for index, token in enumerate(args):
        if str(token) != name:
            continue
        return str(args[index + 1]) if index + 1 < len(args) else None
    return None


def _has_flag(args: list[Any], name: str) -> bool:
    """Whether a valueless ``--name`` appears in the argv."""
    return any(str(token) == name for token in args)


#: Tokens only an inference engine's argv carries. A frontend (``--http-port``)
#: and the routing sidecar (``--kv-connector``) carry neither.
_ENGINE_TOKENS = ("--model", "--tensor-parallel-size", "--max-model-len")


def _is_model_server(container: dict[str, Any]) -> bool:
    if str(container.get("name", "")) == "modelserver":
        return True
    args = container.get("args")
    return isinstance(args, list) and any(str(token) in _ENGINE_TOKENS for token in args)


def _model_server(containers: list[dict[str, Any]]) -> dict[str, Any] | None:
    for container in containers:
        if _is_model_server(container):
            return container
    return None


def _match_role(
    roles: list[tuple[str, int | None, list[dict[str, Any]]]],
    role_name: str,
) -> tuple[str, int | None, list[dict[str, Any]]] | None:
    """Find the rendered role that serves ``role_name``.

    DGD prefixes its worker service names (``VllmPrefillWorker``), so a role is
    matched by name first and then by the engine containers it runs. An
    aggregated deployment has exactly one engine role, so it needs no naming
    convention at all.
    """
    for role in roles:
        if role[0].lower() == role_name:
            return role
    for role in roles:
        if role_name in role[0].lower():
            return role
    engine_roles = [role for role in roles if _model_server(role[2]) is not None]
    if role_name == "agg" and len(engine_roles) == 1:
        return engine_roles[0]
    return None


def _assert_engine_limits(
    roles: list[tuple[str, int | None, list[dict[str, Any]]]],
    engine: EngineSection,
) -> tuple[list[str], int]:
    """Every evaluated limit that changes behaviour must appear in the argv."""
    failures: list[str] = []
    assertions = 0
    for role_name, expected in engine_lowering.roles_for_mode(engine).items():
        actual = _match_role(roles, role_name)
        if actual is None:
            failures.append(f"{role_name}: no rendered role")
            continue
        container = _model_server(actual[2])
        if container is None:
            failures.append(f"{role_name}: no model-server container")
            continue
        args = container.get("args") or []
        for flag, field_name in _LIMIT_FLAGS:
            value = getattr(expected, field_name).value
            if value is None:
                continue
            assertions += 1
            rendered = _flag(args, flag)
            if rendered != str(value):
                failures.append(f"{role_name}: {flag} is {rendered!r}, evaluated {value!r}")
        for flag, field_name in _NEGATED_FLAGS:
            value = getattr(expected, field_name).value
            if value is None:
                continue
            assertions += 1
            present = _has_flag(args, flag)
            if present != (value is False):
                failures.append(
                    f"{role_name}: {flag} presence is {present!r}, evaluated {value!r}"
                )
        if expected.replicas.value is not None:
            assertions += 1
            if actual[1] != expected.replicas.value:
                failures.append(
                    f"{role_name}: replicas is {actual[1]!r}, evaluated {expected.replicas.value!r}"
                )
    return failures, assertions


def _extend_args(args: list[Any], role_name: str, role: EngineRole) -> None:
    rendered = {name for token in args if (name := engine_lowering.flag_name(str(token)))}
    restated = [token for token in role.extra_args if engine_lowering.flag_name(token) in rendered]
    if restated:
        raise engine_lowering.DeployUnsupportedRequest(
            f"{role_name}: the target already renders "
            + ", ".join(token.split("=", 1)[0] for token in restated)
            + "; extra_args may only add settings the target leaves unset"
        )
    args.extend(role.extra_args)


def _patched_server(ops: list[dict[str, Any]], role_name: str) -> tuple[dict[str, Any], str] | None:
    """The op that writes ``role_name``'s model-server argv in a JSON patch, and its container path.

    A disaggregated overlay patches each pool by index, guarded by a ``test``
    op on the pool's name.
    """
    pools = [
        str(op["path"]).removesuffix("/name")
        for op in ops
        if op.get("op") == "test" and str(op.get("path", "")).endswith("/name") and op.get("value") == role_name
    ]
    for pool in pools:
        for op in ops:
            path = str(op.get("path", ""))
            if (
                op.get("op") in ("add", "replace")
                and path.startswith(pool + "/")
                and path.endswith("/args")
                and isinstance(op.get("value"), list)
            ):
                return op, path.removesuffix("/args")
    return None


def _apply_passthrough(generated: dict[str, str], engine: EngineSection) -> dict[str, str]:
    """Append each role's ``extra_args`` and ``env`` to its generated model server.

    Every target writes the whole argv in its generated files, so a flag those
    files carry is one the target renders. Environment variables are appended
    after the target's own, so the deployed container takes these values.
    """
    wanted = {
        name: role
        for name, role in engine_lowering.roles_for_mode(engine).items()
        if role.extra_args or role.env
    }
    if not wanted:
        return generated
    parsed = {
        name: list(yaml.safe_load_all(text))
        for name, text in generated.items()
        if name.endswith((".yaml", ".yml")) and name != "kustomization.yaml"
    }
    touched: set[str] = set()
    for role_name, role in wanted.items():
        found = []
        for name, docs in parsed.items():
            if len(docs) == 1 and isinstance(docs[0], list):
                patched = _patched_server(docs[0], role_name)
                if patched is not None:
                    found.append((name, patched))
                continue
            dicts = [doc for doc in docs if isinstance(doc, dict)]
            match = _match_role(_roles(dicts), role_name)
            container = _model_server(match[2]) if match is not None else None
            if container is not None:
                found.append((name, container))
        if len(found) != 1:
            raise DeployRenderError(
                f"{role_name}: expected one generated model server to carry extra_args "
                f"and env, found {len(found)}"
            )
        name, server = found[0]
        env = [{"name": key, "value": value} for key, value in role.env.items()]
        if isinstance(server, tuple):
            op, container_path = server
            _extend_args(op["value"], role_name, role)
            parsed[name][0].extend(
                {"op": "add", "path": f"{container_path}/env/-", "value": item} for item in env
            )
        else:
            _extend_args(server.setdefault("args", []), role_name, role)
            server.setdefault("env", []).extend(env)
        touched.add(name)
    return {
        name: yaml.safe_dump_all(parsed[name], sort_keys=False) if name in touched else text
        for name, text in generated.items()
    }


def _refuse_secret_overrides(
    roles: list[tuple[str, int | None, list[dict[str, Any]]]],
    engine: EngineSection,
) -> None:
    """Refuse an ``env`` entry that would replace a variable the target fills from a reference.

    A JSON-patch overlay does not carry the base container's env, so this reads
    the assembled manifest.
    """
    refused = []
    for role_name, role in engine_lowering.roles_for_mode(engine).items():
        actual = _match_role(roles, role_name) if role.env else None
        container = _model_server(actual[2]) if actual is not None else None
        if container is None:
            continue
        referenced = {
            str(item.get("name"))
            for item in container.get("env") or []
            if isinstance(item, dict) and "valueFrom" in item
        }
        refused += [f"{role_name}: {name}" for name in role.env if name in referenced]
    if refused:
        raise engine_lowering.DeployUnsupportedRequest(
            "env may not replace a variable the target fills from a secret or other reference: "
            + ", ".join(refused)
        )


def _assert_passthrough(
    roles: list[tuple[str, int | None, list[dict[str, Any]]]],
    engine: EngineSection,
) -> tuple[list[str], int]:
    """Every passthrough argument and variable reaches the model server as given."""
    failures: list[str] = []
    assertions = 0
    for role_name, expected in engine_lowering.roles_for_mode(engine).items():
        if not expected.extra_args and not expected.env:
            continue
        actual = _match_role(roles, role_name)
        container = _model_server(actual[2]) if actual is not None else None
        if container is None:
            failures.append(f"{role_name}: no model-server container")
            continue
        args = [str(token) for token in container.get("args") or []]
        assertions += 1
        width = len(expected.extra_args)
        if width and not any(
            args[start : start + width] == expected.extra_args
            for start in range(len(args) - width + 1)
        ):
            failures.append(f"{role_name}: extra_args do not appear in order in the argv")
        env = [item for item in container.get("env") or [] if isinstance(item, dict)]
        for name, value in expected.env.items():
            assertions += 1
            entries = [item for item in env if item.get("name") == name]
            if not entries or entries[-1].get("value") != value or any("valueFrom" in item for item in entries):
                failures.append(f"{role_name}: env {name} is {entries!r}, expected {value!r}")
    return failures, assertions


def _assert_images(
    roles: list[tuple[str, int | None, list[dict[str, Any]]]],
    *,
    expected_model_server: str,
    expect_sidecar: bool,
) -> list[str]:
    images = [
        str(container.get("image"))
        for _, _, containers in roles
        for container in containers
        if container.get("image")
    ]
    failures: list[str] = []
    if not images:
        failures.append("no container images rendered")
    if expected_model_server not in images:
        failures.append(
            f"model-server image {expected_model_server!r} is not among {sorted(set(images))}"
        )
    if expect_sidecar and LLM_D_SIDECAR_IMAGE not in images:
        failures.append(
            f"routing sidecar {LLM_D_SIDECAR_IMAGE!r} is not among {sorted(set(images))}"
        )
    return failures


def _router_digests(values_text: str) -> list[str]:
    """Digests of the router configuration text a Helm values document carries.

    The llm-d router values embed the EndpointPickerConfig as a block scalar
    under ``router.epp.pluginsCustomConfig``. Reading it back and hashing the
    text is what lets an artifact be compared with a run without deciding which
    policy name maps to which file.
    """
    try:
        values = yaml.safe_load(values_text)
    except yaml.YAMLError:
        return []
    if not isinstance(values, dict):
        return []
    router = values.get("router")
    epp = router.get("epp") if isinstance(router, dict) else None
    configs = epp.get("pluginsCustomConfig") if isinstance(epp, dict) else None
    if not isinstance(configs, dict):
        return []
    return [
        hashlib.sha256(text.encode("utf-8")).hexdigest()
        for text in configs.values()
        if isinstance(text, str)
    ]


def _assert_router_config(
    engine: EngineSection, files: dict[str, str], target: DeployTarget
) -> DeployCheck:
    """The artifact installs the router configuration the prediction evaluated.

    A mismatch is a fidelity failure: the prediction priced a run that routed
    with one plugin chain, and the artifact would deploy another. A target that
    carries no router values, or a section that reports no router, is reported
    as unavailable rather than failed, because nothing can be compared.
    """
    router = engine.router
    if router is None:
        return DeployCheck(
            id="router-config",
            status="skipped",
            detail=(
                "this engine section reports no router configuration, so the "
                "artifact installs the target's own and there is nothing to compare"
            ),
        )
    if target.kind != "llm-d":
        return DeployCheck(
            id="router-config",
            status="skipped",
            detail=(
                f"this target installs no router values, so it cannot carry "
                f"{router.policy!r}; the artifact does not reproduce the router the "
                "prediction evaluated"
            ),
        )
    reference = f"llm-d/{LLM_D_ROUTER_VALUES_BY_MODE[engine.mode]}"
    digests = _router_digests(files.get(reference, ""))
    if router.sha256 not in digests:
        carried = ", ".join(digests) if digests else "no configuration text"
        return DeployCheck(
            id="router-config",
            status="failed",
            detail=(
                f"{reference} carries {carried}, but the prediction evaluated "
                f"{router.sha256} ({router.policy})"
            ),
        )
    return DeployCheck(
        id="router-config",
        status="passed",
        detail=(
            f"{reference} embeds {router.policy} at {router.sha256}, the configuration "
            "the prediction evaluated"
        ),
    )


def _assert_no_placeholders(rendered: str) -> list[str]:
    found = sorted(set(_PLACEHOLDER.findall(rendered)))
    return [f"unreplaced placeholder(s) {', '.join(found)}"] if found else []


def _run_kustomize(directory: Path) -> tuple[str | None, str | None]:
    command = kustomize_command()
    if command is None:
        return None, "no kustomize binary is available to run the render gate"
    try:
        completed = subprocess.run(
            command + [str(directory)],
            capture_output=True,
            text=True,
            timeout=_RENDER_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, f"kustomize build timed out after {_RENDER_TIMEOUT_SECONDS}s"
    except OSError as exc:
        return None, f"kustomize build could not start: {exc}"
    if completed.returncode != 0:
        lines = (completed.stderr or completed.stdout or "").strip().splitlines()
        detail = lines[-1] if lines else f"exit status {completed.returncode}"
        return None, f"kustomize build failed: {detail}"
    return completed.stdout, None


def _kustomization_closure(start: Path, root: Path) -> set[str]:
    """Every file Kustomize reads when it builds ``start``.

    The bundle carries only what it references, so the vendored tree stays small
    and a file the overlay needs but nobody copied fails the render gate instead
    of silently shipping.
    """
    seen: set[str] = set()
    visited: set[Path] = set()

    def walk(directory: Path) -> None:
        directory = directory.resolve()
        if directory in visited or not directory.is_dir():
            return
        visited.add(directory)
        manifest = next(
            (
                directory / candidate
                for candidate in ("kustomization.yaml", "kustomization.yml", "Kustomization")
                if (directory / candidate).is_file()
            ),
            None,
        )
        if manifest is None:
            return
        document = yaml.safe_load(manifest.read_text()) or {}
        references: list[str] = []
        for key in (
            "resources",
            "components",
            "bases",
            "crds",
            "configurations",
            "transformers",
            "generators",
        ):
            references.extend(
                item
                for item in document.get(key) or []
                if isinstance(item, str) and not re.match(r"^(https?:|git@|github\.com)", item)
            )
        for key in ("patchesStrategicMerge", "patchesJson6902"):
            for patch in document.get(key) or []:
                if isinstance(patch, str):
                    references.append(patch)
                elif isinstance(patch, dict) and patch.get("path"):
                    references.append(str(patch["path"]))
        for patch in document.get("patches") or []:
            if isinstance(patch, dict) and patch.get("path"):
                references.append(str(patch["path"]))
            elif isinstance(patch, str):
                references.append(patch)
        for generator in ("configMapGenerator", "secretGenerator"):
            for item in document.get(generator) or []:
                for entry in (item.get("files") or []) + (item.get("envs") or []):
                    references.append(str(entry).split("=", 1)[-1])
        for reference in references:
            target = (directory / reference).resolve()
            try:
                relative = target.relative_to(root)
            except ValueError as exc:
                raise DeployRenderError(
                    f"{manifest.relative_to(root)} references {reference!r} outside the pinned tree"
                ) from exc
            if target.is_dir():
                walk(target)
                continue
            if not target.exists():
                raise DeployRenderError(
                    f"{manifest.relative_to(root)} references missing file {reference!r}"
                )
            seen.add(relative.as_posix())
        seen.add(manifest.relative_to(root).as_posix())

    walk(start)
    return seen


@functools.lru_cache(maxsize=4)
def vendored_closure(root: str, mode: str) -> dict[str, str]:
    """The readable files the overlay for ``mode`` needs, keyed by bundle path.

    Only the requested layout's base is carried, so the bundle holds what it
    references and nothing else. The render gate builds the bundle from exactly
    these files, so a missing dependency fails here rather than at install time.
    """
    base = Path(root)
    if not base.is_dir():
        raise DeployRenderError(
            f"the pinned llm-d source tree is missing ({base}); this deployment was "
            "built without it and cannot render an llm-d target"
        )
    files: dict[str, str] = {}
    for relative in sorted(_kustomization_closure(base / LLM_D_BASE_BY_MODE[mode], base)):
        try:
            files[f"llm-d/{relative}"] = (base / relative).read_text()
        except (OSError, UnicodeDecodeError) as exc:
            raise DeployRenderError(f"could not read vendored {relative}: {exc}") from exc
    return files


def _post_process_kustomization(contents: str, namespace: str, mode: str) -> str:
    """Pin the sidecar tag and the namespace the bundle installs into."""
    kustomization = yaml.safe_load(contents) or {}
    kustomization.setdefault("namespace", namespace)
    if mode == "disagg":
        images = list(kustomization.get("images") or [])
        if not any(
            isinstance(item, dict) and item.get("name") == LLM_D_SIDECAR_IMAGE_NAME
            for item in images
        ):
            # The P/D base pulls the sidecar from the ``nightly`` component,
            # which tracks a moving tag. A deployable artifact names the release.
            images.append(
                {
                    "name": LLM_D_SIDECAR_IMAGE_NAME,
                    "newName": LLM_D_SIDECAR_IMAGE_NAME,
                    "newTag": LLM_D_SIDECAR_IMAGE.rpartition(":")[2],
                }
            )
        kustomization["images"] = images
    return yaml.safe_dump(kustomization, sort_keys=False)


def resolve_model_facts(model_path: str, *, model_info: dict | None = None) -> Any:
    """Resolve the architecture facts the deployment renderer already uses.

    This is the single classification path: the same normalized model config
    and MoE check build the generator's facts and answer a caller that only
    needs to know whether expert-parallel limits apply. It never guesses from a
    model name or from a missing expert count.

    ``model_info`` is an already-resolved config from the run being described.
    A caller that captured one must pass it so the facts are classified from
    the config the run evaluated, not from a second lookup that could return a
    different checkpoint.

    The SDK's ``check_is_moe`` verdict is authoritative. This only adds the
    failures the SDK reports as errors (an unresolvable config or architecture)
    and a missing architecture, which would otherwise be passed through as an
    unlabeled fact.
    """
    try:
        from aisimulate.generator.request import ModelFacts
        from aisimulate.sdk.models import check_is_moe
    except Exception as exc:  # pragma: no cover - the image always ships the SDK
        raise DeployModelFactsError(
            f"the installed model SDK cannot resolve architecture facts: {exc}"
        ) from exc

    if model_info is None:
        try:
            from aisimulate.sdk.utils import get_model_config_from_model_path
        except Exception as exc:  # pragma: no cover - the image always ships the SDK
            raise DeployModelFactsError(
                f"the installed model SDK cannot resolve architecture facts: {exc}"
            ) from exc
        try:
            info = get_model_config_from_model_path(model_path)
        except Exception as exc:
            raise DeployModelFactsError(str(exc)) from exc
    else:
        info = model_info
    if not isinstance(info, dict):
        raise DeployModelFactsError("the resolved model config is not an object")
    architecture = info.get("architecture")
    if not isinstance(architecture, str) or not architecture:
        raise DeployModelFactsError(
            "the resolved model config states no architecture, so expert-parallel "
            "applicability cannot be established"
        )
    try:
        is_moe = bool(check_is_moe(model_path, model_info=info))
    except Exception as exc:
        raise DeployModelFactsError(str(exc)) from exc
    return ModelFacts(is_moe=is_moe, architecture=architecture)


def _model_facts(model_path: str) -> Any | None:
    """The generator's model facts, or None when they cannot be established.

    Generation falls back to resolving the model id exactly as the evaluation
    did, so a facts failure must not prevent an artifact. ``include=model_info``
    reports the same failure explicitly instead.
    """
    try:
        return resolve_model_facts(model_path)
    except Exception:  # fall back to resolving the model id
        return None


@contextmanager
def model_context(model: str, model_config_data: dict[str, Any] | None) -> Iterator[str]:
    """A model path the resolver can read, preferring a caller-supplied config.

    A supplied config is written to a temporary directory and used in place of
    a network or cache lookup. The model id itself stays unchanged, so a render
    still starts the model server with the id the evaluation used.
    """
    if not model_config_data:
        yield model
        return
    with tempfile.TemporaryDirectory(prefix="configiq-deploy-model-") as root:
        (Path(root) / "config.json").write_text(json.dumps(model_config_data, sort_keys=True))
        yield root


def _generator_files(request: DeployRequest, target: DeployTarget, model_path: str) -> dict[str, str]:
    """Render the model-server artifacts for one evaluated engine section."""
    from aisimulate.generator.api import generate_from_request
    from aisimulate.generator.request import from_sweeper_candidate

    engine = request.engine
    config = engine_lowering.candidate_config(
        engine,
        system=request.system,
        concurrency=request.concurrency,
    )
    overrides: dict[str, Any] = {}
    if target.kind == "llm-d":
        overrides = {
            "LlmdConfig.vllm_image": request.image or LLM_D_VLLM_IMAGE,
            "LlmdConfig.kustomize_base_path": f"llm-d/{LLM_D_BASE_BY_MODE[engine.mode]}",
            "LlmdConfig.kustomize_layout": (
                "disaggregatedset" if engine.mode == "disagg" else "deployment"
            ),
            "LlmdConfig.kustomize_disaggregatedset_name": "pd-disagg-vllm",
            "LlmdConfig.kustomize_name_prefix": request.name_prefix or "configiq-",
        }
    elif request.image is not None:
        overrides["K8sConfig.k8s_image"] = request.image

    generator_request = from_sweeper_candidate(
        {"config": config},
        workload=(
            {"isl": request.isl, "osl": request.osl} if request.isl is not None else None
        ),
        deployment_target=str(target.pins["deployment_target"]),
        generator_overrides=overrides,
        # Only derive facts when the context supplied a local config; otherwise
        # let the generator resolve the model id as it did for the evaluation.
        model_facts=_model_facts(model_path) if model_path != engine.model else None,
    )
    if request.served_model_name:
        generator_request = replace(
            generator_request,
            model=replace(generator_request.model, served_model_name=request.served_model_name),
        )
    return generate_from_request(generator_request)


def _overlay_references(overlay: dict[str, Any]) -> tuple[set[str], set[str]]:
    """The bundle-root files a rendered Kustomization names, and its resources.

    The overlay, not this module, decides which of the generator's files make up
    the deployable unit: it lists the patches it applies and the configurations
    that teach kustomize how to patch the base. Keeping a fixed list here means
    a later generator that adds a referenced file ships an overlay whose own
    references are missing. Resources are returned separately because a
    resource may be a file this render produced or a directory in the pinned
    tree, and only the file needs to reach the bundle root.
    """
    files = {"kustomization.yaml"}
    for configuration in overlay.get("configurations") or []:
        files.add(str(configuration))
    for patch in overlay.get("patches") or []:
        if isinstance(patch, dict) and patch.get("path"):
            files.add(str(patch["path"]))
    resources = {str(resource) for resource in overlay.get("resources") or []}
    return files, resources


def _deployable_subset(rendered: dict[str, str], target: DeployTarget) -> dict[str, str]:
    if target.kind != "llm-d":
        return {name: contents for name, contents in rendered.items() if name == "k8s_deploy.yaml"}

    overlay_text = rendered.get("kustomization.yaml")
    if overlay_text is None:
        raise DeployRenderError(
            f"the generator produced no deployable overlay for target {target.id!r}; "
            f"it produced {sorted(rendered)}"
        )
    try:
        overlay = yaml.safe_load(overlay_text)
    except yaml.YAMLError as exc:
        raise DeployRenderError(f"the generator's kustomization.yaml is unparsable: {exc}") from exc
    if not isinstance(overlay, dict):
        raise DeployRenderError(
            "the generator's kustomization.yaml is not a Kustomization, so the "
            f"overlay cannot be subset: {sorted(rendered)}"
        )
    files, resources = _overlay_references(overlay)
    missing = sorted(files - set(rendered))
    if missing:
        raise DeployRenderError(
            "the rendered overlay references "
            + ", ".join(repr(name) for name in missing)
            + ", which the generator did not produce"
        )
    keep = files | (resources & set(rendered))
    return {name: contents for name, contents in rendered.items() if name in keep}


def _resolved_image(
    request: DeployRequest,
    target: DeployTarget,
    generated: dict[str, str],
) -> str:
    """The model-server image the artifact actually runs."""
    if request.image:
        return request.image
    if target.kind == "llm-d":
        return LLM_D_VLLM_IMAGE
    for container in _model_servers_from_text(next(iter(generated.values()))):
        image = container.get("image")
        if image:
            return str(image)
    return ""


def _model_servers_from_text(contents: str) -> list[dict[str, Any]]:
    return [
        container
        for _, _, containers in _roles(_as_dicts(contents))
        for container in containers
        if _is_model_server(container) and container.get("image")
    ]


def _write(files: dict[str, str], root: Path) -> None:
    for name, contents in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)


def _check(check_id: str, failures: list[str], success: str, *, assertions: int) -> DeployCheck:
    if failures:
        return DeployCheck(
            id=check_id,
            status="failed",
            detail="; ".join(failures),
        )
    return DeployCheck(
        id=check_id,
        status="passed",
        detail=f"{success} ({assertions} assertion(s))",
    )


def render(
    request: DeployRequest,
    target: DeployTarget,
) -> tuple[list[DeployFile], list[DeployCheck], list[str]]:
    """Render, gate, and assemble one deployment artifact.

    Returns the bundle files, the checks the gate ran, and any warnings worth
    carrying into the artifact's provenance.
    """
    engine = request.engine
    # Refuse a target that cannot reproduce the evaluated configuration before
    # any work is done, so the error names the gap instead of a render symptom.
    engine_lowering.validate(
        engine, target, allow_version_mismatch=request.allow_engine_version_mismatch
    )
    warnings: list[str] = []
    defaulted = sorted(
        f"{role_name}.{name}"
        for role_name, role in engine_lowering.roles_for_mode(engine).items()
        for name in engine_lowering.REQUIRED_ROLE_FIELDS
        if getattr(role, name).source == "backend-default"
    )
    if defaulted:
        warnings.append(
            "The evaluated run left " + ", ".join(defaulted) + " to the pinned "
            "engine's default; the artifact states no evaluated value for them."
        )
    is_kustomize = target.kind == "llm-d"

    with model_context(engine.model, request.model_config_data) as model_path:
        rendered = _generator_files(request, target, model_path)
    generated = _deployable_subset(rendered, target)
    if not generated:
        raise DeployRenderError(
            f"the generator produced no deployable file for target {target.id!r}; "
            f"it produced {sorted(rendered)}"
        )
    generated = _apply_passthrough(generated, engine)
    omitted = sorted(set(rendered) - set(generated))
    if omitted:
        warnings.append(
            "The generator also produced " + ", ".join(omitted) + ", which reproduce the "
            "measurement rather than deploy it; they are not part of this bundle."
        )
    image = _resolved_image(request, target, generated)

    files = dict(generated)
    references: tuple[str, ...] = ()
    if is_kustomize:
        vendor_root = llm_d_vendor_dir()
        files.update(vendored_closure(str(vendor_root), engine.mode))
        files["kustomization.yaml"] = _post_process_kustomization(
            files["kustomization.yaml"], request.namespace, engine.mode
        )
        # install.sh passes the router values to Helm with -f; the bundle must
        # carry exactly those files so the installer never reads a missing path.
        references = bundle.install_file_references(target, engine)
        for reference in references:
            source = vendor_root / reference.removeprefix("llm-d/")
            try:
                files[reference] = source.read_text()
            except (OSError, UnicodeDecodeError) as exc:
                raise DeployRenderError(
                    f"install.sh references {reference!r}, which could not be read "
                    f"from the pinned tree: {exc}"
                ) from exc

    checks: list[DeployCheck] = []
    with tempfile.TemporaryDirectory(prefix="configiq-deploy-") as directory:
        root = Path(directory)
        _write(files, root)
        if is_kustomize:
            output, error = _run_kustomize(root)
            if error is not None:
                raise DeployRenderError(error)
            checks.append(
                DeployCheck(
                    id="kustomize-build",
                    status="passed",
                    detail="kustomize build assembled the overlay against the pinned tree",
                )
            )
        else:
            output = files["k8s_deploy.yaml"]
            checks.append(
                DeployCheck(
                    id="kustomize-build",
                    status="skipped",
                    detail="this target is a single manifest; the checks below read it directly",
                )
            )
    assert output is not None
    try:
        docs = _as_dicts(output)
    except yaml.YAMLError as exc:
        raise DeployRenderError(f"the render gate produced unparsable YAML: {exc}") from exc
    if not docs:
        raise DeployRenderError("the render gate produced no Kubernetes resources")

    roles = _roles(docs)
    _refuse_secret_overrides(roles, engine)
    kinds = sorted({str(doc.get("kind")) for doc in docs})
    required = (
        ["DisaggregatedSet"]
        if is_kustomize and engine.mode == "disagg"
        else ["Deployment"]
        if is_kustomize
        else ["DynamoGraphDeployment"]
    )
    checks.append(
        _check(
            "resources",
            [f"expected {kind}, rendered {kinds}" for kind in required if kind not in kinds],
            f"rendered {', '.join(kinds)}",
            assertions=len(required),
        )
    )

    limit_failures, limit_assertions = _assert_engine_limits(roles, engine)
    checks.append(
        _check(
            "engine-limits",
            limit_failures,
            "the rendered argv and replica counts carry the evaluated limits",
            assertions=limit_assertions,
        )
    )

    if any(role.extra_args or role.env for role in engine_lowering.roles_for_mode(engine).values()):
        passthrough_failures, passthrough_assertions = _assert_passthrough(roles, engine)
        checks.append(
            _check(
                "passthrough",
                passthrough_failures,
                "the model server carries every extra_args token and env entry as given",
                assertions=passthrough_assertions,
            )
        )
        warnings.append(
            "extra_args and env are rendered as given; the simulator did not evaluate them."
        )

    checks.append(
        _check(
            "images",
            _assert_images(
                roles,
                expected_model_server=image,
                expect_sidecar=is_kustomize and engine.mode == "disagg",
            ),
            f"the model server runs {image}",
            assertions=2,
        )
    )

    checks.append(
        _check(
            "placeholders",
            _assert_no_placeholders(output),
            "no unreplaced upstream placeholder survives",
            assertions=1,
        )
    )

    if references:
        checks.append(
            _check(
                "install-references",
                [
                    f"{reference} is not in the bundle"
                    for reference in references
                    if reference not in files
                ],
                "install.sh reads only files the bundle carries",
                assertions=len(references),
            )
        )

    checks.append(_assert_router_config(engine, files, target))

    failed = [check for check in checks if check.status == "failed"]
    if failed:
        raise DeployRenderError(
            "the render gate rejected the artifact: "
            + "; ".join(f"{check.id}: {check.detail}" for check in failed)
        )

    if (
        engine.backend_version is not None
        and engine.backend_version not in target.engine_versions
        and request.allow_engine_version_mismatch
    ):
        if request.image is not None:
            warnings.append(
                f"The evaluated run used {engine.backend} {engine.backend_version}, and the "
                f"requested image {request.image!r} replaces the target's pinned "
                f"{', '.join(target.engine_versions)}. preflight.sh prints this mismatch; "
                "the rendered flags are the evaluated ones."
            )
        else:
            warnings.append(
                f"The evaluated run used {engine.backend} {engine.backend_version}, and the "
                f"target's pinned image runs {', '.join(target.engine_versions)}. "
                "preflight.sh prints this mismatch; the rendered flags are the "
                "evaluated ones."
            )

    documentation = bundle.assemble(
        request, target, image=image, checks=checks, warnings=warnings
    )
    all_files = bundle.as_files(files) + list(documentation.values())
    return sorted(all_files, key=lambda item: item.path), checks, warnings


__all__ = ["DeployRenderError", "render", "vendored_closure"]
