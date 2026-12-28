# SPDX-License-Identifier: Apache-2.0

"""aicostings REST API.

GPU and LLM pricing API for AI infrastructure cost modelling.
See /openapi.json for the full API specification.
"""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any

import aiohttp
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger
from configiq.systems import load_device_names_from_perf_data, supported_systems
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .offers import OffersResponse, assemble_offers, load_curated_offers
from .scrape_mode import scrape_mode
from .scrapers.cloud_rates import OFFER_PROVIDERS, scrape_all_cloud_rates
from .scrapers.hardware_costs import load_hardware_costs
from .scrapers.models import (
    LITELLM_URL,
    OPENROUTER_URL,
    curated_catalog,
    scrape_all_models,
)
from .scrapers.offer_collectors import IncompleteCollection, scrape_coreweave_offers, snapshot_from_rates
from .valkey import ValkeyStore

# Optional observability + MCP, provided by the shared configiq package
# (configiq[otel,mcp]). Kept out of the base install/container because otel
# tracing opens an OTLP exporter eagerly at import; every use is guarded so the
# app runs unchanged when the extras are absent.
try:
    from configiq import observability
    _OBS = True
except ImportError:
    _OBS = False

try:
    from configiq import mcp as mcp_support
    _MCP = True
except ImportError:
    _MCP = False

logger = logging.getLogger(__name__)

store = ValkeyStore()

# GPU vendor display names, keyed by system id, loaded once at startup from the
# aisim SDK (the same source the aisimulators API uses) so the two
# services never drift. Falls back to the system id when a name is unavailable.
_DEVICE_DISPLAY_NAMES: dict[str, str] = {}

# The system ids the image's hardware seed currently covers, refreshed on each
# load. Curated mode serves that seed alone, so an entry for a system a newer
# image no longer seeds is left over from an earlier mode and cannot be
# refreshed here.
_SEEDED_HARDWARE_IDS: set[str] = set()


# ── Domain metrics (scrape health) ────────────────────────────────────────────
#
# aicostings is a scheduled scraper/cache, so the signals that matter most are
# per-source scrape health and freshness, not just request throughput. These
# instruments are created after observability is enabled; record_scrape() no-ops
# until then, so the scrape jobs can call it unconditionally.
_scrape_total = None
_scrape_duration_seconds = None
_scrape_records = None


def _init_scrape_metrics() -> None:
    global _scrape_total, _scrape_duration_seconds, _scrape_records
    meter = observability.get_meter("aicostings.scrape")
    _scrape_total = meter.create_counter(
        name="costings.scrape.total",
        description="Total scrape attempts, labelled by source and result",
        unit="1",
    )
    _scrape_duration_seconds = meter.create_histogram(
        name="costings.scrape.duration",
        description="Scrape duration per source",
        unit="s",
    )
    _scrape_records = meter.create_counter(
        name="costings.scrape.records",
        description="Records stored per successful scrape, labelled by source",
        unit="1",
    )


def record_scrape(source: str, result: str, duration: float, records: int = 0) -> None:
    """Record the outcome of a scrape job (no-op until metrics are initialized)."""
    if not _scrape_total:
        return
    _scrape_total.add(1, {"source": source, "result": result})
    _scrape_duration_seconds.record(duration, {"source": source})
    if result == "success" and records:
        _scrape_records.add(records, {"source": source})


# ── Scrape jobs ───────────────────────────────────────────────────────────────


async def job_scrape_models() -> None:
    logger.info("Scraping hosted model pricing (OpenRouter + LiteLLM)...")
    start = time.monotonic()
    async with aiohttp.ClientSession() as session:
        catalogs, source_errors = await scrape_all_models(session)
    # Store each source's catalog separately (openrouter/litellm/merged) so the
    # /models endpoint can serve one feed or the merged view. Skip empties so a
    # failed source doesn't clobber its last-good data.
    for source, catalog in catalogs.items():
        if catalog:
            store.set_models(catalog, source=source)
    for source, error in source_errors.items():
        if error is None:
            store.mark_scrape(source)
        else:
            store.set_scrape_error(source, str(error))
    merged = catalogs.get("merged", [])
    error_count = sum(1 for e in source_errors.values() if e is not None)
    logger.info("Stored %d models (%d source errors)", len(merged), error_count)
    # Partial data is still useful, so "success" means we stored something.
    record_scrape("models", "success" if merged else "error",
                  time.monotonic() - start, records=len(merged))


