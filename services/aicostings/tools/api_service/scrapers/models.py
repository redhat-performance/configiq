# SPDX-License-Identifier: Apache-2.0

"""Hosted LLM API pricing scrapers.

Two peer pricing sources, plus a curated override layer. Every model carries a
`source` field so consumers can trace where a price came from and filter by it:
  - OpenRouter API      (https://openrouter.ai/api/v1/models)  source="openrouter"
  - LiteLLM public cost map                                source="litellm"
  - Curated YAML overrides                                     source="override"

A bundled snapshot (data/model-catalogue.yaml, source="snapshot") is the whole
catalogue of a deployment that cannot reach the feeds. It is never merged under
live data: a live feed is always fresher than a dated snapshot.

scrape_all_models() returns each source's catalog separately alongside a
`merged` view. The merged view is a union keyed by model id; on a duplicate id
the precedence is curated overrides > OpenRouter > LiteLLM. Overrides are
applied as *field-level patches*: an override overlays only the fields it
specifies onto the matching scraped record (so unspecified fields keep tracking
the live feeds), and an override for an id neither feed has is a full add. The
/models endpoint serves any single source or the merged view via ?source=.
"""

from __future__ import annotations

import logging
import math
import re
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import aiohttp
import yaml

logger = logging.getLogger(__name__)

OPENROUTER_URL = "https://openrouter.ai/api/v1/models"
LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
CURATED_OVERRIDES_PATH = Path(__file__).parent.parent.parent.parent / "data" / "model-overrides.yaml"
MODEL_CATALOGUE_PATH = Path(__file__).parent.parent.parent.parent / "data" / "model-catalogue.yaml"

TIER_KEYWORDS = {
    "fast": ["haiku", "flash", "mini", "luna", "fable", "small", "lite"],
    "frontier": ["opus", "sol", "ultra", "pro-max"],
}


def _classify_tier(model_id: str, model_name: str) -> str:
    lower = (model_id + " " + model_name).lower()
    for tier, keywords in TIER_KEYWORDS.items():
        if any(kw in lower for kw in keywords):
            return tier
    return "balanced"


def _infer_provider(model_id: str) -> str:
    prefix = model_id.split("/")[0].lower() if "/" in model_id else ""
    mapping = {
        "anthropic": "Anthropic",
        "openai": "OpenAI",
        "google": "Google",
        "meta-llama": "Meta",
        "mistralai": "Mistral",
        "deepseek": "DeepSeek",
        "cohere": "Cohere",
        "groq": "Groq",
    }
    return mapping.get(prefix, prefix.title())


def _per_million(value: Any) -> float | None:
    """Normalize a token rate once; reject booleans, negatives and overflow."""
    if isinstance(value, bool):
        return None
    try:
        rate = float(Decimal(str(value)) * 1_000_000)
    except (InvalidOperation, ValueError, TypeError, OverflowError):
        return None
    return rate if math.isfinite(rate) and rate >= 0 else None


