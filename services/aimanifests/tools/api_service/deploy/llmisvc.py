# SPDX-FileCopyrightText: Copyright (c) 2026 Red Hat, Inc.
# SPDX-License-Identifier: Apache-2.0
"""Render one serving resource from an evaluated engine section.

This target renders the platform's own serving resource instead of a kustomize
bundle. Aggregated limits become ``spec.template``; disaggregated limits become
``spec.template`` (the decode pool) plus ``spec.prefill``. Every limit that is
rendered is copied from the evaluated section, and a limit the target cannot
reproduce is refused rather than defaulted.

Two choices are deliberate, and both are visible in the artifact rather than
implied:

- The model-server image is left unset. This target pins no engine release, so
  the platform's serving template selects the image. The artifact states that
  the runtime version is unknown at render time instead of claiming one. A
  caller that has verified a runtime may set ``image``, which requires
  ``allow_engine_version_mismatch`` because this service cannot check it.
- The startup probe is derived from the model's weight size at a rate slow
  enough to be a safe upper bound. When the request states no weight size, no
  probe is rendered and the artifact says the startup is unbounded. A budget
  nobody can justify would turn a slow copy into a restart loop.
"""

from __future__ import annotations

import math
import re
from typing import Any

import yaml
from configiq.engine import EngineField, EngineRole, EngineSection

from .catalog import MODEL_SOURCES, DeployTarget
from .engine import DeployUnsupportedRequest, flag_name, roles_for_mode

API_VERSION = "serving.kserve.io/v1alpha2"
KIND = "LLMInferenceService"

#: Probe cadence. Ten seconds matches the platform's own serving template, so
#: the artifact does not ask for a tighter watch than the platform keeps.
PROBE_PERIOD_SECONDS = 10
#: The model server's own health endpoint, as the platform's serving template
#: probes it. A startup probe states a handler as well as a budget: a budget
#: alone is not a probe a container can run.
MODEL_SERVER_HEALTH_PATH = "/health"
MODEL_SERVER_PORT = 8000

#: The rate the startup budget assumes for reading the model. A cluster read is
#: usually faster and object storage can be slower, so the budget errs toward
#: waiting: a probe that fires early restarts a server that was still loading.
STARTUP_BYTES_PER_SECOND = 100 * 1024 * 1024
#: Weights are only part of a startup; engine initialization and graph capture
#: follow the read. Two times the read time keeps the budget monotonic in size
#: without pretending to model the rest.
STARTUP_SAFETY_FACTOR = 2
STARTUP_MIN_SECONDS = 60
STARTUP_MAX_SECONDS = 3600

#: Kubernetes accepts 63 characters for this resource's name.
MAX_NAME_LENGTH = 63
#: Shared memory for the model server. Tensor-parallel and NCCL paths need more
#: than the 64 MiB a container gets by default.
DSHM_SIZE_LIMIT = "4Gi"
DSHM_MOUNT_PATH = "/dev/shm"

#: Serving limits this target renders as model-server flags, in a fixed order so
#: a fixture and a review table read the same way every time.
_SERVING_FLAGS: tuple[tuple[str, str], ...] = (
    ("max_model_len", "--max-model-len"),
    ("max_num_seqs", "--max-num-seqs"),
    ("max_num_batched_tokens", "--max-num-batched-tokens"),
    ("block_size", "--block-size"),
    ("gpu_memory_utilization", "--gpu-memory-utilization"),
    ("enable_prefix_caching", "--enable-prefix-caching"),
    ("enable_chunked_prefill", "--enable-chunked-prefill"),
    ("kv_cache_dtype", "--kv-cache-dtype"),
    ("quantization", "--quantization"),
)
_BOOLEAN_FLAGS = frozenset({"enable_prefix_caching", "enable_chunked_prefill"})

#: The platform's start script evaluates this variable in a shell, so a value
#: may only be a single token with nothing to quote, expand, or split.
_SAFE_ARG_VALUE = re.compile(r"^[A-Za-z0-9_.,:/=+-]+$")
_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