async def job_load_curated_models() -> None:
    """Serve the bundled overrides as the merged catalogue, with no feed fetch.

    Only a deployment in curated mode runs this: its live feeds are out of
    reach by design, so the overrides are the whole catalogue. Whatever a
    previous mode left in the store is replaced rather than patched — a live
    merged catalogue or a single feed is not this mode's data, and serving it
    would outlive the mode that collected it. An empty override set is recorded
    as a reason rather than a fresh success — the reason /models has no rows is
    then the missing file, not a scrape that never ran.
    """
    logger.info("Loading curated model pricing (no live feeds)...")
    start = time.monotonic()
    # Drop whatever an earlier mode left before doing any work, so a bundled
    # catalogue that cannot be read leaves /models empty with a reason rather
    # than the live data this mode cannot refresh.
    for source in ("openrouter", "litellm", "merged"):
        store.delete_models(source)
    try:
        models = curated_catalog()
    except Exception as error:
        store.set_scrape_error(
            "models.curated",
            f"Bundled catalogue failed to load ({type(error).__name__}).",
        )
        raise
    if models:
        store.set_models(models, source="merged")
        store.mark_scrape("models.curated")
    else:
        store.set_scrape_error(
            "models.curated",
            "No curated model prices are bundled: supply model-catalogue.yaml or "
            "enable the live pricing feeds.",
        )
    logger.info("Loaded %d curated models", len(models))
    record_scrape("models.curated", "success" if models else "error",
                  time.monotonic() - start, records=len(models))


async def job_scrape_cloud_rates() -> None:
    logger.info("Scraping cloud GPU rates...")
    start = time.monotonic()
    def publish_offers(provider, records):
        try:
            store.set_offer_snapshot(provider, snapshot_from_rates(provider, records))
            store.mark_scrape(f"offers.{provider}")
        except Exception as error:
            # Do not let a new view break the existing aggregate-price job.
            # Exception messages from authenticated clients can contain URLs
            # with credentials; expose only a safe type, never the raw text.
            message = ("Incomplete collection; retaining the last complete snapshot."
                       if isinstance(error, IncompleteCollection)
                       else f"Offer validation failed ({type(error).__name__}).")
            store.set_scrape_error(f"offers.{provider}", message)
    async with aiohttp.ClientSession() as session:
        async def refresh_coreweave():
            try:
                store.set_offer_snapshot("coreweave", await scrape_coreweave_offers(session))
                store.mark_scrape("offers.coreweave")
            except Exception as error:
                store.set_scrape_error("offers.coreweave", f"Collection failed ({type(error).__name__}); check provider markup.")

        coreweave = asyncio.create_task(refresh_coreweave())
        try:
            rates_by_system, provider_errors = await scrape_all_cloud_rates(session, publish_offers=publish_offers)
            await coreweave
        finally:
            if not coreweave.done():
                coreweave.cancel()
                await asyncio.gather(coreweave, return_exceptions=True)
    for system_id, rates in rates_by_system.items():
        store.set_cloud_rates(system_id, {
            "cloud_rates": rates,
            "rates_updated_at": datetime.now(UTC).isoformat(),
            "rates_stale": False,
        })
    for provider, error in provider_errors.items():
        source_key = f"cloud.{provider}"
        if error is None:
            store.mark_scrape(source_key)
        else:
            store.set_scrape_error(source_key, str(error))
            if provider in OFFER_PROVIDERS:
                store.set_scrape_error(f"offers.{provider}", f"Collection failed ({type(error).__name__}).")
    error_count = sum(1 for e in provider_errors.values() if e is not None)
    logger.info("Stored cloud rates for %d systems (%d provider errors)",
                len(rates_by_system), error_count)
    record_scrape("cloud_rates", "success" if rates_by_system else "error",
                  time.monotonic() - start, records=len(rates_by_system))


