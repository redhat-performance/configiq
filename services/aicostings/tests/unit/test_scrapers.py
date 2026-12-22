# SPDX-License-Identifier: Apache-2.0

"""Tests for scraper modules."""

import json
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp
import pytest

from tools.api_service.scrapers.cloud_rates import (
    _aws_gpu_instance_types,
    _aws_scrape_region,
    _azure_items,
    _merge_records,
    active_scrapers,
    load_gpu_id_mapping,
    scrape_all_cloud_rates,
    scrape_aws,
    scrape_azure,
    scrape_vastai,
)
from tools.api_service.scrapers.hardware_costs import load_hardware_costs
from tools.api_service.scrapers.models import (
    _classify_tier,
    _infer_provider,
    _parse_litellm_model,
    _parse_openrouter_model,
    fetch_litellm_models,
    fetch_openrouter_models,
    scrape_all_models,
)
from tools.api_service.scrapers.offer_collectors import snapshot_from_rates

FIXTURES_DIR = Path(__file__).parent.parent / "fixtures"


@pytest.mark.asyncio
async def test_complete_offers_publish_without_waiting_for_another_provider():
    import asyncio

    published = asyncio.Event()
    published_args = []
    release = asyncio.Event()

    def publish(provider, records):
        published_args.append((provider, records))
        published.set()

    async def fast(_session, _mapping):
        return [{
            "system_id": "a100_sxm", "provider_region": "azure.eastus", "on_demand": 4.0,
            "instance_name": "Standard_ND96amsr_A100_v4", "gpus_per_instance": 8,
            "instance_hourly_cost": 32.0, "source_url": "https://prices.azure.com/api/retail/prices",
            "currency": "USD", "unit": "1 Hour",
        }]
    async def slow(_session, _mapping):
        await release.wait()
        return []

    with patch("tools.api_service.scrapers.cloud_rates.active_scrapers", return_value=[("azure", fast), ("aws", slow)]):
        task = asyncio.create_task(scrape_all_cloud_rates(MagicMock(), publish_offers=publish))
        try:
            await asyncio.wait_for(published.wait(), timeout=1)
            assert not task.done()
            provider, records = published_args[0]
            assert provider == "azure"
            offers = snapshot_from_rates(provider, records)["offers"]
            assert len(offers) == 1
            assert offers[0]["instance_name"] == "Standard_ND96amsr_A100_v4"
            assert offers[0]["gpu_count"] == 8
            assert offers[0]["hourly_cost"] == 32.0
        finally:
            release.set()
            await task


# ── Model scraper tests ───────────────────────────────────────────────────────


class TestClassifyTier:
    def test_fast_tier(self):
        assert _classify_tier("anthropic/claude-fable-5", "Claude Fable 5") == "fast"
        assert _classify_tier("openai/gpt-5.6-luna", "GPT-5.6 Luna") == "fast"
        assert _classify_tier("google/gemini-2.0-flash", "Gemini 2.0 Flash") == "fast"

    def test_frontier_tier(self):
        assert _classify_tier("anthropic/claude-opus-5", "Claude Opus 5") == "frontier"
        assert _classify_tier("openai/gpt-5.6-sol", "GPT-5.6 Sol") == "frontier"

    def test_balanced_default(self):
        assert _classify_tier("anthropic/claude-sonnet-5", "Claude Sonnet 5") == "balanced"
        assert _classify_tier("openai/gpt-4o", "GPT-4o") == "balanced"


class TestInferProvider:
    def test_known_providers(self):
        assert _infer_provider("anthropic/claude-3") == "Anthropic"
        assert _infer_provider("openai/gpt-4") == "OpenAI"
        assert _infer_provider("google/gemini-2") == "Google"
        assert _infer_provider("meta-llama/llama-3") == "Meta"

    def test_unknown_provider(self):
        assert _infer_provider("someorg/model") == "Someorg"

    def test_no_slash(self):
        assert _infer_provider("standalone-model") == ""