#: Settings this target states outside the flag list. A passthrough that names
#: one would render a second, unreviewed value for the same setting.
_CONTRACT_SETTINGS = frozenset(
    {name for name, _ in _SERVING_FLAGS}
    | {"tensor_parallel_size", "pipeline_parallel_size", "data_parallel_size",
       "model", "served_model_name"}
)


def _model_source(uri: str) -> dict[str, object]:
    scheme = uri.split("://", 1)[0]
    for source in MODEL_SOURCES:
        if source["id"] == scheme:
            return source
    raise DeployUnsupportedRequest(
        f"model source {scheme!r} is not one this target accepts; "
        "use " + ", ".join(sorted(str(item["id"]) for item in MODEL_SOURCES)) + "."
    )


def _stated(field: EngineField) -> Any:
    """The value a flag renders, or None when the engine keeps its own default.

    ``not-modeled`` is not a value, and neither is a ``backend-default`` with no
    value: both mean nothing can be stated, so the flag is left out and the
    engine's documented default applies. Inventing a number here would render a
    configuration the evaluation never measured.
    """
    if field.source == "not-modeled" or field.value is None:
        return None
    return field.value


def _required_positive_int(role_name: str, role: EngineRole, name: str) -> int:
    field = getattr(role, name)
    value = _stated(field)
    if value is None:
        raise DeployUnsupportedRequest(
            f"the evaluated run does not state {role_name}.{name}, which this target "
            "renders. Re-run the prediction with a simulator that evaluates it."
        )
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise DeployUnsupportedRequest(
            f"{role_name}.{name}={value!r} is not a positive integer, so it cannot be "
            "rendered as a topology."
        )
    return value


def _topology(role_name: str, role: EngineRole) -> tuple[int, int]:
    """The tensor and pipeline widths this target can render for one role."""
    tensor = _required_positive_int(role_name, role, "tensor_parallel_size")
    for name in ("pipeline_parallel_size", "data_parallel_size"):
        value = _required_positive_int(role_name, role, name)
        if value != 1:
            raise DeployUnsupportedRequest(
                f"{role_name}.{name}={value} is not rendered by this target: it maps "
                "tensor parallelism onto one pod per replica. A wider layout would "
                "need replicas or ranks this renderer does not place."
            )
    for name in ("context_parallel_size", "decode_context_parallel_size"):
        value = _stated(getattr(role, name))
        if value is not None and value != 1:
            raise DeployUnsupportedRequest(
                f"{role_name}.{name}={value} is not rendered by this target, which "
                "maps only tensor parallelism."
            )
    expert_tensor = _stated(role.moe_tensor_parallel_size)
    expert = _stated(role.moe_expert_parallel_size)
    if expert_tensor is not None and expert_tensor != tensor:
        raise DeployUnsupportedRequest(
            f"{role_name} sets expert tensor parallelism {expert_tensor} against tensor "
            f"parallelism {tensor}. This target has no proven mapping for independent "
            "expert widths, so it will not guess one."
        )
    if expert is not None and expert != 1:
        raise DeployUnsupportedRequest(
            f"{role_name} sets expert parallelism {expert}. This target has no proven "
            "mapping for expert parallelism beyond 1."
        )
    return tensor, 1


def _format_value(value: Any) -> str:
    if isinstance(value, bool):
        raise DeployUnsupportedRequest("a boolean limit cannot be rendered as a value")
    text = str(value)
    if not _SAFE_ARG_VALUE.fullmatch(text):
        raise DeployUnsupportedRequest(
            f"the evaluated value {text!r} has characters the model server's argument "
            "list cannot carry safely."
        )
    return text