async def job_load_hardware_costs() -> None:
    logger.info("Loading hardware costs from seed data...")
    start = time.monotonic()
    costs = load_hardware_costs()
    global _SEEDED_HARDWARE_IDS
    _SEEDED_HARDWARE_IDS = set(costs)
    try:
        curated = load_curated_offers()
        store.set_curated_offers(curated.model_dump(mode="json"))
        store.mark_scrape("offers.curated")
    except Exception as error:
        store.set_scrape_error("offers.curated", f"Catalogue validation failed ({type(error).__name__}).")
    for system_id, cost in costs.items():
        store.set_hardware_cost(system_id, {
            **cost,
            "hardware_updated_at": datetime.now(UTC).isoformat(),
        })
    # Hardware costs are loaded from seed data rather than scraped, but still
    # record a freshness timestamp so /health reports the source (and flags it
    # stale if the 7-day reload ever stops running).
    if costs:
        store.mark_scrape("hardware_costs")
    else:
        store.set_scrape_error("hardware_costs", "no hardware cost seed data found")
    logger.info("Loaded hardware costs for %d systems", len(costs))
    record_scrape("hardware_costs", "success" if costs else "error",
                  time.monotonic() - start, records=len(costs))


# ── Lifespan ──────────────────────────────────────────────────────────────────


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Resolve the mode before anything else: an unrecognised value must stop the
    # process rather than fall back to scraping feeds this install cannot reach
    # (or must not contact).
    mode = scrape_mode()
    store.connect()

    # Load GPU display names from the aisim SDK once at startup.
    global _DEVICE_DISPLAY_NAMES
    _DEVICE_DISPLAY_NAMES = load_device_names_from_perf_data()

    scheduler = AsyncIOScheduler()
    initial_refresh: asyncio.Task | None = None

    if mode == "all":
        # Local validation is fast; provider I/O is not. Serve the existing cache
        # and explicitly curated estimates while public catalogues refresh, rather
        # than blocking every endpoint behind an AWS bulk download (up to 600s).
        try:
            await job_load_hardware_costs()
        except Exception as e:
            logger.error("Startup load_hardware_costs failed: %s", e)

        async def refresh_providers():
            results = await asyncio.gather(job_scrape_models(), job_scrape_cloud_rates(), return_exceptions=True)
            for name, result in zip(("models", "cloud_rates"), results):
                if isinstance(result, Exception):
                    logger.error("Startup %s refresh failed (%s)", name, type(result).__name__)

        initial_refresh = asyncio.create_task(refresh_providers())

        scheduler.add_job(job_scrape_models, IntervalTrigger(hours=24), id="scrape_models")
        scheduler.add_job(job_scrape_cloud_rates, IntervalTrigger(hours=24), id="scrape_cloud_rates")
        scheduler.add_job(job_load_hardware_costs, IntervalTrigger(days=7), id="load_hardware_costs")
    elif mode == "curated":
        # Everything this mode serves ships in the image, so it is loaded once
        # and reloaded to notice a replaced seed; nothing here resolves a
        # hostname. The model catalogue is reloaded well inside the store's
        # 25-hour model TTL, or a weekly reload would leave /models empty for
        # most of the week while /health still called the catalogue fresh.
        for job in (job_load_hardware_costs, job_load_curated_models):
            try:
                await job()
            except Exception as e:
                logger.error("Startup %s failed: %s", job.__name__, e)

        scheduler.add_job(job_load_hardware_costs, IntervalTrigger(days=7), id="load_hardware_costs")
        scheduler.add_job(job_load_curated_models, IntervalTrigger(hours=12), id="load_curated_models")
    else:
        # `none`: serve the store as it stands. A replica of another deployment's
        # cache must not overwrite it or reach the network at all.
        logger.info("SCRAPING_MODE=none: serving the existing store without refreshing it")

    scheduler.start()
    logger.info("Scheduler started in %s scrape mode", mode)

    try:
        yield
    finally:
        scheduler.shutdown()
        if initial_refresh is not None:
            initial_refresh.cancel()
            await asyncio.gather(initial_refresh, return_exceptions=True)
        store.close()


# ── App ───────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="aicostings API",
    description="GPU and LLM pricing API for AI infrastructure cost modelling.",
    version="0.1.0",
    lifespan=lifespan,
    default_response_class=JSONResponse,
)

# Initialize OpenTelemetry (tracing + metrics + middleware) and domain metrics if
# the optional extra is present.
if _OBS:
    observability.enable(app, service_name="aicostings", service_version="0.1.0",
                         meter_name="aicostings.api")
    _init_scrape_metrics()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["*"],
)


# ── Helpers ───────────────────────────────────────────────────────────────────