class TestParseOpenRouterModel:
    def test_preserves_standard_billing_conditions_limits_and_provider_identity(self):
        result = _parse_openrouter_model({
            "id": "owner/model", "name": "Model", "context_length": 200000,
            "top_provider": {"context_length": 160000, "max_completion_tokens": 32000},
            "pricing": {"prompt": "0.000001", "completion": "0.000002", "request": "0.01",
                        "input_cache_read": "0.0000001", "input_cache_write": "0.00000125",
                        "overrides": [{"min_prompt_tokens": 128000, "prompt": "0.000003"},
                                      {"min_prompt_tokens": 128000, "completion": "0.000004"}]},
        })
        assert result["provider"] == "Owner"  # Compatibility for other consumers.
        assert result["model_author"] == "Owner"
        assert result["serving_provider"] is None
        assert result["max_context_tokens"] == 160000
        assert result["max_output_tokens"] == 32000
        assert result["billing"] == {
            "currency": "USD", "request_price": 0.01,
            "input_cache_read_per_million": 0.1, "input_cache_write_per_million": 1.25,
            "overrides": [{"min_prompt_tokens": 128000, "input_per_million": 3},
                          {"min_prompt_tokens": 128000, "output_per_million": 4}], "unsupported": [],
        }

    def test_preserves_cache_only_context_overrides_and_retention(self):
        result = _parse_openrouter_model({"id": "owner/model", "name": "Model", "pricing": {
            "prompt": "0.000001", "completion": "0.000002", "input_cache_write": "0.00000125",
            "input_cache_write_1h": "0.000002",
            "overrides": [{"min_prompt_tokens": 100000, "input_cache_read": "0", "input_cache_write": "0.000003"}],
        }})
        assert result["billing"]["cache_write_variant"] is True
        assert result["billing"]["overrides"] == [{"min_prompt_tokens": 100000,
            "input_cache_read_per_million": 0, "input_cache_write_per_million": 3}]
        assert not result["billing"]["unsupported"]

    @pytest.mark.parametrize("pricing", [
        {"request": -1}, {"request": "NaN"}, {"input_cache_read": True}, {"internal_reasoning": "0.000001"},
        {"overrides": {}}, {"overrides": [None]},
        {"overrides": [{"min_prompt_tokens": -1, "prompt": "0.000002"}]},
        {"overrides": [{"min_prompt_tokens": 100, "prompt": "bad"}]},
        {"overrides": [{"prompt": "0.000002", "utc_start": "12:00", "utc_end": "14:00"}]},
        {"overrides": [{"prompt": "0.000002", "unknown_condition": True}]},
        {"unknown_surcharge": "0.01"},
    ])
    def test_flags_unsupported_tariffs_without_altering_legacy_base_prices(self, pricing):
        result = _parse_openrouter_model({"id": "owner/model", "name": "Model",
            "pricing": {"prompt": "0.000001", "completion": "0.000002", **pricing}})
        assert result["price_per_m_input"] == 1
        assert result["billing"]["unsupported"]

    def test_non_text_output_is_not_eligible_for_standard_text_comparison(self):
        result = _parse_openrouter_model({"id": "owner/model", "name": "Model",
            "architecture": {"output_modalities": ["audio"]},
            "pricing": {"prompt": "0.000001", "completion": "0.000002"}})
        assert "No text output modality" in result["billing"]["unsupported"]

    def test_preserves_checkpoint_identity_without_replacing_offer_id(self):
        result = _parse_openrouter_model({
            "id": "qwen/qwen3-coder", "name": "Qwen3 Coder",
            "hugging_face_id": "Qwen/Qwen3-Coder-480B-A35B-Instruct",
            "pricing": {"prompt": "0.000003", "completion": "0.000015"},
        })
        assert result["id"] == "qwen/qwen3-coder"
        assert result["hugging_face_id"] == "Qwen/Qwen3-Coder-480B-A35B-Instruct"

    def test_valid_model(self):
        m = {
            "id": "anthropic/claude-sonnet-5",
            "name": "Claude Sonnet 5",
            "context_length": 200000,
            "pricing": {"prompt": "0.000003", "completion": "0.000015"},
        }
        result = _parse_openrouter_model(m)
        assert result is not None
        assert result["id"] == "anthropic/claude-sonnet-5"
        assert result["provider"] == "Anthropic"
        assert result["tier"] == "balanced"
        assert result["price_per_m_input"] == 3.0
        assert result["price_per_m_output"] == 15.0
        assert result["context_window"] == 200000

    def test_free_model_excluded(self):
        m = {
            "id": "some/free-model",
            "name": "Free Model",
            "pricing": {"prompt": "0", "completion": "0"},
        }
        assert _parse_openrouter_model(m) is None

    def test_missing_pricing_excluded(self):
        m = {"id": "some/model", "name": "Model", "pricing": {}}
        assert _parse_openrouter_model(m) is None

    def test_no_pricing_key(self):
        m = {"id": "some/model", "name": "Model"}
        assert _parse_openrouter_model(m) is None


class TestFetchOpenRouterModels:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("payload", [None, [], {"data": {}}, {"data": []}, {"data": [None, "bad"]}])
    async def test_rejects_malformed_or_empty_refresh(self, payload):
        response = MagicMock(status=200)
        response.json = AsyncMock(return_value=payload)
        session = MagicMock()
        session.get.return_value.__aenter__ = AsyncMock(return_value=response)
        session.get.return_value.__aexit__ = AsyncMock(return_value=False)
        with pytest.raises((TypeError, RuntimeError)):
            await fetch_openrouter_models(session)

    @pytest.mark.asyncio
    async def test_with_fixture_data(self):
        fixture_path = FIXTURES_DIR / "openrouter_sample.json"
        fixture_data = json.loads(fixture_path.read_text())

        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.json = AsyncMock(return_value=fixture_data)

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        models = await fetch_openrouter_models(mock_session)
        assert len(models) > 0
        for m in models:
            assert "id" in m
            assert "price_per_m_input" in m
            assert "price_per_m_output" in m
            assert m["price_per_m_input"] > 0

    @pytest.mark.asyncio
    async def test_raises_on_api_error(self):
        # A non-200 must propagate so scrape_all_models records the source as
        # errored rather than as a successful empty scrape.
        mock_response = MagicMock()
        mock_response.status = 500

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        with pytest.raises(RuntimeError):
            await fetch_openrouter_models(mock_session)