def _role_args(role_name: str, role: EngineRole) -> list[str]:
    """The model-server flags one role's evaluated limits render."""
    args: list[str] = []
    for name, flag in _SERVING_FLAGS:
        value = _stated(getattr(role, name))
        if value is None:
            continue
        if name in _BOOLEAN_FLAGS:
            if not isinstance(value, bool):
                raise DeployUnsupportedRequest(
                    f"{role_name}.{name}={value!r} is not a boolean"
                )
            args.append(flag if value else flag.replace("--enable-", "--no-enable-"))
            continue
        args.append(f"{flag} {_format_value(value)}")
    for token in role.extra_args:
        if re.fullmatch(r"-[A-Za-z][\w-]*(=.*)?", token):
            raise DeployUnsupportedRequest(
                f"{role_name}: {token!r} is a short alias; spell it as its --long flag"
            )
        if re.search(r"\s", token):
            raise DeployUnsupportedRequest(
                f"{role_name}: {token!r} contains whitespace and would split into more "
                "arguments than the section states"
            )
        name = flag_name(token)
        if name in _CONTRACT_SETTINGS:
            raise DeployUnsupportedRequest(
                f"{role_name}: {token.split('=', 1)[0]} restates a setting the engine "
                "section already states; set it in the section instead"
            )
        args.append(token)
    return args


def _role_env(role_name: str, role: EngineRole, args: list[str]) -> list[dict[str, str]]:
    env: list[dict[str, str]] = []
    if args:
        env.append({"name": "VLLM_ADDITIONAL_ARGS", "value": " ".join(args)})
    for name, value in role.env.items():
        if not _ENV_NAME.fullmatch(name):
            raise DeployUnsupportedRequest(
                f"{role_name}: {name!r} is not a valid environment variable name"
            )
        if name == "VLLM_ADDITIONAL_ARGS":
            raise DeployUnsupportedRequest(
                f"{role_name}: the section already renders VLLM_ADDITIONAL_ARGS from "
                "its limits; state extra flags in extra_args instead"
            )
        if any(char in value for char in "\r\n"):
            raise DeployUnsupportedRequest(
                f"{role_name}: the value of {name} spans lines, which a container "
                "environment variable cannot carry"
            )
        env.append({"name": name, "value": value})
    return env


def startup_budget(request: Any) -> tuple[int | None, str]:
    """The startup budget in seconds, and the sentence that justifies it."""
    if request.startup_probe_seconds is not None:
        return request.startup_probe_seconds, (
            f"{request.startup_probe_seconds} s, supplied by the caller"
        )
    weight = request.model.weight_bytes if request.model is not None else None
    if weight is None:
        return None, (
            "unavailable: the request states no model weight size, so no startup "
            "budget can be derived from one"
        )
    read_seconds = math.ceil(STARTUP_SAFETY_FACTOR * weight / STARTUP_BYTES_PER_SECOND)
    seconds = min(max(read_seconds, STARTUP_MIN_SECONDS), STARTUP_MAX_SECONDS)
    basis = (
        f"{seconds} s = {STARTUP_SAFETY_FACTOR} x {weight} bytes read at "
        f"{STARTUP_BYTES_PER_SECOND // (1024 * 1024)} MiB/s, floored at "
        f"{STARTUP_MIN_SECONDS} s"
    )
    if seconds != read_seconds:
        basis += f" and capped at {STARTUP_MAX_SECONDS} s"
    return seconds, basis


def _failure_threshold(seconds: int) -> int:
    """Failures the startup probe may count before it restarts the container.

    The kubelet runs the first probe as soon as the container starts and one
    every period after that, so the n-th failure lands at ``(n - 1) * period``.
    The threshold is one more than the number of periods in the budget, so a
    container that becomes ready at the very end of its budget is not restarted
    before it got there.
    """
    return 1 + math.ceil(seconds / PROBE_PERIOD_SECONDS)


def resource_name(engine: EngineSection, prefix: str | None) -> str:
    """A stable resource name for the evaluated model and layout."""
    model = engine.model.rsplit("/", 1)[-1].lower()
    model = re.sub(r"[^a-z0-9]+", "-", model).strip("-")[:32].strip("-")
    base = f"{prefix or 'configiq'}-{model}-{engine.mode}"
    return base[:MAX_NAME_LENGTH].rstrip("-")


def _cpu_quantity(cores: float) -> str:
    """Kubernetes renders whole cores without a fraction: 8, not 8.0."""
    return str(int(cores)) if float(cores).is_integer() else str(cores)


