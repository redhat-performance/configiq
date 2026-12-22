# SPDX-License-Identifier: Apache-2.0

"""Cloud GPU pricing scrapers.

Each provider scraper returns a list of RateRecord dicts:
  { "system_id": str, "provider_region": str, "on_demand": float|None, "spot_median": float|None }

Provider GPU names are mapped to AIC system IDs via the gpu-id-mapping.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import statistics
from collections.abc import Callable
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import aiohttp
import ijson
import yaml

logger = logging.getLogger(__name__)

GPU_ID_MAPPING_PATH = Path(__file__).parent.parent.parent.parent / "data" / "gpu-id-mapping.yaml"

RateRecord = dict[str, Any]


def load_gpu_id_mapping() -> dict[str, str]:
    if not GPU_ID_MAPPING_PATH.exists():
        return {}
    with open(GPU_ID_MAPPING_PATH) as f:
        data = yaml.safe_load(f)
    return data if data else {}


def _map_gpu_name(name: str, mapping: dict[str, str]) -> str | None:
    lower = name.lower()
    for pattern, system_id in mapping.items():
        if pattern.lower() in lower:
            return system_id
    return None


# ── Shared fetch with retry ───────────────────────────────────────────────────


def _retry_after_seconds(value: str) -> float | None:
    """Seconds a Retry-After value asks us to wait: a delay or an HTTP date (RFC 9110)."""
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        when = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):  # an absurd year overflows on Python 3.11
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return max(0.0, (when - datetime.now(UTC)).total_seconds())


async def _get_json(
    session: aiohttp.ClientSession, url: str, *, label: str, attempts: int, backoff_base: float, max_wait: float,
    params: dict | None = None, headers: dict | None = None, gate: asyncio.Semaphore | None = None,
    timeout_seconds: float = 30, allow_redirects: bool = True, not_found_ok: bool = False,
    retry_after_headers: tuple[str, ...] = ("Retry-After",),
) -> Any | None:
    """GET a JSON document, retrying throttling and server errors.

    Throttled (429), server-error and transport failures are retried up to
    `attempts` times. A server-supplied delay is honoured in full: one above
    `max_wait` fails at once rather than retrying early. Without one the wait
    is `backoff_base` doubling per attempt, capped at `max_wait`. A 404 returns
    None only when `not_found_ok`; any other failure raises a RuntimeError that
    carries no URL or response text, so a partial collection is never presented
    as complete and no credential can leak through the message.
    """
    for attempt in range(1, attempts + 1):
        server_delay: float | None = None
        try:
            async with gate or contextlib.nullcontext(), session.get(
                url, params=params, headers=headers, allow_redirects=allow_redirects,
                timeout=aiohttp.ClientTimeout(total=timeout_seconds),
            ) as response:
                if response.status == 404 and not_found_ok:
                    return None
                if response.status == 200:
                    return await response.json()
                for name in retry_after_headers:
                    server_delay = _retry_after_seconds(str(response.headers.get(name, "")))
                    if server_delay is not None:
                        break
                error: Exception = RuntimeError(f"{label} returned HTTP {response.status}")
                retryable = response.status == 429 or response.status >= 500
        except (aiohttp.ClientError, TimeoutError):
            error, retryable = RuntimeError(f"{label} request failed"), True
        if not retryable or attempt == attempts:
            raise error
        if server_delay is not None:
            if server_delay > max_wait:
                raise RuntimeError(f"{label} asked to retry after {server_delay:.0f}s")
            delay = server_delay
        else:
            delay = min(backoff_base * 2 ** (attempt - 1), max_wait)
        logger.warning("%s: %s; retrying in %.0fs (attempt %d of %d)", label, error, delay, attempt, attempts)
        await asyncio.sleep(delay)
    raise AssertionError("unreachable")


# ── Azure ─────────────────────────────────────────────────────────────────────

AZURE_GPU_SKUS = ["Standard_ND96asr_v4", "Standard_ND96amsr_A100_v4", "Standard_NC80adis_H100_v5"]
AZURE_GPUS_PER_INSTANCE = {
    "Standard_ND96asr_v4": 8,
    "Standard_ND96amsr_A100_v4": 8,
    "Standard_NC80adis_H100_v5": 2,
}
AZURE_API = "https://prices.azure.com/api/retail/prices"


# The Retail Prices API throttles per client, so a retry waits long enough for
# its window to clear instead of failing the whole SKU on one 429.
AZURE_ATTEMPTS = 4
AZURE_BACKOFF_SECONDS = 15
AZURE_MAX_WAIT = 90


async def _azure_items(session: aiohttp.ClientSession, sku: str) -> list[dict]:
    url = AZURE_API
    params = {"$filter": f"armSkuName eq '{sku}' and priceType eq 'Consumption'", "currencyCode": "USD"}
    items = []
    visited = set()
    while url:
        if url in visited or urlparse(url).scheme != "https" or urlparse(url).netloc != "prices.azure.com":
            raise ValueError("Invalid Azure pagination link")
        visited.add(url)
        data = await _get_json(
            session, url, params=params, label="Azure pricing", timeout_seconds=20, attempts=AZURE_ATTEMPTS,
            backoff_base=AZURE_BACKOFF_SECONDS, max_wait=AZURE_MAX_WAIT,
            retry_after_headers=("Retry-After", "x-ms-ratelimit-retailprices-retry-after"),
        )
        items.extend(data.get("Items", []))
        url = data.get("NextPageLink")
        params = None
    return items


async def scrape_azure(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    records: list[RateRecord] = []
    failed: list[str] = []  # per-SKU errors; a total failure is propagated as a provider error
    for sku in AZURE_GPU_SKUS:
        try:
            for item in await _azure_items(session, sku):
                region = item.get("armRegionName", "")
                price = item.get("retailPrice")
                meter = item.get("meterName", "")
                if not region or price is None:
                    continue
                ended = item.get("effectiveEndDate")
                starts = item.get("effectiveStartDate")
                now = datetime.now(UTC)
                if ((ended and datetime.fromisoformat(ended) <= now)
                        or (starts and datetime.fromisoformat(starts) > now)
                        or item.get("isPrimaryMeterRegion") is False):
                    continue

                # Azure returns both Linux and Windows meters for the same SKU;
                # since records key on (system_id, region), a Windows entry would
                # overwrite the Linux price. GPU sizing is Linux-only, so skip
                # Windows variants (they carry a licence premium anyway).
                if "windows" in item.get("productName", "").lower():
                    continue

                system_id = _map_gpu_name(sku, mapping)
                if not system_id:
                    continue

                gpus_per_instance = AZURE_GPUS_PER_INSTANCE.get(sku)
                if not gpus_per_instance:
                    logger.warning("Azure: GPU count is unknown for %s; skipping rate", sku)
                    continue
                meter_lower = meter.lower()
                is_spot = "spot" in meter_lower or "low priority" in meter_lower
                per_gpu_price = float(price) / gpus_per_instance
                records.append({
                    "system_id": system_id,
                    "provider_region": f"azure.{region}",
                    "on_demand": None if is_spot else round(per_gpu_price, 6),
                    "spot_median": round(per_gpu_price, 6) if is_spot else None,
                    "rate_basis": "gpu_hour",
                    "gpus_per_instance": gpus_per_instance,
                    "instance_name": sku,
                    "instance_hourly_cost": float(price),
                    "source_url": AZURE_API,
                    "effective_at": item.get("effectiveStartDate"),
                    "currency": item.get("currencyCode", "USD"),
                    "unit": item.get("unitOfMeasure", "1 Hour"),
                })
        except Exception as e:
            logger.error("Azure scrape failed for %s: %s", sku, e)
            failed.append(sku)

    # Tolerate partial failures, but propagate a complete failure so
    # scrape_all_cloud_rates records the provider as errored rather than as a
    # successful empty scrape — matching the raise-on-failure contract used by
    # scrape_aws and scrape_vastai.
    if len(failed) == len(AZURE_GPU_SKUS):
        raise RuntimeError(f"Azure scrape failed for all {len(failed)} SKU(s)")
    if failed:
        logger.warning("Azure: collection is partial, %d of %d SKU(s) failed after retries (%s)",
                       len(failed), len(AZURE_GPU_SKUS), ", ".join(failed))
        for record in records:
            record["collection_partial"] = True

    logger.info("Azure: %d rate records", len(records))
    return records


# ── AWS (public Price List bulk JSON, on-demand) ──────────────────────────────
#
# Credential-free: the Price List bulk API is public. The per-region EC2 offer
# file is large (hundreds of MB), so we (a) fetch only the regions in
# AWS_PRICING_REGIONS and (b) stream-parse with ijson, keeping only the SKUs for
# GPU instance types we care about. On-demand only — spot needs an AWS account
# (DescribeSpotPriceHistory), which is a deliberate follow-up.

AWS_PRICING_HOST = "https://pricing.us-east-1.amazonaws.com"
AWS_REGION_INDEX = f"{AWS_PRICING_HOST}/offers/v1.0/aws/AmazonEC2/current/region_index.json"
# Default to the two regions where our GPU instance types are most available;
# override with a comma-separated AWS_PRICING_REGIONS.
AWS_PRICING_REGIONS = [
    r.strip() for r in os.environ.get("AWS_PRICING_REGIONS", "us-east-1,us-west-2").split(",") if r.strip()
]
AWS_GPUS_PER_INSTANCE = {
    "p4d.24xlarge": 8,
    "p4de.24xlarge": 8,
    "p5.48xlarge": 8,
    "p5e.48xlarge": 8,
    "p5en.48xlarge": 8,
    "g6e.xlarge": 1,
    "g6e.12xlarge": 4,
    "g6e.48xlarge": 8,
}


def _aws_gpu_instance_types(mapping: dict[str, str]) -> set[str]:
    """AWS instance types from the GPU id-mapping (e.g. p5.48xlarge)."""
    return {name for name in mapping if "xlarge" in name.lower()}


async def _aws_region_file_urls(session: aiohttp.ClientSession) -> dict[str, str]:
    async with session.get(AWS_REGION_INDEX, timeout=aiohttp.ClientTimeout(total=60)) as resp:
        if resp.status != 200:
            raise RuntimeError(f"AWS region index returned {resp.status}")
        # AWS serves the Price List JSON as application/octet-stream, which
        # aiohttp's .json() rejects by default ("unexpected mimetype"); the
        # body is valid JSON, so skip the content-type guard.
        index = await resp.json(content_type=None)
    regions = index.get("regions", {})
    return {code: AWS_PRICING_HOST + meta["currentVersionUrl"] for code, meta in regions.items()}


async def _aws_scrape_region(
    session: aiohttp.ClientSession, region: str, url: str, want_types: set[str], mapping: dict[str, str],
) -> list[RateRecord]:
    """Stream a region's EC2 offer file and extract on-demand GPU instance prices.

    The offer file lists `products.<sku>.attributes` (products first) then
    `terms.OnDemand.<sku>...pricePerUnit.USD`. We accumulate one product's
    attributes at a time (they arrive contiguously), keep the SKUs that match a
    GPU instance type + standard Linux/Shared/Used/NA terms, then pick up their
    on-demand USD/hr in the same single pass.

    NOTE: the OnDemand term/rate keys are *composite and contain dots* — e.g.
    `terms.OnDemand.<sku>.<sku>.<offerTermCode>.priceDimensions.<sku>.<offerTermCode>.<rateCode>.pricePerUnit.USD`
    — so the USD leaf's dotted prefix has a variable component count and cannot
    be matched by a fixed `len(parts)`/positional check. The SKU token itself
    never contains a dot, so we take it as the third path component and match the
    USD leaf by suffix instead.
    """
    matched_skus: dict[str, str] = {}  # sku -> instance_type
    dimensions: dict[tuple[str, str], dict[str, str]] = {}
    effective_dates: dict[str, str] = {}
    records: list[RateRecord] = []
    cur_sku: str | None = None
    cur_attrs: dict[str, str] = {}

    def finalize(sku: str | None, attrs: dict[str, str]) -> None:
        if not sku:
            return
        if (
            attrs.get("instanceType") in want_types
            and attrs.get("tenancy") == "Shared"
            and attrs.get("operatingSystem") == "Linux"
            and attrs.get("capacitystatus") == "Used"
            and attrs.get("preInstalledSw") == "NA"
        ):
            matched_skus[sku] = attrs["instanceType"]

    async with session.get(url, timeout=aiohttp.ClientTimeout(total=600)) as resp:
        if resp.status != 200:
            raise RuntimeError(f"AWS offer file for {region} returned {resp.status}")
        async for prefix, event, value in ijson.parse_async(resp.content):
            if prefix.startswith("products."):
                parts = prefix.split(".")
                sku = parts[1] if len(parts) > 1 else None
                if sku != cur_sku:
                    finalize(cur_sku, cur_attrs)
                    cur_sku, cur_attrs = sku, {}
                if len(parts) == 4 and parts[2] == "attributes" and event == "string":
                    cur_attrs[parts[3]] = value
            elif prefix.startswith("terms.OnDemand."):
                if cur_sku is not None:
                    finalize(cur_sku, cur_attrs)
                    cur_sku, cur_attrs = None, {}
                sku = prefix.split(".", 3)[2]
                if sku not in matched_skus or event != "string":
                    continue
                if prefix.endswith(".effectiveDate"):
                    effective_dates[sku] = value
                if ".priceDimensions." not in prefix:
                    continue
                if prefix.endswith(".pricePerUnit.USD"):
                    key = (sku, prefix.removesuffix(".pricePerUnit.USD"))
                    dimensions.setdefault(key, {})["usd"] = value
                elif prefix.endswith(".unit"):
                    key = (sku, prefix.removesuffix(".unit"))
                    dimensions.setdefault(key, {})["unit"] = value
    # Wait until a dimension is complete: JSON key order is not guaranteed,
    # and an hourly GPU instance must not be priced from a non-hourly meter.
    for (sku, _dimension), price in dimensions.items():
        if price.get("unit") != "Hrs":
            continue
        try:
            usd = float(price["usd"])
        except (KeyError, TypeError, ValueError):
            continue
        instance_type = matched_skus[sku]
        system_id = _map_gpu_name(instance_type, mapping)
        gpus_per_instance = AWS_GPUS_PER_INSTANCE.get(instance_type)
        if not system_id or not gpus_per_instance or usd <= 0:
            continue
        records.append({
            "system_id": system_id, "provider_region": f"aws.{region}",
            "on_demand": round(usd / gpus_per_instance, 6), "spot_median": None,
            "rate_basis": "gpu_hour", "gpus_per_instance": gpus_per_instance,
            "instance_name": instance_type, "instance_hourly_cost": usd,
            "source_url": url, "effective_at": effective_dates.get(sku),
            "currency": "USD", "unit": "Hrs",
        })
    return records


async def scrape_aws(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    want_types = _aws_gpu_instance_types(mapping)
    if not want_types:
        logger.info("AWS: no GPU instance types in the id-mapping; nothing to scrape")
        return []
    region_urls = await _aws_region_file_urls(session)
    records: list[RateRecord] = []
    partial = False
    for region in AWS_PRICING_REGIONS:
        url = region_urls.get(region)
        if not url:
            logger.warning("AWS: no offer file URL for region %s", region)
            partial = True
            continue
        region_records = await _aws_scrape_region(session, region, url, want_types, mapping)
        records.extend(region_records)
        logger.info("AWS %s: %d GPU rate records", region, len(region_records))
    # We map real, widely-available instance types (p4d/p5), so a completely
    # empty result means the parse silently matched nothing — almost certainly a
    # Price List schema change. Propagate it as an error (matching Azure's
    # raise-on-total-failure contract) so /health surfaces it instead of
    # recording a misleading "fresh" success with no data.
    if not records:
        raise RuntimeError(
            f"AWS scrape produced no rate records for {len(want_types)} GPU instance "
            f"type(s) across region(s) {AWS_PRICING_REGIONS}; the Price List schema may "
            "have changed"
        )
    logger.info("AWS: %d rate records across %d region(s)", len(records), len(AWS_PRICING_REGIONS))
    if partial:
        for record in records:
            record["collection_partial"] = True
    return records


# ── Vast.ai (public marketplace API) ──────────────────────────────────────────
#
# Credential-free. Vast is a GPU marketplace, so prices vary per offer; we take
# the median per-GPU $/hr across current rentable offers and record it as a
# spot-style rate. NOTE: the response schema below is best-effort and should be
# validated against the live API.

VASTAI_URL = "https://console.vast.ai/api/v0/bundles/"


async def scrape_vastai(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    import json as _json

    query = {"rentable": {"eq": True}, "rented": {"eq": False}}
    params = {"q": _json.dumps(query)}
    async with session.get(VASTAI_URL, params=params, timeout=aiohttp.ClientTimeout(total=60)) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Vast.ai returned {resp.status}")
        data = await resp.json()

    # Group per-GPU $/hr by system so we can report a stable median.
    per_system: dict[str, list[float]] = {}
    for offer in data.get("offers", []):
        gpu_name = offer.get("gpu_name")
        num_gpus = offer.get("num_gpus") or 0
        dph_total = offer.get("dph_total")
        if not gpu_name or not num_gpus or dph_total is None:
            continue
        system_id = _map_gpu_name(gpu_name, mapping)
        if not system_id:
            continue
        try:
            per_gpu = float(dph_total) / int(num_gpus)
        except (TypeError, ValueError, ZeroDivisionError):
            continue
        if per_gpu > 0:
            per_system.setdefault(system_id, []).append(per_gpu)

    records: list[RateRecord] = []
    for system_id, prices in per_system.items():
        records.append({
            "system_id": system_id,
            "provider_region": "vastai.marketplace",
            "on_demand": None,
            "spot_median": round(statistics.median(prices), 4),
            "rate_basis": "gpu_hour",
            "gpus_per_instance": 1,
        })
    logger.info("Vast.ai: %d systems priced from %d offers", len(records), len(data.get("offers", [])))
    return records


# ── Key-gated providers ───────────────────────────────────────────────────────
#
# These are only invoked when their API key is set (see _SCRAPERS / active_scrapers),
# so they don't pollute /health when unconfigured. Their auth is wired via the
# named env var, but the response parsing is UNVERIFIED against the live APIs, so
# each raises NotImplementedError until it has been implemented and validated with
# a real key — that surfaces in /health as an error rather than emitting wrong
# prices.


async def scrape_runpod(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    """RunPod GPU pricing via the public GraphQL API.

    Auth is wired via RUNPOD_API_KEY; GraphQL response→system parsing is
    UNVERIFIED. Raises until implemented and tested.
    """
    os.environ["RUNPOD_API_KEY"]  # presence already gated; kept explicit
    raise NotImplementedError("RunPod GraphQL response parsing not yet implemented")


async def scrape_lambda(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    """Lambda Labs on-demand pricing via the Cloud API.

    Auth is wired via LAMBDA_API_KEY; instance-type response→system parsing is
    UNVERIFIED. Raises until implemented and tested.
    """
    os.environ["LAMBDA_API_KEY"]  # presence already gated; kept explicit
    raise NotImplementedError("Lambda Labs response parsing not yet implemented")


async def scrape_gcp(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    """Complete, validated A2 Ultra component prices; other families are not guessed."""
    from .offer_collectors import scrape_gcp_offers

    data = await scrape_gcp_offers(session)
    return [{
        "system_id": offer["system_id"], "provider_region": offer["provider_region"],
        "on_demand": offer["hourly_cost"] / offer["gpu_count"], "spot_median": None,
        "rate_basis": "gpu_hour", "gpus_per_instance": offer["gpu_count"],
        "instance_name": offer["instance_name"], "instance_hourly_cost": offer["hourly_cost"],
        "source_url": offer["source"]["url"], "effective_at": offer["source"]["effective_at"],
        "currency": "USD", "unit": "Hrs",
    } for offer in data["offers"]]


async def scrape_scaleway(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    """Scaleway GPU instance pricing.

    Auth is wired via SCALEWAY_SECRET_KEY; product-catalog→system parsing is
    UNVERIFIED. Raises until implemented and tested.
    """
    os.environ["SCALEWAY_SECRET_KEY"]
    raise NotImplementedError("Scaleway product-catalog parsing not yet implemented")


# ── IBM Cloud (public Global Catalog pricing) ─────────────────────────────────
#
# Credential-free: the Global Catalog and its pricing documents are public. Each
# GPU profile has a pricing plan whose child deployments are one per region, and
# each deployment's pricing lists hourly meters. The whole-instance on-demand and
# spot meters are named after the profile. Only profiles listed here are
# collected: their GPU identity and count are reviewed, never inferred from the
# profile name, and each collection checks them against the profile's own
# catalogue metadata. Profiles whose accelerator has no simulated system
# (Gaudi 3) are deliberately absent rather than approximated.

IBMCLOUD_CATALOG_URL = "https://globalcatalog.cloud.ibm.com/api/v1"
IBMCLOUD_PROFILES = {  # profile: (catalogue gpu_model, GPUs per instance)
    "gx3-16x80x1l4": ("L4", 1),
    "gx3-32x160x2l4": ("L4", 2),
    "gx3-64x320x4l4": ("L4", 4),
    "gx3-24x120x1l40s": ("L40S", 1),
    "gx3-48x240x2l40s": ("L40S", 2),
    "gx3d-24x120x1a100p": ("A100", 1),
    "gx3d-48x240x2a100p": ("A100", 2),
    "gx3d-160x1792x8h100": ("H100", 8),
    "gx3d-160x1792x8h200": ("H200", 8),
}
IBMCLOUD_HEADERS = {"User-Agent": "configiq-aicostings", "Accept": "application/json"}
IBMCLOUD_CONCURRENCY = 6
IBMCLOUD_ATTEMPTS = 3
IBMCLOUD_MAX_WAIT = 30  # seconds


async def _all_or_cancel(coroutines) -> list:
    """Gather results, cancelling the siblings of the first failure."""
    tasks = [asyncio.ensure_future(coroutine) for coroutine in coroutines]
    try:
        return await asyncio.gather(*tasks)
    except BaseException:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


async def _ibmcloud_get(session: aiohttp.ClientSession, gate: asyncio.Semaphore, path: str) -> Any | None:
    """GET a catalog document; None when the catalog has no such document."""
    return await _get_json(
        session, f"{IBMCLOUD_CATALOG_URL}/{path}", label="IBM Cloud catalog", headers=IBMCLOUD_HEADERS, gate=gate,
        timeout_seconds=30, allow_redirects=False, attempts=IBMCLOUD_ATTEMPTS, backoff_base=2,
        max_wait=IBMCLOUD_MAX_WAIT, not_found_ok=True,
    )


def _require_ibmcloud_window(profile: str, what: str, item: dict, now: datetime) -> None:
    """Fail unless `item` carries an effective window that contains `now`."""
    window = [item.get(key) for key in ("effective_from", "effective_until")]
    if not all(isinstance(value, str) for value in window):
        raise ValueError(f"IBM Cloud {what} for {profile} has no effective window")
    if not datetime.fromisoformat(window[0]) <= now <= datetime.fromisoformat(window[1]):
        raise ValueError(f"IBM Cloud {what} for {profile} is outside its effective window")


def parse_ibmcloud_pricing(profile: str, pricing: dict, now: datetime) -> dict[str, float]:
    """Whole-instance USD per hour by rate kind from one deployment's pricing.

    On-demand is required. Spot is returned only when the profile has a spot
    meter. A missing, tiered, non-USD or non-hourly meter is ambiguous and fails
    rather than being priced, as does a price list or selected meter outside its
    effective window.
    """
    if pricing.get("metrics") is None or not isinstance(pricing["metrics"], list):
        raise ValueError(f"IBM Cloud pricing for {profile} has an unexpected shape")
    _require_ibmcloud_window(profile, "price list", pricing, now)
    meters = {"on_demand": f"part-is.instance-hours-{profile}", "spot": f"part-is.spot-{profile}"}
    rates: dict[str, float] = {}
    for kind, metric_id in meters.items():
        matches = [metric for metric in pricing["metrics"] if metric.get("metric_id") == metric_id]
        if not matches and kind == "spot":
            continue
        if len(matches) != 1:
            raise ValueError(f"IBM Cloud pricing for {profile} has no unambiguous {kind} meter")
        metric = matches[0]
        _require_ibmcloud_window(profile, f"{kind} meter", metric, now)
        usd = [amount for amount in metric.get("amounts", [])
               if amount.get("country") == "USA" and amount.get("currency") == "USD"]
        tiers = usd[0].get("prices", []) if len(usd) == 1 else []
        if (metric.get("charge_unit") != "Instance-Hour" or metric.get("charge_unit_quantity") != 1
                or len(tiers) != 1 or tiers[0].get("quantity_tier") != 1):
            raise ValueError(f"IBM Cloud {kind} meter for {profile} is not a single USD instance-hour price")
        price = tiers[0].get("price")
        if isinstance(price, bool) or not isinstance(price, int | float) or price <= 0:
            raise ValueError(f"IBM Cloud {kind} meter for {profile} has no positive price")
        rates[kind] = float(price)
    return rates


async def _ibmcloud_profile_records(
    session: aiohttp.ClientSession, gate: asyncio.Semaphore, profile: str, mapping: dict[str, str], now: datetime,
) -> list[RateRecord]:
    system_id = _map_gpu_name(profile, mapping)
    if not system_id:
        raise ValueError(f"IBM Cloud profile {profile} has no GPU system mapping")
    model, gpus = IBMCLOUD_PROFILES[profile]
    metadata = await _ibmcloud_get(session, gate, f"{profile}?include=metadata.other&languages=%2A")
    if metadata is None:
        logger.warning("IBM Cloud: %s is no longer in the catalogue; skipping", profile)
        return []
    try:
        config = metadata["metadata"]["other"]["profile"]["default_config"]
    except (KeyError, TypeError):
        raise ValueError(f"IBM Cloud profile {profile} has no catalogue configuration") from None
    if config.get("gpu_model") != model or config.get("gpu_count") != gpus:
        raise ValueError(f"IBM Cloud profile {profile} no longer matches the reviewed {model} x{gpus}")
    # A pricing plan can carry regions the profile is not offered in, so the
    # profile's own geography decides where a price is published.
    offered = metadata.get("geo_tags")
    if not isinstance(offered, list) or not offered or not all(isinstance(region, str) for region in offered):
        raise ValueError(f"IBM Cloud profile {profile} lists no regions")
    summary = await _ibmcloud_get(session, gate, f"{profile}/pricing")
    plan_id = ((summary or {}).get("starting_price") or {}).get("plan_id")
    if not plan_id:
        logger.warning("IBM Cloud: %s has no pricing plan; skipping", profile)
        return []
    deployments: list[dict] = []
    while True:
        page = await _ibmcloud_get(session, gate, f"{plan_id}/%2A?_limit=100&_offset={len(deployments)}")
        resources = page.get("resources") if isinstance(page, dict) else None
        if resources is None or not isinstance(resources, list):
            raise ValueError(f"IBM Cloud plan for {profile} returned an invalid deployment page")
        deployments.extend(resources)
        if not resources or len(deployments) >= page.get("count", 0):
            break
    regions: dict[str, list[dict]] = {}
    for deployment in deployments:
        geo = deployment.get("geo_tags") or []
        if (deployment.get("kind") == "deployment" and not deployment.get("disabled")
                and len(geo) == 1 and geo[0] in offered):
            regions.setdefault(geo[0], []).append(deployment)

    async def region_records(region: str, candidates: list[dict]) -> list[RateRecord]:
        # The catalog can hold several identically named deployments for one
        # region. They are one price only when they agree exactly.
        priced = []
        for deployment in sorted(candidates, key=lambda item: item["id"]):
            pricing = await _ibmcloud_get(session, gate, f"{deployment['id']}/pricing")
            if pricing is not None:  # Not priced in this region, so not offered there.
                priced.append((deployment, pricing, parse_ibmcloud_pricing(profile, pricing, now)))
        if not priced:
            return []
        deployment, pricing, rates = priced[0]
        if any(other_rates != rates for _, _, other_rates in priced):
            raise ValueError(f"IBM Cloud plan for {profile} has conflicting prices in {region}")
        records = []
        for kind, hourly in rates.items():
            per_gpu = round(hourly / gpus, 6)
            records.append({
                "system_id": system_id, "provider_region": f"ibmcloud.{region}",
                "on_demand": per_gpu if kind == "on_demand" else None,
                "spot_median": per_gpu if kind == "spot" else None,
                "rate_basis": "gpu_hour", "gpus_per_instance": gpus,
                "instance_name": profile, "instance_hourly_cost": hourly,
                "source_url": f"{IBMCLOUD_CATALOG_URL}/{deployment['id']}/pricing",
                "effective_at": pricing["effective_from"],
                "currency": "USD", "unit": "Hrs",  # the meter unit was checked to be one instance-hour
            })
        return records

    results = await _all_or_cancel(region_records(region, candidates) for region, candidates in regions.items())
    return [record for records in results for record in records]


async def scrape_ibmcloud(session: aiohttp.ClientSession, mapping: dict[str, str]) -> list[RateRecord]:
    """IBM Cloud GPU instance prices from the public Global Catalog (no key)."""
    gate = asyncio.Semaphore(IBMCLOUD_CONCURRENCY)
    now = datetime.now(UTC)
    results = await _all_or_cancel(
        _ibmcloud_profile_records(session, gate, profile, mapping, now) for profile in IBMCLOUD_PROFILES
    )
    records = [record for profile_records in results for record in profile_records]
    if not records:
        raise RuntimeError("IBM Cloud scrape produced no rate records; the catalog schema may have changed")
    logger.info("IBM Cloud: %d rate records across %d profile(s)", len(records), len(IBMCLOUD_PROFILES))
    return records


# Scraper registry. `env` is the API key required to activate the provider (None
# = credential-free, always active). active_scrapers() filters to the ones whose
# key is present so /health only ever reports providers actually being scraped.
_SCRAPERS: list[tuple[str, Any, str | None]] = [
    ("azure", scrape_azure, None),
    ("aws", scrape_aws, None),
    ("vastai", scrape_vastai, None),
    ("runpod", scrape_runpod, "RUNPOD_API_KEY"),
    ("lambda", scrape_lambda, "LAMBDA_API_KEY"),
    ("gcp", scrape_gcp, "GCP_BILLING_API_KEY"),
    ("scaleway", scrape_scaleway, "SCALEWAY_SECRET_KEY"),
    ("ibmcloud", scrape_ibmcloud, None),
]


def active_scrapers() -> list[tuple[str, Any]]:
    """Credential-free scrapers plus any key-gated ones whose key is set."""
    active: list[tuple[str, Any]] = []
    for name, fn, env in _SCRAPERS:
        if env is None or os.environ.get(env):
            active.append((name, fn))
        else:
            logger.info("Skipping %s scraper: %s not set", name, env)
    return active


# Back-compat alias for callers/tests that referenced the old registry.
ALL_SCRAPERS = [(name, fn) for name, fn, _ in _SCRAPERS]


def _merge_records(records: list[RateRecord]) -> dict[str, dict[str, dict[str, Any]]]:
    """Merge rate records into per-system, per-provider.region structure."""
    systems: dict[str, dict[str, dict[str, Any]]] = {}

    for rec in records:
        sid = rec["system_id"]
        pr = rec["provider_region"]
        if sid not in systems:
            systems[sid] = {}
        if pr not in systems[sid]:
            systems[sid][pr] = {
                "on_demand": None,
                "spot_median": None,
                "rate_basis": rec.get("rate_basis"),
                "gpus_per_instance": rec.get("gpus_per_instance"),
            }

        if rec.get("on_demand") is not None:
            current = systems[sid][pr]["on_demand"]
            if current is None or rec["on_demand"] < current:
                systems[sid][pr]["on_demand"] = rec["on_demand"]
                systems[sid][pr]["rate_basis"] = rec.get("rate_basis")
                systems[sid][pr]["gpus_per_instance"] = rec.get("gpus_per_instance")
        if rec.get("spot_median") is not None:
            current = systems[sid][pr]["spot_median"]
            systems[sid][pr]["spot_median"] = min(rec["spot_median"], current) if current is not None else rec["spot_median"]
        if systems[sid][pr].get("rate_basis") is None:
            systems[sid][pr]["rate_basis"] = rec.get("rate_basis")
        if systems[sid][pr].get("gpus_per_instance") is None:
            systems[sid][pr]["gpus_per_instance"] = rec.get("gpus_per_instance")

    return systems


ProviderResult = tuple[str, list[RateRecord] | Exception]

# Providers whose raw records also publish a complete-offer snapshot.
OFFER_PROVIDERS = frozenset({"aws", "azure", "gcp", "ibmcloud"})


async def scrape_all_cloud_rates(
    session: aiohttp.ClientSession,
    *, publish_offers: Callable[[str, list[RateRecord]], None] | None = None,
) -> tuple[dict[str, dict[str, dict[str, Any]]], dict[str, Exception | None]]:
    """Scrape all cloud providers concurrently.

    Returns:
        merged: per-system, per-provider.region rate data
        errors: mapping of provider name → Exception (or None if successful)
    """
    mapping = load_gpu_id_mapping()
    scrapers = active_scrapers()
    async def collect(name, scraper):
        try:
            records = await scraper(session, mapping)
            if publish_offers is not None and name in OFFER_PROVIDERS:
                publish_offers(name, records)
            return records
        except Exception as error:
            return error

    # Publish each complete provider independently. A slow AWS download must
    # not delay a ready Azure snapshot; legacy aggregation still waits for all.
    tasks = [collect(name, scraper) for name, scraper in scrapers]
    results = await asyncio.gather(*tasks, return_exceptions=True)

    all_records: list[RateRecord] = []
    errors: dict[str, Exception | None] = {}

    for (name, _), result in zip(scrapers, results):
        if isinstance(result, Exception):
            logger.error("Scraper %s failed: %s", name, result)
            errors[name] = result
        else:
            errors[name] = None
            all_records.extend(result)

    merged = _merge_records(all_records)
    logger.info("Cloud rates: %d systems with pricing, %d provider errors",
                len(merged), sum(1 for e in errors.values() if e is not None))
    return merged, errors