def _request_rate(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        rate = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return rate if math.isfinite(rate) and rate >= 0 else None


def _openrouter_billing(pricing: dict[str, Any]) -> dict[str, Any]:
    """Normalize standard text rates and explicit prompt-cache tariffs."""
    billing: dict[str, Any] = {"currency": "USD", "request_price": 0, "overrides": [], "unsupported": []}
    fields = {"prompt": "input_per_million", "completion": "output_per_million", "request": "request_price"}
    cache_fields = {"input_cache_read": "input_cache_read_per_million",
                    "input_cache_write": "input_cache_write_per_million"}
    optional_prices = {"input_cache_read", "input_cache_write", "input_cache_write_1h", "input_audio_cache",
                       "image", "image_output", "audio", "audio_output", "web_search"}
    if pricing.keys() - {*fields, *optional_prices, "internal_reasoning", "overrides"}:
        billing["unsupported"].append("Unrecognized pricing fields")
    for source, target in {
        "request": "request_price", **cache_fields,
    }.items():
        if source not in pricing:
            continue
        rate = (_request_rate if source == "request" else _per_million)(pricing[source])
        if rate is None:
            billing["unsupported"].append(f"Invalid {source} rate")
        else:
            billing[target] = rate
    if "input_cache_write_1h" in pricing:
        alternate = _per_million(pricing["input_cache_write_1h"])
        if alternate is None or alternate != billing.get("input_cache_write_per_million"):
            billing["cache_write_variant"] = True
    if "internal_reasoning" in pricing and _request_rate(pricing["internal_reasoning"]) != 0:
        billing["unsupported"].append("Separately priced reasoning tokens require a reasoning-token volume")
    overrides = pricing.get("overrides", [])
    if not isinstance(overrides, list):
        billing["unsupported"].append("Invalid pricing overrides")
        return billing
    for override in overrides:
        if not isinstance(override, dict):
            billing["unsupported"].append("Invalid pricing override")
            continue
        if not any(key in override for key in {*fields, *cache_fields, "input_cache_write_1h"}):
            continue
        threshold = override.get("min_prompt_tokens", 0)
        if type(threshold) is not int or threshold < 0 or any(
            key not in {*fields, *optional_prices, "min_prompt_tokens"}
            for key in override
        ):
            billing["unsupported"].append("Unsupported token-pricing condition")
            continue
        tier: dict[str, Any] = {"min_prompt_tokens": threshold}
        for source, target in {**fields, **cache_fields}.items():
            if source not in override:
                continue
            rate = (_request_rate if source == "request" else _per_million)(override[source])
            if rate is None:
                billing["unsupported"].append(f"Invalid tier {source} rate")
            else:
                tier[target] = rate
        if "input_cache_write_1h" in override:
            alternate = _per_million(override["input_cache_write_1h"])
            if alternate is None or alternate != tier.get("input_cache_write_per_million"):
                tier["cache_write_variant"] = True
        billing["overrides"].append(tier)
    return billing


def _litellm_billing(model: dict[str, Any]) -> dict[str, Any]:
    billing: dict[str, Any] = {"currency": "USD", "request_price": 0, "overrides": [], "unsupported": []}
    for source, target in {
        "input_cost_per_request": "request_price", "cache_read_input_token_cost": "input_cache_read_per_million",
        "cache_creation_input_token_cost": "input_cache_write_per_million",
    }.items():
        if source not in model:
            continue
        rate = (_request_rate if source == "input_cost_per_request" else _per_million)(model[source])
        if rate is None:
            billing["unsupported"].append(f"Invalid {source} rate")
        else:
            billing[target] = rate
    if "output_cost_per_reasoning_token" in model and _request_rate(model["output_cost_per_reasoning_token"]) != 0:
        billing["unsupported"].append("Separately priced reasoning tokens require a reasoning-token volume")
    tiers: dict[int, dict[str, Any]] = {}
    retention_rates: list[tuple[int | None, Any]] = []
    for key, value in model.items():
        retention = re.fullmatch(r"cache_creation_input_token_cost_above_\d+hr(?:_above_(\d+)k_tokens)?", key)
        if retention:
            retention_rates.append((int(retention[1]) * 1000 if retention[1] else None, value))
            continue
        match = re.fullmatch(r"(input|output)_cost_per_token_above_(\d+)k_tokens", key) or re.fullmatch(
            r"(cache_read_input_token|cache_creation_input_token)_cost_above_(\d+)k_tokens", key,
        )
        if match:
            threshold = int(match[2]) * 1000
            tier = tiers.setdefault(threshold, {"min_prompt_tokens": threshold})
            rate = _per_million(value)
            if rate is None:
                billing["unsupported"].append(f"Invalid {key} rate")
            else:
                field = {
                    "cache_read_input_token": "input_cache_read_per_million",
                    "cache_creation_input_token": "input_cache_write_per_million",
                }.get(match[1], f"{match[1]}_per_million")
                tier[field] = rate
        elif re.match(r"(?:input|output)_cost_per_token_above_", key) and not key.endswith(
            ("_batches", "_flex", "_priority", "_ultrafast", "_decisions")
        ):
            billing["unsupported"].append(f"Unsupported token-pricing condition: {key}")
    for threshold, value in retention_rates:
        target = billing if threshold is None else tiers.setdefault(threshold, {"min_prompt_tokens": threshold})
        alternate = _per_million(value)
        if alternate is None or alternate != target.get("input_cache_write_per_million"):
            target["cache_write_variant"] = True
    billing["overrides"] = [tiers[threshold] for threshold in sorted(tiers)]
    return billing


def _context_window(value: Any) -> int | None:
    return value if type(value) is int and value > 0 else None


def _parse_openrouter_model(m: dict[str, Any]) -> dict[str, Any] | None:
    pricing = m.get("pricing", {})
    model_id = m.get("id")
    model_name = m.get("name")
    if not isinstance(pricing, dict) or not isinstance(model_id, str) or not model_id.strip():
        return None
    if not isinstance(model_name, str) or not model_name.strip():
        return None
    price_per_m_input = _per_million(pricing.get("prompt"))
    price_per_m_output = _per_million(pricing.get("completion"))
    if price_per_m_input is None or price_per_m_output is None or not (price_per_m_input or price_per_m_output):
        return None

    checkpoint = m.get("hugging_face_id")
    if checkpoint is not None and not isinstance(checkpoint, str):
        return None

    top_provider = m.get("top_provider")
    top_provider = top_provider if isinstance(top_provider, dict) else {}
    limits = [_context_window(m.get("context_length")), _context_window(top_provider.get("context_length"))]
    context = min((limit for limit in limits if limit is not None), default=None)
    billing = _openrouter_billing(pricing)
    architecture = m.get("architecture")
    if (isinstance(architecture, dict) and isinstance(architecture.get("output_modalities"), list)
            and "text" not in architecture["output_modalities"]):
        billing["unsupported"].append("No text output modality")
    return {
        "id": model_id,
        "name": model_name,
        "provider": _infer_provider(model_id),
        "tier": _classify_tier(model_id, model_name),
        "price_per_m_input": price_per_m_input,
        "price_per_m_output": price_per_m_output,
        "context_window": _context_window(m.get("context_length")),
        "source": "openrouter",
        "model_author": _infer_provider(model_id),
        "serving_provider": None,  # A router catalogue does not pin a serving endpoint.
        "max_context_tokens": context,
        "max_output_tokens": _context_window(top_provider.get("max_completion_tokens")),
        "billing": billing,
        **({"hugging_face_id": checkpoint.strip()} if checkpoint and checkpoint.strip() else {}),
    }


async def fetch_openrouter_models(session: aiohttp.ClientSession) -> list[dict[str, Any]]:
    # Raise on failure (rather than returning []) so scrape_all_models records
    # this source as errored, not as a successful empty scrape — mirroring
    # fetch_litellm_models. A silent [] would clear the scrape-error marker and
    # mark the source healthy while pricing quietly went stale.
    try:
        async with session.get(OPENROUTER_URL, timeout=aiohttp.ClientTimeout(total=30)) as resp:
            if resp.status != 200:
                raise RuntimeError(f"OpenRouter returned {resp.status}")
            data = await resp.json()
    except Exception as e:
        logger.error("OpenRouter fetch failed: %s", e)
        raise

    if not isinstance(data, dict) or not isinstance(data.get("data"), list):
        raise TypeError("OpenRouter returned an invalid model catalogue")
    raw_models = data["data"]
    parsed = [result for m in raw_models if isinstance(m, dict) and (result := _parse_openrouter_model(m))]
    if not parsed:
        raise RuntimeError("OpenRouter returned no usable token-priced models")

    logger.info("OpenRouter: parsed %d models from %d total", len(parsed), len(raw_models))
    return parsed


def load_curated_overrides() -> list[dict[str, Any]]:
    if not CURATED_OVERRIDES_PATH.exists():
        return []
    try:
        with open(CURATED_OVERRIDES_PATH) as f:
            data = yaml.safe_load(f)
        return data.get("models", []) if data else []
    except Exception as e:
        logger.warning("Failed to load curated overrides: %s", e)
        return []


def _parse_litellm_model(model_id: str, m: dict[str, Any]) -> dict[str, Any] | None:
    provider = m.get("litellm_provider")
    if model_id == "sample_spec" or not model_id.strip() or m.get("mode") != "chat":
        return None
    if not isinstance(provider, str) or not provider.strip():
        return None
    price_per_m_input = _per_million(m.get("input_cost_per_token"))
    price_per_m_output = _per_million(m.get("output_cost_per_token"))
    if price_per_m_input is None or price_per_m_output is None or not (price_per_m_input or price_per_m_output):
        return None

    return {
        "id": model_id,
        "name": model_id.split("/")[-1] if "/" in model_id else model_id,
        "provider": provider.strip().title(),
        "tier": _classify_tier(model_id, model_id),
        "price_per_m_input": price_per_m_input,
        "price_per_m_output": price_per_m_output,
        "context_window": _context_window(m.get("max_input_tokens")),
        "source": "litellm",
        "serving_provider": provider.strip().title(),
        "max_input_tokens": _context_window(m.get("max_input_tokens")),
        "max_output_tokens": _context_window(m.get("max_output_tokens")),
        "billing": _litellm_billing(m),
    }


async def fetch_litellm_models(session: aiohttp.ClientSession) -> list[dict[str, Any]]:
    """Fetch standard chat token rates from LiteLLM's public, keyed cost map."""
    try:
        async with session.get(LITELLM_URL, timeout=aiohttp.ClientTimeout(total=30)) as resp:
            if resp.status != 200:
                raise RuntimeError(f"LiteLLM returned {resp.status}")
            # raw.githubusercontent.com serves JSON files as text/plain.
            data = await resp.json(content_type=None)
    except Exception as e:
        logger.error("LiteLLM fetch failed: %s", e)
        raise
    if not isinstance(data, dict):
        raise TypeError("LiteLLM returned an invalid cost map")

    parsed: list[dict[str, Any]] = []
    for model_id, m in data.items():
        if isinstance(m, dict) and (result := _parse_litellm_model(model_id, m)):
            parsed.append(result)
    if not parsed:
        raise RuntimeError("LiteLLM returned no usable token-priced chat models")
    logger.info("LiteLLM: parsed %d models from %d entries", len(parsed), len(data))
    return parsed


# catalogs keyed by source ("openrouter", "litellm", "merged"); each value is a
# model list. errors maps the scrape source name → Exception (or None).
ModelScrapeResult = tuple[dict[str, list[dict[str, Any]]], dict[str, Exception | None]]


async def scrape_all_models(session: aiohttp.ClientSession) -> ModelScrapeResult:
    """Scrape model pricing from OpenRouter and LiteLLM (peer sources).

    Returns:
        catalogs: {"openrouter": [...], "litellm": [...], "merged": [...]} —
            each model tagged with its `source`. The merged view is a union
            keyed by id (precedence: overrides > OpenRouter > LiteLLM), with
            curated overrides applied as field-level patches.
        errors: mapping of source name → Exception (or None if successful)
    """
    import asyncio

    or_task = asyncio.create_task(fetch_openrouter_models(session))
    lt_task = asyncio.create_task(fetch_litellm_models(session))

    errors: dict[str, Exception | None] = {}
    or_models: list[dict[str, Any]] = []
    lt_models: list[dict[str, Any]] = []

    for source, task in [("models.openrouter", or_task), ("models.litellm", lt_task)]:
        try:
            result = await task
            errors[source] = None
            if source == "models.openrouter":
                or_models = result
            else:
                lt_models = result
        except Exception as e:
            logger.error("%s fetch failed: %s", source, e)
            errors[source] = e

    overrides = load_curated_overrides()

    # Merged view: union keyed by id. LiteLLM first, then OpenRouter overwrites
    # on collision (OpenRouter wins over LiteLLM), then curated overrides win
    # over both — applied as field-level patches so an override overlays only the
    # fields it specifies and unspecified fields keep tracking the live feeds. An
    # override whose id neither feed has is a full add.
    merged_by_id: dict[str, dict[str, Any]] = {}
    for m in lt_models:
        merged_by_id[m["id"]] = m
    for m in or_models:
        merged_by_id[m["id"]] = m
    merged = apply_curated_overrides(merged_by_id, overrides)

    logger.info(
        "Models merged: %d total (OpenRouter: %d, LiteLLM: %d, overrides: %d)",
        len(merged), len(or_models), len(lt_models), len(overrides),
    )
    return {"openrouter": or_models, "litellm": lt_models, "merged": merged}, errors


def apply_curated_overrides(
    merged_by_id: dict[str, dict[str, Any]], overrides: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Patch each curated override onto its feed record, or add it whole.

    The same rule decides the merged catalogue with live feeds and the one built
    from overrides alone, so the two cannot disagree about how an override is
    shaped or tagged.
    """
    for o in overrides:
        oid = o.get("id")
        if not oid:
            continue
        base = merged_by_id.get(oid)
        patched = {**base, **o} if base else dict(o)
        patched["source"] = "override"
        merged_by_id[oid] = patched
    return sorted(merged_by_id.values(), key=lambda m: m["id"])


def load_model_catalogue() -> tuple[str | None, list[dict[str, Any]]]:
    """Read the bundled price snapshot: its date and its records.

    A missing file is an empty snapshot. A file that exists but cannot be read
    raises, so a broken bundle is reported rather than served as no prices.
    """
    if not MODEL_CATALOGUE_PATH.exists():
        return None, []
    with open(MODEL_CATALOGUE_PATH) as f:
        data = yaml.safe_load(f) or {}
    if not isinstance(data, dict) or not isinstance(data.get("models", []), list):
        raise TypeError("model-catalogue.yaml: models is not a list")
    as_of = data.get("as_of")
    as_of = as_of.isoformat() if hasattr(as_of, "isoformat") else as_of
    if data.get("models") and not isinstance(as_of, str):
        raise ValueError("model-catalogue.yaml: as_of is required")
    records = []
    for record in data.get("models", []):
        if not isinstance(record, dict) or not record.get("id"):
            raise ValueError("model-catalogue.yaml: a record has no id")
        records.append({**record, "source": "snapshot", "updated_at": as_of})
    return as_of, records


def curated_catalog() -> list[dict[str, Any]]:
    """The catalogue servable without any feed: the bundled snapshot, with the
    curated overrides patched onto it."""
    as_of, snapshot = load_model_catalogue()
    catalogue = apply_curated_overrides({m["id"]: m for m in snapshot}, load_curated_overrides())
    if as_of is None:
        return catalogue
    # A full-add override carries no price date of its own. Without one the
    # catalogue's age could not be read from the dates, so it takes the
    # snapshot's: the oldest date on the page stays the snapshot's.
    return [m if isinstance(m.get("updated_at"), str) else {**m, "updated_at": as_of} for m in catalogue]