def _parse_include(include: str | None) -> set[str]:
    if not include:
        return set()
    return {s.strip().lower() for s in include.split(",")}


# How long a source may go unrefreshed before /health calls it stale. Live
# feeds are collected daily; the hardware seed ships in the image and is
# reloaded weekly. The curated catalogue is reloaded every 12 hours but stored
# with the model catalogue's 25-hour TTL, so it is called stale before the store
# would drop it: a longer window would report a source fresh while /models has
# already returned empty.
_REFRESH_INTERVALS = {
    "hardware_costs": 7 * 24 * 3600,
    "models.curated": 24 * 3600,
}

# Hosted-model catalogue keys. A deployment writes the ones its mode collects
# and leaves the others alone, so a marker for a key outside the mode may still
# be in a store that outlived a mode change.
_LIVE_MODEL_FEEDS = ("models.openrouter", "models.litellm")
_ALL_MODEL_FEEDS = (*_LIVE_MODEL_FEEDS, "models.curated")
_MODE_MODEL_FEEDS = {
    "all": _LIVE_MODEL_FEEDS,
    "curated": ("models.curated",),
}


# A curated catalogue is a dated snapshot, so it ages from the date its prices
# were taken, not from the last time it was loaded. Hosted prices move slowly
# enough that a snapshot is useful for months, and the date is always shown.
SNAPSHOT_MAX_AGE_DAYS = 120


def _snapshot_freshness(
    models: list[dict[str, Any]], updated_at: str | None, stale: bool,
) -> tuple[str | None, bool]:
    """The age of the oldest dated record, when every record carries a date."""
    dates = [m.get("updated_at") for m in models]
    if not dates or not all(isinstance(d, str) for d in dates):
        return updated_at, stale
    try:
        parsed = [datetime.fromisoformat(d) for d in dates]
    except ValueError:
        return updated_at, stale
    # A date-only snapshot record and an offset-bearing override record must
    # compare: read every naive time as UTC before choosing the oldest.
    oldest = min(d if d.tzinfo is not None else d.replace(tzinfo=UTC) for d in parsed)
    age = datetime.now(UTC) - oldest
    return oldest.isoformat(), stale or age.days > SNAPSHOT_MAX_AGE_DAYS


def _max_age(source: str) -> int:
    return _REFRESH_INTERVALS.get(source, 25 * 3600)


def _stale_flag(source: str) -> bool:
    return store.is_stale(source, _max_age(source))


def _model_feeds() -> tuple[str, ...]:
    """The catalogue keys this mode records.

    `none` records none of them and serves whatever the shared store holds, so
    for merged freshness it follows every key that still has a timestamp.
    """
    return _MODE_MODEL_FEEDS.get(scrape_mode(), _ALL_MODEL_FEEDS)


def _health_reports(source: str, mode: str) -> bool:
    """Whether `source` is one this deployment maintains.

    A store can outlive a mode change — a bundled Valkey across an upgrade, or a
    replica sharing a cache — so a marker another mode wrote can still be there.
    Reporting it would flag this deployment stale for a feed it never collects
    and can never refresh; the mode names the sources that are its own.
    """
    if mode == "all":
        return source != "models.curated"
    if mode == "curated":
        return not (
            source in _LIVE_MODEL_FEEDS
            or source.startswith("cloud.")
            or (source.startswith("offers.") and source != "offers.curated")
        )
    return True


# ── Endpoints ─────────────────────────────────────────────────────────────────


# Hosted-model pricing feeds, with display metadata so clients don't hardcode
# labels. 'merged' is the synthetic default (a union of all feeds, keyed by
# model id, with curated overrides applied). This tuple is the single source of
# truth for which ?source= values are valid — GET /sources exposes it so the
# frontend selector is API-driven and follows feeds added or retired here.
#
# 'url' is the exact upstream endpoint each feed is scraped from (reused from
# the scraper module so it can never drift), useful for diagnostics/attribution;
# 'merged' has no single URL.
MODEL_SOURCES: tuple[dict[str, str | None], ...] = (
    {
        "id": "merged",
        "label": "Merged",
        "description": "All feeds, deduplicated by model id with curated overrides applied",
        "url": None,
    },
    {
        "id": "openrouter",
        "label": "OpenRouter",
        "description": "OpenRouter pricing feed only",
        "url": OPENROUTER_URL,
    },
    {
        "id": "litellm",
        "label": "LiteLLM",
        "description": "LiteLLM model catalog feed only",
        "url": LITELLM_URL,
    },
)
_MODEL_SOURCE_IDS = tuple(s["id"] for s in MODEL_SOURCES)


