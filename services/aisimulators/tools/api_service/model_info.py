# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""The `include=model_info` section of a recommendation or prediction.

It was defined beside the deployment renderer, but it is this service's own
response model, so it lives here. The facts it reports are classified by
`configiq.model_facts`, the same function the deployment service uses.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class ModelInfo(BaseModel):
    """Architecture facts for one model, resolved from its evaluated config.

    The section is returned beside a recommendation or prediction only when the
    request asked for ``include=model_info``. It is not a sizing input: the
    caller still deploys the engine section it evaluated, with the same tensor
    parallelism.

    ``available`` is the answer to "could these facts be established", not a
    default. When it is false, ``is_moe`` and ``architecture`` stay null and
    ``reason`` explains why, so an unresolvable model is never reported as
    dense.

    The facts are classified once, before evaluation, from a config this request
    can pin: a supplied ``model_config_data`` or a model id whose config ships
    inside the service image. An id whose config would be fetched at evaluation
    time, and a local checkpoint directory whose files can change, report
    unavailable rather than resolving the config a second time and claiming the
    two are the same. On a simulator that prices its own catalog graph, a
    supplied config is not its input, so the facts are unavailable there too.
    """

    model: str = Field(description="The model id the run evaluated.")
    available: bool = Field(
        description=(
            "True when the model config resolved to an architecture. False "
            "means the facts are unknown and must not be treated as dense."
        )
    )
    is_moe: bool | None = Field(
        default=None,
        description=(
            "True when expert layers exist, so expert tensor/expert parallelism "
            "apply. False means those limits are inapplicable and must not be "
            "mapped. Null when the facts are unavailable. Resolved from model "
            "config, never a model-name guess."
        ),
    )
    architecture: str | None = Field(
        default=None, description="Architecture the resolved config states."
    )
    source: Literal["resolved", "supplied-config"] | None = Field(
        default=None,
        description=(
            "Where the config came from: `resolved` for a config that ships "
            "inside the service image (a bundled model id), `supplied-config` "
            "for the caller's `model_config_data`. Null when the facts are "
            "unavailable."
        ),
    )
    reason: str | None = Field(
        default=None,
        description="Why the facts are unavailable, when `available` is false.",
    )
