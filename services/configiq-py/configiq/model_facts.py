# SPDX-License-Identifier: Apache-2.0
"""Architecture facts for a model, resolved the one way both services agree on.

The simulator reports them (`include=model_info`) and the deployment renderer
feeds them to the generator, and the two must classify a model identically: a
dense model reported as expert-parallel, or the reverse, would put a limit in an
artifact that the evaluated run never had. So the classification lives here, in
the shared package, and neither service carries its own.

The SDK is imported when a fact is asked for, not when this module loads, as
`configiq.systems` does, so the package imports on a machine that has no SDK.
"""

from __future__ import annotations

from typing import Any


class ModelFactsError(ValueError):
    """The architecture facts of a model could not be established."""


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
        from aisim.generator.request import ModelFacts
        from aisim_core.sdk.models import check_is_moe
    except Exception as exc:  # pragma: no cover - the image always ships the SDK
        raise ModelFactsError(
            f"the installed model SDK cannot resolve architecture facts: {exc}"
        ) from exc

    if model_info is None:
        try:
            from aisim_core.sdk.utils import get_model_config_from_model_path
        except Exception as exc:  # pragma: no cover - the image always ships the SDK
            raise ModelFactsError(
                f"the installed model SDK cannot resolve architecture facts: {exc}"
            ) from exc
        try:
            info = get_model_config_from_model_path(model_path)
        except Exception as exc:
            raise ModelFactsError(str(exc)) from exc
    else:
        info = model_info
    if not isinstance(info, dict):
        raise ModelFactsError("the resolved model config is not an object")
    architecture = info.get("architecture")
    if not isinstance(architecture, str) or not architecture:
        raise ModelFactsError(
            "the resolved model config states no architecture, so expert-parallel "
            "applicability cannot be established"
        )
    try:
        is_moe = bool(check_is_moe(model_path, model_info=info))
    except Exception as exc:
        raise ModelFactsError(str(exc)) from exc
    return ModelFacts(is_moe=is_moe, architecture=architecture)
