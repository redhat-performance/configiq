# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""The engine-limit contract: what a run evaluated, and how each value is known.

``include=engine`` reports the limits a run actually evaluated, together with
how each value is known. A deployment renders those values verbatim and refuses a
target that would have to render a limit nobody can state. The simulator service
produces the section and the deployment service consumes it, so the definition
lives here, in the shared package, instead of in either of them. Neither service
may define its own copy, and ``contracts/engine-section.schema.json`` is the
committed schema both are tested against.

Needs ``pydantic``, which every service that uses it already declares; the
package's base install stays dependency-free (see the ``engine`` extra).
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

#: How a value in :class:`EngineField` is known.
EngineSource = Literal["evaluated", "requested", "backend-default", "not-modeled"]


class EngineField(BaseModel):
    """One resolved engine limit, and how the service knows it.

    A deployable artifact has to state every limit it renders. ``source`` says
    whether the value came from the run the simulator evaluated, from the
    caller without being evaluated, from the pinned backend's documented
    default, or whether no value can be stated at all:

    - ``evaluated``: the simulator's evaluated configuration holds this value,
      so the reported metrics depend on it.
    - ``requested``: the caller stated it and it is carried into an artifact,
      but the simulator's configuration does not hold it, so the metrics do not
      reflect it.
    - ``backend-default``: nothing stated it; the pinned backend version applies
      its documented default. ``value`` is the default when it is known, or
      null when the artifact should leave the setting unset so the pinned
      engine resolves it at startup.
    - ``not-modeled``: the simulator reports no value and no pinned default
      exists. An artifact that must render this field cannot be produced.
    """

    value: bool | int | float | str | None = None
    source: EngineSource


class EngineRole(BaseModel):
    """Resolved engine limits for one worker role.

    Fields are reported even when they are unset, so a reader can tell "the
    simulator used 1" from "the simulator has no pipeline axis".
    """

    replicas: EngineField
    tensor_parallel_size: EngineField
    pipeline_parallel_size: EngineField
    data_parallel_size: EngineField
    context_parallel_size: EngineField
    decode_context_parallel_size: EngineField
    moe_tensor_parallel_size: EngineField
    moe_expert_parallel_size: EngineField
    max_model_len: EngineField
    max_num_seqs: EngineField
    max_num_batched_tokens: EngineField
    block_size: EngineField
    gpu_memory_utilization: EngineField
    enable_prefix_caching: EngineField
    enable_chunked_prefill: EngineField
    kv_cache_dtype: EngineField
    quantization: EngineField
    extra_args: list[str] = Field(
        default_factory=list,
        description=(
            "Model-server arguments a validated recipe needs beyond the limits above, "
            "appended verbatim to the role's argv. The simulator did not evaluate "
            "them. A flag the limits or the target already render is refused."
        ),
    )
    env: dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Environment variables set verbatim on the role's model-server container, "
            "after the target's own, so they take precedence. The simulator did not "
            "evaluate them."
        ),
    )


class RouterInput(BaseModel):
    """The router configuration the evaluated run routed with.

    A scenario that names no router configuration runs the router's built-in
    default, and a recipe that needs a policy of its own names a reference file.
    ``sha256`` is the digest of that file's text as the simulator read it, so a
    deployment can assert that the file it installs is the one the prediction
    depended on instead of comparing policy names.
    """

    policy: str = Field(
        description=(
            "The reference policy the simulator selected, as its router build names it. "
            "It identifies the file for a reader; the digest is what a deployment verifies."
        )
    )
    path: str = Field(
        description=(
            "The configuration file inside the simulator's pinned router build, relative "
            "to that build's reference-configs root."
        )
    )
    sha256: str = Field(
        description=(
            "The digest of the configuration text the run evaluated. An artifact whose "
            "own router values carry different text deploys a different router."
        )
    )
    version: str | None = Field(
        default=None,
        description="The router module version the simulator build embeds, when it reports one.",
    )


class EngineSection(BaseModel):
    """The exact engine limits the simulator evaluated (``include=engine``).

    This is the deploy contract: a deployment artifact renders these values
    verbatim instead of re-deriving them, and a field marked ``not-modeled``
    blocks a target that has to render it.
    """

    model: str
    backend: str
    backend_version: str | None = None
    mode: Literal["agg", "disagg"] = "agg"
    agg: EngineRole | None = None
    prefill: EngineRole | None = None
    decode: EngineRole | None = None
    router: RouterInput | None = Field(
        default=None,
        description=(
            "The router configuration the run routed with. Null when the simulator does "
            "not report one, which is a capability it either lacks or does not model."
        ),
    )


def schema_json() -> str:
    """The contract as a stable JSON document, for the committed golden copy."""
    import json

    return json.dumps(EngineSection.model_json_schema(), indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    # Rewrite the golden schema: `python -m configiq.engine contracts/engine-section.schema.json`
    import sys
    from pathlib import Path

    Path(sys.argv[1]).write_text(schema_json())