def _container(
    role_name: str,
    role: EngineRole,
    *,
    target: DeployTarget,
    request: Any,
    gpu_count: int,
    startup_seconds: int | None,
    image: str | None,
) -> dict[str, Any]:
    args = _role_args(role_name, role)
    resources = {target.gpu_resource: str(gpu_count)}
    # CPU and host memory are stated, never estimated: the caller either fixes
    # them for every replica or the platform's own defaults apply.
    if request.cpu_cores is not None:
        resources["cpu"] = _cpu_quantity(request.cpu_cores)
    if request.memory_gib is not None:
        resources["memory"] = f"{request.memory_gib}Gi"
    container: dict[str, Any] = {
        "name": "main",
        "resources": {"limits": dict(resources), "requests": dict(resources)},
        "volumeMounts": [{"name": "dshm", "mountPath": DSHM_MOUNT_PATH}],
    }
    if startup_seconds is not None:
        container["startupProbe"] = {
            "httpGet": {
                "path": MODEL_SERVER_HEALTH_PATH,
                "port": MODEL_SERVER_PORT,
                "scheme": "HTTPS",
            },
            "periodSeconds": PROBE_PERIOD_SECONDS,
            "timeoutSeconds": 1,
            "failureThreshold": _failure_threshold(startup_seconds),
        }
    env = _role_env(role_name, role, args)
    if env:
        container["env"] = env
    if image is not None:
        container["image"] = image
    return container


def _dshm_volume() -> dict[str, Any]:
    return {
        "name": "dshm",
        "emptyDir": {"medium": "Memory", "sizeLimit": DSHM_SIZE_LIMIT},
    }