class TestFetchLiteLLMModels:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("error", [TimeoutError(), ValueError("invalid JSON")])
    async def test_propagates_timeout_and_invalid_json(self, error):
        response = MagicMock(status=200)
        response.json = AsyncMock(side_effect=error)
        session = MagicMock()
        session.get.return_value.__aenter__ = AsyncMock(return_value=response)
        session.get.return_value.__aexit__ = AsyncMock(return_value=False)
        with pytest.raises(type(error)):
            await fetch_litellm_models(session)

    @pytest.mark.asyncio
    async def test_reads_official_cost_map_without_pagination(self):
        data = json.loads((FIXTURES_DIR / "litellm_sample.json").read_text())
        response = MagicMock(status=200)
        response.json = AsyncMock(return_value=data)
        session = MagicMock()
        session.get.return_value.__aenter__ = AsyncMock(return_value=response)
        session.get.return_value.__aexit__ = AsyncMock(return_value=False)

        models = await fetch_litellm_models(session)

        assert [m["id"] for m in models] == ["llamagate/qwen3-8b", "azure/eu/model-chat"]
        assert models[0]["provider"] == "Llamagate"
        assert models[0]["price_per_m_input"] == 0.04
        assert models[0]["price_per_m_output"] == 0.14
        assert models[1]["price_per_m_input"] == 3
        assert models[1]["price_per_m_output"] == 15
        assert models[1]["context_window"] == 128000
        assert all(m["source"] == "litellm" for m in models)
        session.get.assert_called_once()
        assert "params" not in session.get.call_args.kwargs

    @pytest.mark.asyncio
    @pytest.mark.parametrize("payload", [[], None, {}, {"example/image": {"mode": "image_generation"}}])
    async def test_rejects_invalid_or_empty_usable_catalogue(self, payload):
        response = MagicMock(status=200)
        response.json = AsyncMock(return_value=payload)
        session = MagicMock()
        session.get.return_value.__aenter__ = AsyncMock(return_value=response)
        session.get.return_value.__aexit__ = AsyncMock(return_value=False)
        with pytest.raises((TypeError, RuntimeError)):
            await fetch_litellm_models(session)

    @pytest.mark.asyncio
    async def test_raises_on_api_error(self):
        # A non-200 must propagate so scrape_all_models records the source as
        # errored rather than persisting a partial page set as a fresh scrape.
        mock_response = MagicMock()
        mock_response.status = 500

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        with pytest.raises(RuntimeError):
            await fetch_litellm_models(mock_session)


class TestTokenPriceValidation:
    def test_preserves_small_rates_instead_of_rounding_them_to_free(self):
        result = _parse_openrouter_model({"id": "owner/model", "name": "Model",
            "pricing": {"prompt": "0.00000000001", "completion": "0.00000000002"}})
        assert result["price_per_m_input"] == 0.00001
        assert result["price_per_m_output"] == 0.00002

    def test_litellm_normalizes_standard_tiers_once_and_keeps_input_output_limits_distinct(self):
        result = _parse_litellm_model("provider/model", {
            "mode": "chat", "litellm_provider": "provider", "max_input_tokens": 200000,
            "max_output_tokens": 64000, "max_tokens": 64000,
            "input_cost_per_token": 0.000001, "output_cost_per_token": 0.000002,
            "input_cost_per_request": 0.01, "cache_read_input_token_cost": 0.0000001,
            "input_cost_per_token_above_128k_tokens": 0.000003,
            "output_cost_per_token_above_128k_tokens": 0.000004,
            "input_cost_per_token_batches": 0.0000005,
            "input_cost_per_token_above_128k_tokens_batches": 0.0000015,
        })
        assert result["max_input_tokens"] == 200000
        assert result["max_output_tokens"] == 64000
        assert "max_context_tokens" not in result  # max_tokens is not an unambiguous context limit.
        assert result["billing"]["request_price"] == 0.01
        assert result["billing"]["overrides"] == [{"min_prompt_tokens": 128000, "input_per_million": 3,
                                                    "output_per_million": 4}]
        assert not result["billing"]["unsupported"]

    def test_litellm_keeps_synchronous_cache_tiers_and_marks_alternate_retention(self):
        result = _parse_litellm_model("provider/model", {
            "mode": "chat", "litellm_provider": "provider",
            "input_cost_per_token": 0.000001, "output_cost_per_token": 0.000002,
            "cache_creation_input_token_cost": 0.00000125,
            "cache_creation_input_token_cost_above_1hr": 0.000002,
            "cache_creation_input_token_cost_above_1hr_above_200k_tokens": 0.000004,
            "cache_creation_input_token_cost_above_200k_tokens": 0.0000025,
            "cache_read_input_token_cost_above_200k_tokens": 0,
            "cache_read_input_token_cost_above_200k_tokens_batches": 0.0000003,
        })
        assert result["billing"]["cache_write_variant"] is True
        assert result["billing"]["overrides"] == [{"min_prompt_tokens": 200000, "cache_write_variant": True,
            "input_cache_read_per_million": 0, "input_cache_write_per_million": 2.5}]
        assert not result["billing"]["unsupported"]

    @pytest.mark.parametrize("extra", [
        {"input_cost_per_token_above_128k_tokens": "NaN"},
        {"input_cost_per_token_above_unknown": 0.000002},
        {"input_cost_per_request": -1}, {"output_cost_per_reasoning_token": 0.000001},
    ])
    def test_litellm_marks_invalid_or_unmodeled_extra_charges(self, extra):
        result = _parse_litellm_model("provider/model", {"mode": "chat", "litellm_provider": "provider",
            "input_cost_per_token": 0.000001, "output_cost_per_token": 0.000002, **extra})
        assert result["billing"]["unsupported"]

    @pytest.mark.parametrize("invalid", [None, True, False, -1, "NaN", "Infinity", float("inf"), "bad", {}, 1e308])
    def test_both_collectors_reject_invalid_rates(self, invalid):
        assert _parse_openrouter_model({
            "id": "owner/model", "name": "Model",
            "pricing": {"prompt": invalid, "completion": "0.000001"},
        }) is None
        assert _parse_litellm_model("provider/model", {
            "mode": "chat", "litellm_provider": "provider",
            "input_cost_per_token": "0.000001", "output_cost_per_token": invalid,
        }) is None

    @pytest.mark.parametrize("changes", [
        {"litellm_provider": ""}, {"litellm_provider": None}, {"litellm_provider": 3},
        {"mode": "embedding"}, {"mode": "completion"}, {"mode": None},
        {"input_cost_per_token": 0, "output_cost_per_token": 0},
    ])
    def test_litellm_requires_priced_chat_offer_and_provider(self, changes):
        assert _parse_litellm_model("provider/model", {
            "mode": "chat", "litellm_provider": "provider",
            "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6, **changes,
        }) is None

    def test_zero_input_rate_is_valid_when_output_is_priced(self):
        result = _parse_litellm_model("provider/model", {
            "mode": "chat", "litellm_provider": "provider",
            "input_cost_per_token": 0, "output_cost_per_token": 2e-6,
        })
        assert result["price_per_m_input"] == 0
        assert result["price_per_m_output"] == 2


