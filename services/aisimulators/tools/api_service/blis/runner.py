"""Run BLIS and parse its Result document."""

from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass
from typing import Any

from .errors import BlisUnsupportedRequest
from .runtime import BlisRuntime


class BlisExecutionError(RuntimeError):
    """BLIS failed, timed out, or returned output outside its API contract."""


class BlisTimeoutError(BlisExecutionError):
    """A BLIS run exceeded its configured timeout."""


@dataclass(frozen=True)
class RunRequest:
    scenario: str
    scenario_directory: str
    isl: int
    osl: int
    # Closed-loop load. Mutually exclusive with `rate`; BLIS refuses a command
    # that sets both.
    concurrency: int | None
    num_requests: int
    # Open-loop arrival rate (requests/second). When set, BLIS generates the
    # `num_requests` slice at a constant interval of `1 / rate`.
    rate: float | None = None
    prefix_tokens: int = 0
    prefill_instances: int = 0
    decode_instances: int = 0
    #: A workload specification file in the scenario directory. It replaces the
    #: length, count and concurrency flags: the specification states them.
    workload_spec: str | None = None


def fresh_prompt_tokens(request: RunRequest) -> int:
    """The uncached prompt suffix BLIS should generate.

    ConfigIQ's ``prefix`` is a subset of ``isl``: ``isl=2048, prefix=200`` is a
    2048-token prompt whose first 200 tokens are cached. BLIS instead prepends
    ``--prefix-tokens`` to ``--prompt-tokens`` (``sim/workload/generator.go``),
    so the generator must be asked for the suffix or the run is served a prompt
    longer than the caller requested.
    """
    if request.prefix_tokens <= 0:
        return request.isl
    if request.prefix_tokens > request.isl:
        raise BlisUnsupportedRequest(
            "BLIS cannot cache more prefix tokens than the prompt contains: "
            f"got prefix={request.prefix_tokens} and isl={request.isl}"
        )
    fresh = request.isl - request.prefix_tokens
    if fresh < 1:
        # BLIS requires --prompt-tokens-min >= 1, so a fully cached prompt has
        # no length it can generate. Surface that as an unsupported request
        # rather than silently adding a token the caller did not ask for.
        raise BlisUnsupportedRequest(
            "BLIS cannot represent a fully cached prompt: prefix must be shorter "
            f"than isl (got prefix={request.prefix_tokens} and isl={request.isl})"
        )
    return fresh


def build_run_command(runtime: BlisRuntime, request: RunRequest) -> list[str]:
    """Build argv only from resolved image paths and validated numeric inputs."""
    if request.workload_spec is not None:
        return [
            runtime.binary, "run",
            "--scenarios", request.scenario_directory,
            "--scenario", request.scenario,
            "--workload-spec", os.path.join(request.scenario_directory, request.workload_spec),
        ]
    if (request.rate is None) == (request.concurrency is None):
        raise ValueError("BLIS runs require exactly one of a request rate or a concurrency")
    prompt_tokens = str(fresh_prompt_tokens(request))
    command = [
        runtime.binary,
        "run",
        "--scenarios",
        request.scenario_directory,
        "--scenario",
        request.scenario,
        "--prompt-tokens",
        prompt_tokens,
        # Pin the token distribution to the requested length. BLIS otherwise
        # draws from a 0–7000 window, which rejects prompts longer than 7000 and
        # adds variance the benchmark comparison does not model.
        "--prompt-tokens-min",
        prompt_tokens,
        "--prompt-tokens-max",
        prompt_tokens,
        "--prompt-tokens-stdev",
        "0",
        "--output-tokens",
        str(request.osl),
        "--output-tokens-min",
        str(request.osl),
        "--output-tokens-max",
        str(request.osl),
        "--output-tokens-stdev",
        "0",
        "--num-requests",
        str(request.num_requests),
    ]
    if request.rate is not None:
        # BLIS rejects --concurrency alongside --rate, so open-loop runs send
        # only the arrival rate.
        command.extend(["--rate", f"{request.rate:g}"])
    elif request.concurrency is not None:
        command.extend(["--concurrency", str(request.concurrency)])
    if request.prefix_tokens > 0:
        command.extend(["--prefix-tokens", str(request.prefix_tokens)])
    if request.prefill_instances or request.decode_instances:
        if request.prefill_instances < 1 or request.decode_instances < 1:
            raise ValueError("P/D runs require at least one prefill and one decode instance")
        command.extend([
            "--num-instances", str(request.prefill_instances + request.decode_instances),
            "--prefill-instances", str(request.prefill_instances),
            "--decode-instances", str(request.decode_instances),
        ])
    return command