@app.get("/sources")
def get_sources():
    """List the hosted-model pricing feeds this deployment can actually serve.

    Clients use this to build the pricing-source selector instead of hardcoding
    feed ids and labels; the list follows feeds added or retired in
    MODEL_SOURCES with no client change. A feed is offered only when it is being
    collected or the store already holds one: a deployment in curated mode has
    no live feeds, and a cached selector entry for one would only ever answer an
    empty catalogue.
    """
    mode = scrape_mode()
    return {"sources": [
        dict(source) for source in MODEL_SOURCES
        if source["id"] == "merged" or mode == "all" or store.get_models(source["id"]) is not None
    ]}


@app.get("/models")
def get_models(
    source: str = Query(
        default="merged",
        examples=["merged", "openrouter", "litellm"],
        description="Pricing source: merged (default), openrouter, or litellm.",
    ),
):
    """List hosted LLM API pricing ($/M tokens).

    Includes both proprietary frontier models (Claude, GPT, Gemini) and
    open-weight models available via inference APIs (Llama, Qwen, Mistral,
    DeepSeek). OpenRouter and LiteLLM are peer feeds; every model is tagged with
    its `source`. Use ?source= to select a single feed or the default merged
    view (a union keyed by model id, with curated overrides applied as
    field-level patches).
    """
    source = source.lower()
    if source not in _MODEL_SOURCE_IDS:
        raise HTTPException(
            status_code=400,
            detail=f"invalid source '{source}'; expected one of {', '.join(_MODEL_SOURCE_IDS)}",
        )

    models = store.get_models(source)
    if models is None:
        return JSONResponse(
            {"models": [], "source": source, "stale": True, "updated_at": None},
            status_code=200,
        )

    scrape_times = store.get_scrape_times()
    if source == "merged":
        # merged is fresh if any recorded feed is (partial data is still useful)
        recorded = [feed for feed in _model_feeds() if scrape_times.get(feed)]
        stale = all(_stale_flag(feed) for feed in recorded) if recorded else True
        updated_at = max(scrape_times[feed] for feed in recorded) if recorded else None
    else:
        stale = _stale_flag(f"models.{source}")
        updated_at = scrape_times.get(f"models.{source}")
    if source == "merged" and scrape_mode() == "curated":
        updated_at, stale = _snapshot_freshness(models, updated_at, stale)
    return {
        "models": models,
        "source": source,
        "updated_at": updated_at,
        "stale": stale,
    }


@app.get("/systems")
def get_systems(
    include: str | None = Query(
        default=None,
        examples=["cloud", "hardware", "cloud,hardware"],
        description="Comma-separated extras: cloud, hardware.",
    ),
):
    """List GPU system pricing."""
    includes = _parse_include(include)
    want_cloud = "cloud" in includes
    want_hardware = "hardware" in includes

    # Curated mode collects no provider rates; a snapshot another mode left in
    # the store is neither refreshed here nor reported by /health, so serving it
    # would present old provider prices as this deployment's own data.
    cloud_data = store.get_all_cloud_rates() if want_cloud and scrape_mode() != "curated" else {}
    hardware_data = store.get_all_hardware_costs() if want_hardware else {}
    if want_hardware and scrape_mode() == "curated":
        # The seed is this mode's whole hardware catalogue; a system it no
        # longer covers is an entry from an earlier mode with no refresh path.
        hardware_data = {
            sid: cost for sid, cost in hardware_data.items()
            if sid in _SEEDED_HARDWARE_IDS
        }

    all_ids = supported_systems() | set(cloud_data.keys()) | set(hardware_data.keys())

    systems: list[dict[str, Any]] = []
    for sid in sorted(all_ids):
        entry: dict[str, Any] = {
            "id": sid,
            "name": _DEVICE_DISPLAY_NAMES.get(sid, sid),
        }
        if want_cloud and sid in cloud_data:
            entry.update(cloud_data[sid])
        if want_hardware and sid in hardware_data:
            hw = hardware_data[sid]
            entry["hardware_cost"] = {
                "new_usd": hw.get("new_usd"),
                "new_usd_low": hw.get("new_usd_low"),
                "new_usd_high": hw.get("new_usd_high"),
                "new_node_usd": hw.get("new_node_usd"),
                "install_cost_node": hw.get("install_cost_node"),
                "used_usd": hw.get("used_usd"),
                "indicative": True,
                "source_label": hw.get("source_label"),
                "source_url": hw.get("source_url"),
                "source_date": hw.get("source_date"),
            }
            entry["tdp_watts"] = hw.get("tdp_watts")
            entry["gpus_per_node"] = hw.get("gpus_per_node")
            entry["hardware_updated_at"] = hw.get("hardware_updated_at")

        systems.append(entry)

    return {"systems": systems}