class TestScrapeAllModels:
    @pytest.mark.asyncio
    async def test_merges_overrides(self):
        openrouter_models = [
            {"id": "a/model-1", "name": "M1", "provider": "A", "tier": "fast",
             "price_per_m_input": 1.0, "price_per_m_output": 2.0, "context_window": 8000,
             "source": "openrouter"},
        ]
        overrides = [
            {"id": "a/model-1", "name": "M1 Override", "provider": "A", "tier": "fast",
             "price_per_m_input": 0.5, "price_per_m_output": 1.0, "context_window": 16000},
            {"id": "custom/model", "name": "Custom", "provider": "Custom", "tier": "balanced",
             "price_per_m_input": 5.0, "price_per_m_output": 10.0, "context_window": 4000},
        ]

        with (
            patch("tools.api_service.scrapers.models.fetch_openrouter_models", return_value=openrouter_models),
            patch("tools.api_service.scrapers.models.fetch_litellm_models", return_value=[]),
            patch("tools.api_service.scrapers.models.load_curated_overrides", return_value=overrides),
        ):
            mock_session = AsyncMock()
            catalogs, _errors = await scrape_all_models(mock_session)

        result = catalogs["merged"]
        ids = [m["id"] for m in result]
        assert "a/model-1" in ids
        assert "custom/model" in ids
        overridden = next(m for m in result if m["id"] == "a/model-1")
        assert overridden["price_per_m_input"] == 0.5
        assert overridden["source"] == "override"

    @pytest.mark.asyncio
    async def test_override_is_field_level_patch(self):
        # An override that specifies only a price field must overlay that field
        # and inherit the rest (name, tier, context_window) from the scraped
        # record — not replace the whole record.
        openrouter_models = [
            {"id": "a/model-1", "name": "M1", "provider": "A", "tier": "fast",
             "price_per_m_input": 1.0, "price_per_m_output": 2.0, "context_window": 8000,
             "source": "openrouter"},
        ]
        overrides = [{"id": "a/model-1", "price_per_m_input": 0.5}]

        with (
            patch("tools.api_service.scrapers.models.fetch_openrouter_models", return_value=openrouter_models),
            patch("tools.api_service.scrapers.models.fetch_litellm_models", return_value=[]),
            patch("tools.api_service.scrapers.models.load_curated_overrides", return_value=overrides),
        ):
            patched = next(m for m in (await scrape_all_models(AsyncMock()))[0]["merged"]
                           if m["id"] == "a/model-1")

        assert patched["price_per_m_input"] == 0.5   # overlaid
        assert patched["price_per_m_output"] == 2.0  # inherited from OpenRouter
        assert patched["name"] == "M1"               # inherited
        assert patched["context_window"] == 8000     # inherited
        assert patched["source"] == "override"

    @pytest.mark.asyncio
    async def test_per_source_catalogs_and_precedence(self):
        # OpenRouter wins over LiteLLM on a duplicate id in the merged view, but
        # each per-source catalog keeps its own (tagged) records.
        openrouter_models = [
            {"id": "dup/model", "name": "OR", "provider": "X", "tier": "balanced",
             "price_per_m_input": 1.0, "price_per_m_output": 2.0, "context_window": 8000,
             "source": "openrouter"},
        ]
        litellm_models = [
            {"id": "dup/model", "name": "LT", "provider": "X", "tier": "balanced",
             "price_per_m_input": 9.0, "price_per_m_output": 9.0, "context_window": 4000,
             "source": "litellm"},
            {"id": "lt/only", "name": "LT only", "provider": "X", "tier": "balanced",
             "price_per_m_input": 0.1, "price_per_m_output": 0.2, "context_window": 2000,
             "source": "litellm"},
        ]

        with (
            patch("tools.api_service.scrapers.models.fetch_openrouter_models", return_value=openrouter_models),
            patch("tools.api_service.scrapers.models.fetch_litellm_models", return_value=litellm_models),
            patch("tools.api_service.scrapers.models.load_curated_overrides", return_value=[]),
        ):
            catalogs, _errors = await scrape_all_models(AsyncMock())

        assert [m["id"] for m in catalogs["openrouter"]] == ["dup/model"]
        assert {m["id"] for m in catalogs["litellm"]} == {"dup/model", "lt/only"}
        dup = next(m for m in catalogs["merged"] if m["id"] == "dup/model")
        assert dup["source"] == "openrouter"        # OpenRouter wins the collision
        assert dup["price_per_m_input"] == 1.0
        assert {m["id"] for m in catalogs["merged"]} == {"dup/model", "lt/only"}