def build_manifest(
    request: Any, target: DeployTarget
) -> tuple[dict[str, Any], list[str], list[str]]:
    """The serving resource, its checks, and its warnings."""
    engine = request.engine
    # The flags below are one engine's argument vocabulary, so rendering them
    # for another backend would produce a server that ignores or rejects them.
    if engine.backend not in target.backends:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} renders {', '.join(target.backends)} deployments, "
            f"not {engine.backend!r}"
        )
    if engine.mode not in target.modes:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} does not render {engine.mode!r} deployments; "
            f"it renders {', '.join(target.modes)}"
        )
    if engine.router is not None:
        # The resource's route section is left empty, so the platform's serving
        # template installs its own router. Echoing an evaluated policy would
        # claim a configuration the manifest does not carry.
        raise DeployUnsupportedRequest(
            f"target {target.id!r} leaves routing to the platform's serving template, "
            f"so it cannot install the evaluated router policy {engine.router.policy!r} "
            f"(sha256 {engine.router.sha256}). Re-run without stating a router policy, "
            "or deploy with a target that installs the configuration the run routed with."
        )
    if request.model is None:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} creates a serving resource from a model location; "
            "the request must state `model.uri`."
        )
    source = _model_source(request.model.uri)
    if request.image is not None and not request.allow_engine_version_mismatch:
        raise DeployUnsupportedRequest(
            f"target {target.id!r} pins no engine release, so it cannot check that "
            f"{request.image!r} runs the release this run evaluated. Set "
            "`allow_engine_version_mismatch=true` to deploy an image you have verified."
        )
    roles = roles_for_mode(engine)
    topology = {name: _topology(name, role) for name, role in roles.items()}
    startup_seconds, startup_basis = startup_budget(request)

    served_name = request.served_model_name or engine.model
    decode_role = roles.get("decode") or roles.get("agg")
    if decode_role is None:  # pragma: no cover - roles_for_mode raises first
        raise DeployUnsupportedRequest("the engine section states no role to render")
    decode_key = "decode" if "decode" in roles else "agg"
    decode_tensor, _ = topology[decode_key]

    manifest: dict[str, Any] = {
        "apiVersion": API_VERSION,
        "kind": KIND,
        "metadata": {
            "name": resource_name(engine, request.name_prefix),
            "namespace": request.namespace,
            "labels": {"app.kubernetes.io/managed-by": "configiq"},
        },
        "spec": {
            "model": {"name": served_name, "uri": request.model.uri},
            "parallelism": {"tensor": decode_tensor},
            "replicas": _required_positive_int(
                decode_key, decode_role, "replicas"
            ),
            # Empty: the platform's serving template owns routing here. A run
            # that names a policy is refused above rather than rendered as this.
            "router": {"gateway": {}, "route": {}},
            "storageInitializer": {"enabled": True},
            "template": {
                "containers": [
                    _container(
                        decode_key,
                        decode_role,
                        target=target,
                        request=request,
                        gpu_count=topology[decode_key][0],
                        startup_seconds=startup_seconds,
                        image=request.image,
                    )
                ],
                "volumes": [_dshm_volume()],
            },
        },
    }
    if request.node_selector:
        manifest["spec"]["template"]["nodeSelector"] = dict(request.node_selector)

    if engine.mode == "disagg":
        prefill = roles["prefill"]
        prefill_tensor, _ = topology["prefill"]
        manifest["spec"]["prefill"] = {
            "replicas": _required_positive_int("prefill", prefill, "replicas"),
            "parallelism": {"tensor": prefill_tensor},
            "template": {
                "containers": [
                    _container(
                        "prefill",
                        prefill,
                        target=target,
                        request=request,
                        gpu_count=prefill_tensor,
                        startup_seconds=startup_seconds,
                        image=request.image,
                    )
                ],
                "volumes": [_dshm_volume()],
            },
        }
        if request.node_selector:
            manifest["spec"]["prefill"]["template"]["nodeSelector"] = dict(
                request.node_selector
            )

    total_gpus = sum(tensor for tensor, _ in topology.values())
    # What the caller stated about the platform, as opposed to what the run
    # evaluated. Reported separately so a reader can tell an estimate from a
    # deployment assumption.
    platform_stated = []
    if request.node_selector:
        platform_stated.append("node selector")
    if request.cpu_cores is not None:
        platform_stated.append(f"{_cpu_quantity(request.cpu_cores)} CPU cores per replica")
    if request.memory_gib is not None:
        platform_stated.append(f"{request.memory_gib} GiB host memory per replica")
    checks = [
        _check(
            "engine-limits",
            "passed",
            "rendered "
            + ", ".join(
                f"{name}: tensor {topology[name][0]}, {len(_role_args(name, role))} flags"
                for name, role in roles.items()
            ),
        ),
        _check(
            "accelerator-resources",
            "passed",
            f"requests {total_gpus} {target.gpu_resource} per replica set, "
            "one per tensor-parallel rank",
        ),
        _check(
            "platform-assumptions",
            "passed" if platform_stated else "skipped",
            (
                "rendered " + ", ".join(platform_stated) + " as stated by the caller"
                if platform_stated
                else "none stated: the platform decides pod placement, CPU and host memory"
            ),
        ),
        _check(
            "model-source",
            "passed",
            f"{request.model.uri.split('://', 1)[0]}:// is a {source['acquisition']} "
            "source"
            + ("; a preflight can confirm the claim exists"
               if source["verifiable"] else "; a preflight cannot confirm it"),
        ),
        _check(
            "startup-probe",
            "passed" if startup_seconds is not None else "skipped",
            (
                f"failureThreshold {_failure_threshold(startup_seconds)} at "
                f"{PROBE_PERIOD_SECONDS} s ({startup_seconds} s budget): {startup_basis}"
            )
            if startup_seconds is not None
            else f"no startup probe rendered: {startup_basis}",
        ),
        _check(
            "image",
            "passed",
            "left unset so the platform serving template applies"
            if request.image is None
            else f"caller-provided {request.image}, accepted as an unverified runtime",
        ),
    ]

    release = f"{engine.backend} {engine.backend_version or 'release this run evaluated'}"
    warnings: list[str] = [
        (
            "The model-server image is the platform default. Its engine release is not "
            f"checked against the {release} at render time; read it from the running "
            "pod if the exact release matters."
        )
        if request.image is None
        else (
            f"The model-server image is the caller's {request.image}, which this target "
            f"could not check against the {release}. The deployment runs an unverified "
            "runtime release, recorded as such in the artifact."
        )
    ]
    if source["acquisition"] == "copy":
        warnings.append(
            f"{request.model.uri.split('://', 1)[0]}:// is copied into the pod at "
            "startup, so the object must be reachable from the cluster when the pod "
            "starts. This artifact cannot check that."
        )
    if startup_seconds is None:
        warnings.append(
            "No startup probe is rendered. The platform's own probe, or none, applies, "
            "so a slow startup is not bounded by this artifact."
        )
    if platform_stated:
        warnings.append(
            "Pod placement, CPU and host memory are deployment assumptions rendered as "
            "you stated them. The evaluator did not estimate them, so a capacity plan "
            "that ignores them is incomplete."
        )
    else:
        warnings.append(
            "No node selector, CPU or host memory was stated, so the platform's serving "
            "template decides pod placement and resources. This artifact cannot say what "
            "those defaults are."
        )
    return manifest, checks, warnings


