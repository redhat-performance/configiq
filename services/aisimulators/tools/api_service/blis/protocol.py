"""A benchmark client's protocol, asked of BLIS as a catalog workload preset.

A preset (`guidellm-concurrent`, `vllm-bench-serve`, `inferencex-serving`) states
its client's rules: how users ramp up, when the run ends, what a warm-up excludes
and how request lengths are drawn. The caller fills only the preset's open fields
(concurrency, lengths, ramp-up, duration, warm-up, request count). A fixed field
is never sent, and a field the preset does not take is refused by name.
"""

from __future__ import annotations

from typing import Any

import yaml

from .errors import BlisUnsupportedRequest

#: What each preset takes, from its `protocol.takes` and `protocol.by` in
#: substrate/catalog/workloads of the pinned BLIS release. `by` says what ends
#: the run: "time" (duration), "requests" (a count) or "either".
PRESETS: dict[str, dict[str, Any]] = {
    "guidellm-concurrent": {
        "takes": {"ramp_up_seconds", "duration_seconds", "warmup_seconds", "warmup_requests", "num_requests"},
        "by": "either",
    },
    "vllm-bench-serve": {"takes": {"num_requests"}, "by": "requests"},
    "inferencex-serving": {"takes": {"num_requests"}, "by": "requests"},
}

_OPEN_FIELDS = ("ramp_up_seconds", "duration_seconds", "warmup_seconds", "warmup_requests", "num_requests")


def validate(protocol: dict[str, Any]) -> None:
    """Refuse, naming the field, what the preset does not take or needs and lacks."""
    name = protocol["name"]
    preset = PRESETS.get(name)
    if preset is None:
        raise BlisUnsupportedRequest(f"workload_protocol.name {name!r} is not a BLIS workload preset")
    for field in _OPEN_FIELDS:
        if protocol.get(field) is not None and field not in preset["takes"]:
            raise BlisUnsupportedRequest(
                f"workload_protocol.{field} is not a field the {name} preset takes; it takes "
                f"{', '.join(sorted(preset['takes']))}"
            )
    if protocol.get("warmup_seconds") is not None and protocol.get("warmup_requests") is not None:
        raise BlisUnsupportedRequest(
            "workload_protocol.warmup_seconds and workload_protocol.warmup_requests are exclusive: "
            "a warm-up is a time or a request count"
        )
    timed = protocol.get("duration_seconds") is not None
    counted = protocol.get("num_requests") is not None
    if timed and counted:
        raise BlisUnsupportedRequest(
            "workload_protocol.duration_seconds and workload_protocol.num_requests are exclusive: "
            "the run ends by time or by request count"
        )
    if not timed and not counted:
        wanted = "num_requests" if preset["by"] == "requests" else "duration_seconds (or num_requests)"
        raise BlisUnsupportedRequest(
            f"workload_protocol.{wanted} is required: the {name} preset states no run length, "
            "and the gateway does not choose one"
        )
    warmup = protocol.get("warmup_seconds")
    if timed and warmup is not None and warmup >= protocol["duration_seconds"]:
        raise BlisUnsupportedRequest(
            "workload_protocol.warmup_seconds must be shorter than workload_protocol.duration_seconds: "
            "nothing would be measured"
        )


def build_workload_spec(protocol: dict[str, Any], *, isl: int, osl: int, concurrency: int) -> str:
    """A closed-loop workload specification that names the preset and fills its open fields."""
    validate(protocol)
    document: dict[str, Any] = {"version": "2", "seed": 42, "category": "language", "protocol": protocol["name"]}
    if protocol.get("duration_seconds") is not None:
        document["duration_us"] = round(protocol["duration_seconds"] * 1_000_000)
    if protocol.get("warmup_seconds") is not None:
        document["warmup_us"] = round(protocol["warmup_seconds"] * 1_000_000)
    if protocol.get("warmup_requests") is not None:
        document["warmup_requests"] = int(protocol["warmup_requests"])
    if protocol.get("num_requests") is not None:
        document["num_requests"] = int(protocol["num_requests"])
    client: dict[str, Any] = {
        "id": "users",
        "tenant_id": "t",
        "slo_class": "batch",
        "concurrency": concurrency,
        "arrival": {"process": "constant"},
        "input_distribution": {"type": "constant", "params": {"value": isl}},
        "output_distribution": {"type": "constant", "params": {"value": osl}},
    }
    if protocol.get("ramp_up_seconds") is not None:
        client["ramp_up_us"] = round(protocol["ramp_up_seconds"] * 1_000_000)
    document["clients"] = [client]
    return yaml.safe_dump(document, sort_keys=False)


def report(result: dict[str, Any]) -> dict[str, Any] | None:
    """What the run followed, as the Result states it; None when it followed no preset."""
    frame = result.get("frame") if isinstance(result.get("frame"), dict) else {}
    protocol = frame.get("protocol")
    if not isinstance(protocol, dict):
        return None
    window = result.get("window") if isinstance(result.get("window"), dict) else {}
    requests = result.get("requests") if isinstance(result.get("requests"), dict) else {}
    phases = frame.get("phases") if isinstance(frame.get("phases"), dict) else {}
    return {
        "name": protocol.get("name"),
        "source": protocol.get("source"),
        "ramp_up_seconds": protocol.get("ramp_up_s"),
        "duration_seconds": protocol.get("duration_s"),
        "random_range_ratio": protocol.get("random_range_ratio"),
        "length_draw": protocol.get("length_draw"),
        "in_flight_at_end": protocol.get("in_flight_at_end"),
        "warmup": phases.get("warmup"),
        "window": {key: window.get(key) for key in ("start_us", "end_us", "duration_s", "requests")},
        "requests": {
            key: requests.get(key)
            for key in (
                "generated", "completed", "in_flight_at_horizon", "queued_at_horizon", "not_started", "timed_out",
                "length_capped",
            )
        },
        "unmodelled": list(protocol.get("unmodelled") or []),
    }


def no_completion_reason(report_: dict[str, Any], protocol: dict[str, Any]) -> str | None:
    """Why a time-limited run measured nothing, or None when it measured requests.

    A run that ends by time can end before any request is measured. That is a
    statement about the run window, not about the context window, so the reason
    names the window and what was in flight.
    """
    window = report_["window"]
    if protocol.get("duration_seconds") is None or window.get("requests"):
        return None
    requests = report_["requests"]
    parts = [f"{protocol['duration_seconds']:g} s run"]
    if protocol.get("ramp_up_seconds"):
        parts.append(f"ramp-up {protocol['ramp_up_seconds']:g} s")
    if protocol.get("warmup_seconds"):
        parts.append(f"warm-up {protocol['warmup_seconds']:g} s excluded")
    fates = {
        "cancelled in flight at the end": requests.get("in_flight_at_horizon"),
        "timed out": requests.get("timed_out"),
        "still queued at the end": requests.get("queued_at_horizon"),
        "never started": requests.get("not_started"),
    }
    others = "".join(f", {count} {name}" for name, count in fates.items() if count)
    return (
        f"no request completed inside the measured window ({', '.join(parts)}): "
        f"{requests.get('completed') or 0} of {requests.get('generated') or 0} generated request(s) completed"
        f"{others}. This states what the run did in its window, not a context-window limit."
    )