# ── Cloud rates tests ─────────────────────────────────────────────────────────


class TestMergeRecords:
    def test_winning_rate_keeps_its_own_instance_count(self):
        result = _merge_records([
            {"system_id": "l40s", "provider_region": "aws.us-east-1", "on_demand": 2,
             "gpus_per_instance": 8, "rate_basis": "gpu_hour"},
            {"system_id": "l40s", "provider_region": "aws.us-east-1", "on_demand": 1.5,
             "gpus_per_instance": 1, "rate_basis": "gpu_hour"},
        ])["l40s"]["aws.us-east-1"]
        assert result["on_demand"] == 1.5
        assert result["gpus_per_instance"] == 1

    def test_merges_on_demand_and_spot(self):
        records = [
            {"system_id": "h100_sxm", "provider_region": "aws.us-east-1", "on_demand": 3.89, "spot_median": None},
            {"system_id": "h100_sxm", "provider_region": "aws.us-east-1", "on_demand": None, "spot_median": 1.50},
        ]
        result = _merge_records(records)
        assert result["h100_sxm"]["aws.us-east-1"]["on_demand"] == 3.89
        assert result["h100_sxm"]["aws.us-east-1"]["spot_median"] == 1.50

    def test_uses_lowest_duplicate_rate_and_preserves_billing_metadata(self):
        records = [
            {"system_id": "h100_sxm", "provider_region": "azure.eastus", "on_demand": 6.98,
             "spot_median": None, "rate_basis": "gpu_hour", "gpus_per_instance": 2},
            {"system_id": "h100_sxm", "provider_region": "azure.eastus", "on_demand": 7.50,
             "spot_median": None, "rate_basis": "gpu_hour", "gpus_per_instance": 2},
        ]
        result = _merge_records(records)["h100_sxm"]["azure.eastus"]
        assert result["on_demand"] == 6.98
        assert result["rate_basis"] == "gpu_hour"
        assert result["gpus_per_instance"] == 2

    def test_multiple_systems_and_regions(self):
        records = [
            {"system_id": "h100_sxm", "provider_region": "aws.us-east-1", "on_demand": 3.89, "spot_median": None},
            {"system_id": "h200_sxm", "provider_region": "gcp.us-central1", "on_demand": 4.50, "spot_median": None},
        ]
        result = _merge_records(records)
        assert "h100_sxm" in result
        assert "h200_sxm" in result


class TestGpuIdMapping:
    def test_loads_from_yaml(self):
        mapping = load_gpu_id_mapping()
        assert isinstance(mapping, dict)
        assert len(mapping) > 0
        assert any("H100" in k for k in mapping)


class TestScrapeAzure:
    @pytest.mark.asyncio
    async def test_pagination_and_expired_meters(self):
        base = {"armRegionName": "eastus", "retailPrice": 20, "meterName": "A100", "productName": "Linux"}
        pages = [
            {"Items": [{**base, "effectiveEndDate": "2020-01-01T00:00:00Z"}],
             "NextPageLink": "https://prices.azure.com/api/retail/prices?$skip=1000"},
            {"Items": [base, {**base, "effectiveStartDate": "2100-01-01T00:00:00Z"},
                       {**base, "isPrimaryMeterRegion": False}]},
        ]
        calls = []

        @asynccontextmanager
        async def get(url, **kwargs):
            calls.append((url, kwargs.get("params")))
            response = MagicMock(status=200)
            response.json = AsyncMock(return_value=pages.pop(0) if pages else {"Items": []})
            yield response

        session = MagicMock(get=get)
        records = await scrape_azure(session, {"Standard_ND96asr_v4": "a100_sxm"})
        assert len(records) == 1
        assert records[0]["instance_hourly_cost"] == 20
        assert calls[0][1]["currencyCode"] == "USD"
        assert calls[1][1] is None

    @pytest.mark.asyncio
    async def test_pagination_cannot_follow_untrusted_host(self):
        response = MagicMock(status=200)
        response.json = AsyncMock(return_value={"NextPageLink": "https://unexpected.example/prices"})

        @asynccontextmanager
        async def get(*args, **kwargs):
            yield response

        with pytest.raises(ValueError, match="pagination"):
            await _azure_items(MagicMock(get=get), "Standard_ND96asr_v4")

    @pytest.mark.asyncio
    async def test_partial_collection_does_not_replace_complete_offer_snapshot(self):
        from tools.api_service.scrapers.offer_collectors import snapshot_from_rates

        item = {"armRegionName": "eastus", "retailPrice": 20, "meterName": "A100", "productName": "Linux"}
        with patch("tools.api_service.scrapers.cloud_rates._azure_items", side_effect=[[item], RuntimeError(), []]):
            records = await scrape_azure(MagicMock(), {"Standard_ND96asr_v4": "a100_sxm"})
        assert records[0]["collection_partial"] is True
        with pytest.raises(ValueError, match="Incomplete"):
            snapshot_from_rates("azure", records)

    @pytest.mark.asyncio
    async def test_skips_windows_products(self):
        # Azure returns Linux and Windows meters for the same SKU/region; the
        # Windows record must not overwrite the Linux on-demand price.
        items = {"Items": [
            {"armSkuName": "Standard_ND96asr_v4", "armRegionName": "eastus",
             "retailPrice": 3.0, "meterName": "ND96asr v4",
             "productName": "Virtual Machines NDasr A100 v4 Series"},
            {"armSkuName": "Standard_ND96asr_v4", "armRegionName": "eastus",
             "retailPrice": 5.0, "meterName": "ND96asr v4",
             "productName": "Virtual Machines NDasr A100 v4 Series Windows"},
        ]}
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.json = AsyncMock(return_value=items)

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        records = await scrape_azure(mock_session, {"Standard_ND96asr_v4": "a100_sxm"})
        # Only the Linux variant survives and the whole-instance price is
        # normalized to a per-GPU-hour price for this 8-GPU shape.
        assert [r["on_demand"] for r in records] == [0.375]
        assert records[0]["rate_basis"] == "gpu_hour"
        assert records[0]["gpus_per_instance"] == 8
        assert all("windows" not in r["provider_region"].lower() for r in records)

    @pytest.mark.asyncio
    async def test_treats_low_priority_as_interruptible_not_on_demand(self):
        items = {"Items": [
            {"armSkuName": "Standard_NC80adis_H100_v5", "armRegionName": "eastus",
             "retailPrice": 13.96, "meterName": "NC80adis H100 v5",
             "productName": "Virtual Machines NCads H100 v5 Series"},
            {"armSkuName": "Standard_NC80adis_H100_v5", "armRegionName": "eastus",
             "retailPrice": 2.792, "meterName": "NC80adis H100 v5 Low Priority",
             "productName": "Virtual Machines NCads H100 v5 Series"},
        ]}
        response = MagicMock(status=200)
        response.json = AsyncMock(return_value=items)

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield response

        session = MagicMock()
        session.get = mock_get
        records = await scrape_azure(session, {"Standard_NC80adis_H100_v5": "h100_sxm"})
        merged = _merge_records(records)["h100_sxm"]["azure.eastus"]
        assert merged["on_demand"] == 6.98
        assert merged["spot_median"] == 1.396