def _check(check_id: str, status: str, detail: str) -> dict[str, str]:
    return {"id": check_id, "status": status, "detail": detail}


def _provenance(
    request: Any,
    target: DeployTarget,
    manifest: dict[str, Any],
    checks: list[dict[str, str]],
    warnings: list[str],
    startup_basis: str,
) -> str:
    engine = request.engine
    spec = manifest["spec"]
    roles = roles_for_mode(engine)
    lines = [
        "# Deployment provenance",
        "",
        f"- Target: `{target.id}` ({target.name})",
        f"- API: `{API_VERSION}`",
        f"- Resource: `{manifest['metadata']['namespace']}/{manifest['metadata']['name']}`",
        f"- Mode: {engine.mode}",
        f"- Model: `{engine.model}` served as `{spec['model']['name']}`",
        f"- Model source: `{request.model.uri}`",
        f"- Accelerators: {target.gpu_resource}, one per tensor-parallel rank",
        "- Image: "
        + (
            "platform default; version unknown at render time"
            if request.image is None
            else f"caller-provided `{request.image}` (unverified runtime)"
        ),
        f"- Startup budget: {startup_basis}",
        "- Platform assumptions: "
        + (
            ", ".join(
                item
                for item in (
                    (
                        "node selector `"
                        + ", ".join(
                            f"{key}={item}"
                            for key, item in sorted(request.node_selector.items())
                        )
                        + "`"
                        if request.node_selector
                        else ""
                    ),
                    (
                        f"{_cpu_quantity(request.cpu_cores)} CPU cores per replica"
                        if request.cpu_cores is not None
                        else ""
                    ),
                    (
                        f"{request.memory_gib} GiB host memory per replica"
                        if request.memory_gib is not None
                        else ""
                    ),
                )
                if item
            )
            or "none stated; the platform decides placement, CPU and host memory"
        ),
        "",
        "## Evaluated limits",
        "",
        "| Role | Replicas | Tensor | Flags |",
        "| --- | --- | --- | --- |",
    ]
    for name, role in roles.items():
        lines.append(
            f"| {name} | {role.replicas.value} | {role.tensor_parallel_size.value} | "
            f"{len(_role_args(name, role))} |"
        )
    lines += ["", "## Checks", ""]
    lines += [f"- `{check['id']}`: {check['status']} — {check['detail']}" for check in checks]
    if warnings:
        lines += ["", "## Warnings", ""]
        lines += [f"- {warning}" for warning in warnings]
    lines += [
        "",
        "## Pins",
        "",
    ]
    lines += [f"- {name}: {value}" for name, value in target.pins.items()]
    lines.append("")
    return "\n".join(lines)


def render_llmisvc(
    request: Any, target: DeployTarget
) -> tuple[list[dict[str, Any]], list[dict[str, str]], list[str], dict[str, Any]]:
    """The artifact's files and checks, plus the object a client applies."""
    manifest, checks, warnings = build_manifest(request, target)
    _, startup_basis = startup_budget(request)
    files = [
        {
            "path": "manifest.yaml",
            "contents": yaml.safe_dump(manifest, sort_keys=False, default_flow_style=False),
            "mode": 0o644,
        },
        {
            "path": "PROVENANCE.md",
            "contents": _provenance(
                request, target, manifest, checks, warnings, startup_basis
            ),
            "mode": 0o644,
        },
    ]
    return files, checks, warnings, manifest


__all__ = ["build_manifest", "render_llmisvc", "resource_name", "startup_budget"]