def parse_result(stdout: str) -> dict[str, Any]:
    """Return the last `kind: Result` document BLIS wrote to stdout.

    BLIS v0.15 replaced the human-readable metrics block with a single
    schematized Result document. Diagnostics go to stderr, but scan the stream
    for a Result rather than assuming stdout contains nothing else, so a tool
    that prints a banner cannot break parsing.
    """
    decoder = json.JSONDecoder()
    results: list[dict[str, Any]] = []
    position = 0
    while True:
        start = stdout.find("{", position)
        if start < 0:
            break
        try:
            value, end = decoder.raw_decode(stdout, start)
        except json.JSONDecodeError:
            position = start + 1
            continue
        position = end
        if isinstance(value, dict) and value.get("kind") == "Result":
            results.append(value)
    if not results:
        raise BlisExecutionError("BLIS output did not contain a Result document")
    return results[-1]


def normalize_result(result: dict[str, Any]) -> dict[str, Any]:
    """Flatten a Result v4 document into the metric keys the service reasons about.

    Result v4 wraps every aggregate as ``{value, samples, scope}`` under
    ``metrics``; the engine's own cluster section keeps the whole-run rates. Read
    the metric entry first and fall back to the whole-run value only when the
    metric is absent, so a run that reported one but not the other still answers.
    """
    metrics = result.get("metrics") if isinstance(result.get("metrics"), dict) else {}
    requests = result.get("requests") if isinstance(result.get("requests"), dict) else {}
    dropped = requests.get("dropped") if isinstance(requests.get("dropped"), dict) else {}
    reports = result.get("reports") if isinstance(result.get("reports"), dict) else {}
    engine = reports.get("engine") if isinstance(reports.get("engine"), dict) else {}
    cluster = engine.get("cluster") if isinstance(engine.get("cluster"), dict) else {}
    whole_run = cluster.get("whole_run") if isinstance(cluster.get("whole_run"), dict) else {}
    window = result.get("window") if isinstance(result.get("window"), dict) else {}

    def number(source: dict[str, Any], key: str) -> float | int | None:
        value = source.get(key)
        return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None

    def metric(name: str) -> float | int | None:
        """The value of one Result v4 metric entry."""
        entry = metrics.get(name)
        if not isinstance(entry, dict):
            return None
        return number(entry, "value")

    duration = number(window, "duration_s")
    if duration is None or duration <= 0:
        duration = number(cluster, "simulated_duration_s")

    return {
        "ttft_mean_ms": metric("ttft_mean_ms"),
        "itl_mean_ms": metric("itl_mean_ms"),
        # The medians beside the means. A benchmark report states the median of
        # the per-request values, so a prediction compared with one has to be a
        # median over requests too: `ttft_p50_ms` over the requests' TTFTs and
        # `tpot_p50_ms` over the requests' own mean inter-token gaps.
        "ttft_p50_ms": metric("ttft_p50_ms"),
        "tpot_p50_ms": metric("tpot_p50_ms"),
        "e2e_p50_ms": metric("e2e_p50_ms"),
        "e2e_mean_ms": metric("e2e_mean_ms"),
        "tokens_per_sec": metric("output_tok_s") if metric("output_tok_s") is not None else number(whole_run, "tokens_per_sec"),
        "responses_per_sec": metric("request_throughput") if metric("request_throughput") is not None else number(whole_run, "responses_per_sec"),
        "completed_requests": number(requests, "completed"),
        # Every request the workload generated, including those that never
        # completed. An unservable drop is easier to explain with both numbers.
        "generated_requests": number(requests, "generated"),
        # The engine refused these because they can never fit in the KV cache.
        # Result v4 counts every fate by reason; the unservable reason is the one
        # this service previously called dropped_unservable.
        "dropped_unservable": number(dropped, "unservable") or 0,
        "vllm_estimated_duration_s": duration,
        # The smallest instance's GPU KV pool in tokens. BLIS reports this in
        # the engine cluster section; capacity sizing reads it instead of
        # re-deriving KV bytes from weights and memory fractions.
        "kv_capacity_tokens_per_replica": number(cluster, "kv_capacity_tokens_per_replica"),
    }


def _run_binary(
    command: list[str],
    *,
    timeout_seconds: float,
    operation: str,
) -> str:
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            cwd=os.environ.get("BLIS_HOME") or None,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise BlisTimeoutError(f"BLIS {operation} timed out after {timeout_seconds:g}s") from exc
    except OSError as exc:
        raise BlisExecutionError(f"could not start BLIS: {exc}") from exc
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout).strip()
        if len(detail) > 1200:
            detail = detail[-1200:]
        raise BlisExecutionError(f"BLIS exited with status {completed.returncode}: {detail or 'no diagnostics'}")
    return completed.stdout


def run_blis_command(
    command: list[str],
    *,
    operation: str,
    timeout_seconds: float = 30.0,
) -> str:
    """Run one BLIS subcommand and return its stdout.

    The same helper a simulation run uses, so a subcommand inherits the pinned
    binary, the working directory, and the error shape.
    """
    return _run_binary(command, timeout_seconds=timeout_seconds, operation=operation)


def run_blis(
    runtime: BlisRuntime,
    request: RunRequest,
    *,
    timeout_seconds: float = 60.0,
) -> dict[str, Any]:
    return parse_result(
        _run_binary(
            build_run_command(runtime, request),
            timeout_seconds=timeout_seconds,
            operation="simulation",
        )
    )