class _Reply:
    def __init__(self, status, payload=None, headers=None):
        self.status, self.payload, self.headers = status, payload, headers or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def json(self):
        return self.payload


class _Script:
    """A session that plays scripted replies (or raises scripted errors) in order."""

    def __init__(self, *outcomes):
        self.outcomes, self.requests = list(outcomes), 0

    def get(self, *_args, **_kwargs):
        self.requests += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _item(price=20):
    return {"armRegionName": "eastus", "retailPrice": price, "meterName": "A100", "productName": "Linux"}


class TestAzureRetry:
    @pytest.fixture
    def sleep(self):
        with patch("tools.api_service.scrapers.cloud_rates.asyncio.sleep", new_callable=AsyncMock) as mock:
            yield mock

    @pytest.mark.asyncio
    async def test_a_throttled_request_is_retried_and_the_collection_stays_complete(self, sleep):
        session = _Script(_Reply(429), _Reply(200, {"Items": [_item()]}), _Reply(200, {"Items": []}), _Reply(200, {"Items": []}))
        records = await scrape_azure(session, {"Standard_ND96asr_v4": "a100_sxm"})
        assert len(records) == 1 and not records[0].get("collection_partial")
        assert [call.args[0] for call in sleep.await_args_list] == [15.0]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("header", ["Retry-After", "x-ms-ratelimit-retailprices-retry-after"])
    async def test_the_servers_delay_is_honoured_in_full(self, sleep, header):
        session = _Script(_Reply(429, headers={header: "60"}), _Reply(200, {"Items": [_item()]}))
        assert await _azure_items(session, "Standard_ND96asr_v4") == [_item()]
        assert [call.args[0] for call in sleep.await_args_list] == [60.0]

    @pytest.mark.asyncio
    async def test_a_delay_beyond_the_wait_limit_fails_without_retrying_early(self, sleep):
        session = _Script(_Reply(429, headers={"Retry-After": "120"}), _Reply(200, {"Items": []}))
        with pytest.raises(RuntimeError, match="retry after 120s"):
            await _azure_items(session, "Standard_ND96asr_v4")
        assert session.requests == 1
        sleep.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_backoff_doubles_between_attempts_then_gives_up(self, sleep):
        session = _Script(*[_Reply(429)] * 4)
        with pytest.raises(RuntimeError, match="HTTP 429"):
            await _azure_items(session, "Standard_ND96asr_v4")
        assert session.requests == 4
        assert [call.args[0] for call in sleep.await_args_list] == [15.0, 30.0, 60.0]

    @pytest.fixture
    def clock(self):
        from datetime import UTC, datetime
        from unittest.mock import MagicMock as Mock

        fixed = datetime(2026, 12, 22, tzinfo=UTC)
        wrapped = Mock(wraps=datetime)
        wrapped.now.return_value = fixed
        with patch("tools.api_service.scrapers.cloud_rates.datetime", wrapped):
            yield fixed

    @staticmethod
    def _http_date(moment):
        from email.utils import format_datetime

        return format_datetime(moment, usegmt=True)

    @pytest.mark.asyncio
    async def test_an_http_date_retry_after_is_honoured_like_a_delay(self, sleep, clock):
        from datetime import timedelta

        header = self._http_date(clock + timedelta(seconds=45))
        session = _Script(_Reply(429, headers={"Retry-After": header}), _Reply(200, {"Items": [_item()]}))
        assert await _azure_items(session, "Standard_ND96asr_v4") == [_item()]
        assert [call.args[0] for call in sleep.await_args_list] == [45.0]

    @pytest.mark.asyncio
    async def test_an_http_date_beyond_the_wait_limit_fails_without_retrying_early(self, sleep, clock):
        from datetime import timedelta

        header = self._http_date(clock + timedelta(seconds=600))
        session = _Script(_Reply(429, headers={"Retry-After": header}), _Reply(200, {"Items": []}))
        with pytest.raises(RuntimeError, match="retry after 600s"):
            await _azure_items(session, "Standard_ND96asr_v4")
        assert session.requests == 1
        sleep.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_an_http_date_in_the_past_means_no_wait(self, sleep, clock):
        from datetime import timedelta

        header = self._http_date(clock - timedelta(seconds=30))
        session = _Script(_Reply(429, headers={"Retry-After": header}), _Reply(200, {"Items": [_item()]}))
        assert len(await _azure_items(session, "Standard_ND96asr_v4")) == 1
        assert [call.args[0] for call in sleep.await_args_list] == [0.0]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("value", [
        "soon", "1.5", "-5", "",
        "Wed, 01 Jan 999999999999 00:00:00 GMT",  # OverflowError on Python 3.11, ValueError on 3.12
        "Sat, 01 Jan 10000 00:00:00 GMT",
    ])
    async def test_an_unreadable_retry_after_falls_back_to_backoff(self, sleep, value):
        session = _Script(_Reply(429, headers={"Retry-After": value}), _Reply(200, {"Items": [_item()]}))
        assert len(await _azure_items(session, "Standard_ND96asr_v4")) == 1
        assert [call.args[0] for call in sleep.await_args_list] == [15.0]

    @pytest.mark.asyncio
    async def test_a_date_the_parser_overflows_on_is_treated_as_unreadable(self, sleep):
        # Forced, because which error an absurd date raises depends on the Python version.
        session = _Script(_Reply(429, headers={"Retry-After": "Wed, 01 Jan 2026 00:00:00 GMT"}),
                          _Reply(200, {"Items": [_item()]}))
        with patch("tools.api_service.scrapers.cloud_rates.parsedate_to_datetime", side_effect=OverflowError):
            assert len(await _azure_items(session, "Standard_ND96asr_v4")) == 1
        assert [call.args[0] for call in sleep.await_args_list] == [15.0]

    @pytest.mark.asyncio
    async def test_client_errors_other_than_throttling_are_not_retried(self, sleep):
        session = _Script(_Reply(403), _Reply(200, {"Items": []}))
        with pytest.raises(RuntimeError, match="HTTP 403"):
            await _azure_items(session, "Standard_ND96asr_v4")
        assert session.requests == 1
        sleep.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_transport_errors_are_retried_without_leaking_detail(self, sleep):
        flaky = _Script(aiohttp.ClientError("https://user:secret@example.invalid"), _Reply(200, {"Items": [_item()]}))
        assert len(await _azure_items(flaky, "Standard_ND96asr_v4")) == 1
        dead = _Script(*[aiohttp.ClientError("https://user:secret@example.invalid")] * 4)
        with pytest.raises(RuntimeError, match="request failed") as error:
            await _azure_items(dead, "Standard_ND96asr_v4")
        assert "secret" not in str(error.value)

    @pytest.mark.asyncio
    async def test_persistent_throttling_names_the_failed_sku_and_marks_the_collection_partial(self, sleep, caplog):
        session = _Script(_Reply(200, {"Items": [_item()]}), *[_Reply(429)] * 4, _Reply(200, {"Items": []}))
        with caplog.at_level("WARNING"):
            records = await scrape_azure(session, {"Standard_ND96asr_v4": "a100_sxm"})
        assert records and all(record["collection_partial"] for record in records)
        assert "1 of 3 SKU(s) failed after retries (Standard_ND96amsr_A100_v4)" in caplog.text


