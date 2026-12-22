"""The model facts the deploy renderer classifies come from the installed SDK.

``resolve_model_facts`` reports an SDK import failure as a ``DeployModelFactsError``,
which callers treat as "facts unavailable" and fall back from. A moved SDK module
therefore degrades deploy artifacts quietly unless a test reaches the real modules.
"""

from __future__ import annotations

import pytest

pytest.importorskip("aisim_core", reason="the aisim SDK is not installed")

from tools.api_service.deploy import DeployModelFactsError, resolve_model_facts  # noqa: E402


def test_a_dense_architecture_resolves_through_the_installed_sdk():
    facts = resolve_model_facts("example/dense", model_info={"architecture": "LlamaForCausalLM"})

    assert facts.is_moe is False
    assert facts.architecture == "LlamaForCausalLM"


def test_a_missing_architecture_is_refused_by_the_renderer_not_by_an_import_error():
    with pytest.raises(DeployModelFactsError, match="states no architecture"):
        resolve_model_facts("example/unknown", model_info={})