@app.get("/offers", response_model=OffersResponse)
def get_offers():
    """Complete-instance and complete-server prices, with per-source provenance.

    Legacy /systems prices retain their per-GPU meanings. This endpoint does
    not call providers at request time and does not expose private quotes.
    """
    # Curated mode serves the bundled catalogue alone: a provider snapshot from
    # an earlier mode is not collected here and is absent from /health, so it
    # would otherwise reappear as a silent, unrefreshed price. A failed reload
    # of the bundled catalogue is still this mode's failure, so it is kept.
    if scrape_mode() == "curated":
        errors = {
            source: message
            for source, message in store.get_scrape_errors().items()
            if source == "offers.curated"
        }
        return assemble_offers(
            store.get_curated_offers(), {}, errors,
            # No credential could change this: the mode makes no request.
            provider_reason="Not collected in curated mode: this deployment makes no outbound request.",
        )
    snapshots = store.get_offer_snapshots()
    errors = store.get_scrape_errors()
    # Last-success markers outlive the bounded last-good cache. Expiration
    # must not resurrect a previously superseded seed price as a fallback.
    for source in store.get_scrape_times():
        provider = source.removeprefix("offers.")
        if source.startswith("offers.") and provider in {"aws", "azure", "coreweave", "gcp", "ibmcloud"} and provider not in snapshots:
            errors.setdefault(source, {"message": "Collected snapshot expired."})
    return assemble_offers(store.get_curated_offers(), snapshots, errors)


@app.get("/health")
def get_health():
    """Service health and per-source data freshness.

    scrapers: the configured SCRAPING_MODE mode, so a source absent from
    `sources` reads as one this deployment does not collect rather than one that
    has never run.
    stale: true when last successful scrape exceeds the expected interval.
    last_error: populated when the most recent scrape attempt failed.
    """
    mode = scrape_mode()
    scrape_times = store.get_scrape_times()
    scrape_errors = store.get_scrape_errors()
    sources = {}
    # Union of both key spaces so a source that has only ever errored (no
    # successful scrape yet) still shows up as unhealthy rather than vanishing.
    for source in sorted(set(scrape_times) | set(scrape_errors)):
        if not _health_reports(source, mode):
            continue
        sources[source] = {
            "last_success": scrape_times.get(source),
            "last_error": scrape_errors.get(source),
            "stale": _stale_flag(source),
        }

    return {
        "status": "ok",
        "version": "0.1.0",
        "scrapers": mode,
        "sources": sources,
    }


@app.get("/metrics")
def get_metrics(request: Request):
    """Expose metrics in Prometheus or OTLP JSON format via content negotiation.

    - Accept: application/json → OTLP JSON (for pmdaopentelemetry and similar)
    - anything else (default)  → Prometheus/OpenMetrics text
    """
    if not _OBS:
        raise HTTPException(
            status_code=503,
            detail="Metrics unavailable (install with: pip install '.[otel]')",
        )
    return observability.metrics_response(request.headers.get("accept", "text/plain"))


# ─── MCP ─────────────────────────────────────────────────────────────────────

# Expose the API as MCP tools if the optional extra is present. Mounted after
# every route: fastapi-mcp snapshots the routes when the server is built, so a
# route declared below this block would not become a tool.
_MCP_SERVER = None
if _MCP:
    _MCP_SERVER = mcp_support.mount(app, name="aicostings",
                                    description="GPU and LLM pricing for AI infrastructure cost modelling")
else:
    logger.info("MCP server unavailable (install with: pip install '.[mcp]')")


# ── Entrypoint ────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn

    logging.basicConfig(level=logging.INFO)
    uvicorn.run(app, host="0.0.0.0", port=8080)