class TestAwsInstanceTypes:
    def test_extracts_only_aws_instance_types(self):
        mapping = {
            "p5.48xlarge": "h100_sxm",
            "H100 SXM": "h100_sxm",
            "p4d.24xlarge": "a100_sxm",
            "A100 80GB": "a100_sxm",
        }
        assert _aws_gpu_instance_types(mapping) == {"p5.48xlarge", "p4d.24xlarge"}


class _AsyncByteReader:
    """Minimal async file-like over bytes for ijson.parse_async (mimics aiohttp
    StreamReader.read(n))."""

    def __init__(self, data: bytes):
        self._data = data
        self._pos = 0

    async def read(self, n: int = -1) -> bytes:
        if n is None or n < 0:
            chunk = self._data[self._pos:]
            self._pos = len(self._data)
        else:
            chunk = self._data[self._pos:self._pos + n]
            self._pos += len(chunk)
        return chunk


class TestAwsScrapeRegion:
    """Regression tests for the AWS Price List OnDemand parser.

    The fixture reproduces AWS's real *composite dotted* term/rate keys
    (`<sku>.<offerTermCode>` and `<sku>.<offerTermCode>.<rateCode>`), which
    previously defeated the fixed-length prefix check and silently yielded zero
    records — the reason AWS never appeared in the Sources cloud-provider list.
    """

    def _fixture_bytes(self) -> bytes:
        return (FIXTURES_DIR / "aws_ec2_offer_sample.json").read_bytes()

    def _session_for(self, data: bytes) -> MagicMock:
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.content = _AsyncByteReader(data)

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        session = MagicMock()
        session.get = mock_get
        return session

    @pytest.mark.asyncio
    async def test_extracts_ondemand_price_from_composite_keys(self):
        session = self._session_for(self._fixture_bytes())
        records = await _aws_scrape_region(
            session, "us-east-1", "http://x", {"p4d.24xlarge"}, {"p4d.24xlarge": "a100_sxm"},
        )
        # Only the Shared+Linux+Used+NA SKU is priced; Windows and Dedicated are
        # filtered out at the product stage, so exactly one on-demand record.
        expected = {
            "system_id": "a100_sxm",
            "provider_region": "aws.us-east-1",
            "on_demand": 4.096575,
            "spot_median": None,
            "rate_basis": "gpu_hour",
            "gpus_per_instance": 8,
        }
        assert len(records) == 1
        assert {key: records[0][key] for key in expected} == expected
        assert records[0]["instance_name"] == "p4d.24xlarge"
        assert records[0]["instance_hourly_cost"] == 32.7726
        assert records[0]["currency"] == "USD"
        assert records[0]["unit"] == "Hrs"

    @pytest.mark.asyncio
    async def test_missing_configured_region_marks_collection_partial(self, monkeypatch):
        from tools.api_service.scrapers.offer_collectors import snapshot_from_rates

        monkeypatch.setattr('tools.api_service.scrapers.cloud_rates.AWS_PRICING_REGIONS', ['us-east-1', 'us-west-2'])
        monkeypatch.setattr('tools.api_service.scrapers.cloud_rates._aws_region_file_urls',
                            AsyncMock(return_value={'us-east-1': 'http://x'}))
        records = await scrape_aws(self._session_for(self._fixture_bytes()), {'p4d.24xlarge': 'a100_sxm'})
        assert records and all(record['collection_partial'] for record in records)
        with pytest.raises(ValueError, match='Incomplete provider'):
            snapshot_from_rates('aws', records)

    @pytest.mark.asyncio
    async def test_scrape_aws_raises_when_no_records(self, monkeypatch):
        # A product file with no matching SKUs must raise (not return []), so a
        # silently-empty scrape surfaces in /health instead of a fresh success.
        empty = json.dumps({"products": {}, "terms": {"OnDemand": {}}}).encode()
        session = self._session_for(empty)

        async def fake_urls(_session):
            return {"us-east-1": "http://x"}

        monkeypatch.setattr(
            "tools.api_service.scrapers.cloud_rates._aws_region_file_urls", fake_urls,
        )
        monkeypatch.setattr(
            "tools.api_service.scrapers.cloud_rates.AWS_PRICING_REGIONS", ["us-east-1"],
        )
        with pytest.raises(RuntimeError, match="no rate records"):
            await scrape_aws(session, {"p4d.24xlarge": "a100_sxm"})


_KEY_VARS = ["RUNPOD_API_KEY", "LAMBDA_API_KEY", "GCP_BILLING_API_KEY",
             "SCALEWAY_SECRET_KEY"]


class TestActiveScrapers:
    def test_credential_free_always_active(self, monkeypatch):
        for var in _KEY_VARS:
            monkeypatch.delenv(var, raising=False)
        names = [name for name, _ in active_scrapers()]
        assert names == ["azure", "aws", "vastai", "ibmcloud"]

    def test_key_activates_provider(self, monkeypatch):
        for var in _KEY_VARS:
            monkeypatch.delenv(var, raising=False)
        monkeypatch.setenv("RUNPOD_API_KEY", "test-key")
        names = [name for name, _ in active_scrapers()]
        assert "runpod" in names
        assert "lambda" not in names  # its key is still unset


class TestScrapeVastai:
    @pytest.mark.asyncio
    async def test_medians_per_gpu(self):
        offers = {"offers": [
            {"gpu_name": "H100 SXM", "num_gpus": 8, "dph_total": 16.0},   # 2.0/GPU
            {"gpu_name": "H100 SXM", "num_gpus": 4, "dph_total": 12.0},   # 3.0/GPU
            {"gpu_name": "Totally Unknown GPU", "num_gpus": 1, "dph_total": 1.0},  # unmapped
        ]}
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.json = AsyncMock(return_value=offers)

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        records = await scrape_vastai(mock_session, {"H100 SXM": "h100_sxm"})
        assert len(records) == 1
        rec = records[0]
        assert rec["system_id"] == "h100_sxm"
        assert rec["on_demand"] is None
        assert rec["spot_median"] == 2.5  # median(2.0, 3.0)
        assert rec["rate_basis"] == "gpu_hour"
        assert rec["gpus_per_instance"] == 1

    @pytest.mark.asyncio
    async def test_raises_on_api_error(self):
        mock_response = MagicMock()
        mock_response.status = 503

        @asynccontextmanager
        async def mock_get(*args, **kwargs):
            yield mock_response

        mock_session = MagicMock()
        mock_session.get = mock_get

        with pytest.raises(RuntimeError):
            await scrape_vastai(mock_session, {"H100 SXM": "h100_sxm"})


# ── Hardware costs tests ──────────────────────────────────────────────────────


class TestHardwareCosts:
    def test_loads_from_yaml(self):
        costs = load_hardware_costs()
        assert isinstance(costs, dict)
        assert "h200_sxm" in costs
        assert costs["h200_sxm"]["new_usd"] == 33750
        assert costs["h100_sxm"]["tdp_watts"] == 700

    def test_all_systems_have_required_fields(self):
        costs = load_hardware_costs()
        for sid, cost in costs.items():
            assert "new_usd" in cost, f"{sid} missing new_usd"
            assert "tdp_watts" in cost, f"{sid} missing tdp_watts"
            assert "gpus_per_node" in cost, f"{sid} missing gpus_per_node"
