# SPDX-License-Identifier: Apache-2.0

"""Scrape-mode tests: how much of the public feeds a deployment may reach.

SCRAPING_MODE=all|curated|none decides which jobs run, which sources are
reported, and which hosted-model feeds /sources offers. An unrecognised value
must fail rather than fall back to the network, because the install that sets it
is the one that cannot reach it.
"""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import ASGITransport, AsyncClient

from tools.api_service import app as api
from tools.api_service.scrape_mode import MODE_ENV, scrape_mode
from tools.api_service.scrapers import models as scrapers

FEED = {
    "id": "acme/model-1",
    "name": "Model 1",
    "provider": "Acme",
    "tier": "balanced",
    "price_per_m_input": 1.0,
    "price_per_m_output": 2.0,
    "context_window": 8192,
    "source": "override",
}


def mark(source: str, age_hours: float = 0) -> None:
    """Record a scrape marker at a chosen age, as a previous mode would leave."""
    at = datetime.now(UTC) - timedelta(hours=age_hours)
    api.store.client.set(f"scrape:last:{source}", at.isoformat())


@pytest.fixture(autouse=True)
def setup_store(monkeypatch):
    monkeypatch.delenv(MODE_ENV, raising=False)
    api.store.connect()
    api.store.flush()
    yield
    api.store.flush()
    api.store.close()


class TestScrapeMode:
    def test_defaults_to_all(self, monkeypatch):
        monkeypatch.delenv(MODE_ENV, raising=False)
        assert scrape_mode() == "all"

    def test_blank_is_the_default(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "  ")
        assert scrape_mode() == "all"

    def test_case_and_surrounding_space_are_tolerated(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, " Curated ")
        assert scrape_mode() == "curated"

    def test_unknown_value_names_the_setting_and_the_modes(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "offline")
        with pytest.raises(ValueError, match=r"SCRAPING_MODE='offline'.*all, curated, none"):
            scrape_mode()


class TestCuratedModelsJob:
    @pytest.mark.asyncio
    async def test_serves_the_bundled_catalogue_without_a_feed(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        monkeypatch.setattr(api, "curated_catalog", lambda: [dict(FEED)])
        await api.job_load_curated_models()

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            models = (await client.get("/models")).json()
            health = (await client.get("/health")).json()

        assert models["source"] == "merged"
        assert [m["id"] for m in models["models"]] == [FEED["id"]]
        assert models["stale"] is False
        assert health["sources"]["models.curated"]["last_success"]
        assert health["sources"]["models.curated"]["last_error"] is None

    @pytest.mark.asyncio
    async def test_an_empty_catalogue_is_a_reason_not_a_success(self, monkeypatch, tmp_path):
        # An image with neither a price snapshot nor overrides has no model
        # prices in curated mode; /health must say why rather than show a fresh
        # source with nothing behind it.
        monkeypatch.setenv(MODE_ENV, "curated")
        monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", tmp_path / "absent.yaml")
        monkeypatch.setattr(scrapers, "CURATED_OVERRIDES_PATH", tmp_path / "absent-too.yaml")
        await api.job_load_curated_models()

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()

        source = health["sources"]["models.curated"]
        assert source["last_success"] is None
        assert "model-catalogue.yaml" in source["last_error"]["message"]

    @pytest.mark.asyncio
    async def test_replaces_a_catalogue_a_previous_mode_left(self, monkeypatch):
        # Switching all -> curated on a persistent store: the live merged
        # catalogue and the feeds behind it are not this mode's data, and an
        # empty override set must leave /models empty, not serving them.
        monkeypatch.setenv(MODE_ENV, "curated")
        api.store.set_models([dict(FEED)], source="merged")
        api.store.set_models([dict(FEED)], source="openrouter")
        monkeypatch.setattr(api, "curated_catalog", list)

        await api.job_load_curated_models()

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            models = (await client.get("/models")).json()
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]

        assert models["models"] == []
        assert ids == ["merged"]


    @pytest.mark.asyncio
    async def test_a_broken_bundle_leaves_no_catalogue(self, monkeypatch):
        # A malformed model-overrides.yaml can raise while it is read. The
        # catalogue was already cleared, so the exception leaves /models empty
        # with a reason instead of the live data this mode cannot refresh.
        monkeypatch.setenv(MODE_ENV, "curated")
        api.store.set_models([dict(FEED)], source="merged")
        api.store.set_models([dict(FEED)], source="openrouter")

        def broken():
            raise ValueError("models: is not a list")

        monkeypatch.setattr(api, "curated_catalog", broken)

        with pytest.raises(ValueError):
            await api.job_load_curated_models()

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            models = (await client.get("/models")).json()
            health = (await client.get("/health")).json()

        assert models["models"] == []
        message = health["sources"]["models.curated"]["last_error"]["message"]
        assert "ValueError" in message


class TestCuratedServesImageDataOnly:
    @pytest.mark.asyncio
    async def test_offers_ignore_a_snapshot_from_an_earlier_mode(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        api.store.set_scrape_error("offers.aws", "Collection failed (ValueError).")

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            offers = (await client.get("/offers")).json()

        aws = offers["sources"]["aws"]
        assert aws["state"] == "unavailable"
        assert "Collection failed" not in aws["message"]
        # A provider this mode never contacts must not be described as waiting
        # for a credential that would not enable anything.
        for provider in ("aws", "azure", "coreweave", "gcp", "ibmcloud"):
            source = offers["sources"][provider]
            assert source["state"] == "unavailable", (provider, source["state"])
            assert "API key" not in source["message"], (provider, source["message"])

    @pytest.mark.asyncio
    async def test_systems_ignore_cloud_rates_from_an_earlier_mode(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        api.store.set_cloud_rates("test-gpu", {
            "cloud_rates": {"aws": {"on_demand": 1.0}},
            "rates_updated_at": "2026-01-01T00:00:00+00:00",
            "rates_stale": False,
        })

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            systems = (await client.get("/systems?include=cloud")).json()["systems"]

        assert "test-gpu" not in {system["id"] for system in systems}


    @pytest.mark.asyncio
    async def test_systems_ignore_hardware_the_seed_no_longer_covers(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        seed = {"gpu-a": {
            "new_usd": 1.0, "used_usd": None, "tdp_watts": 1, "gpus_per_node": 1,
        }}
        monkeypatch.setattr(api, "load_hardware_costs", lambda: seed)
        await api.job_load_hardware_costs()
        api.store.set_hardware_cost("retired-gpu", {"new_usd": 2.0})

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            systems = (await client.get("/systems?include=hardware")).json()["systems"]

        ids = {system["id"] for system in systems}
        assert "gpu-a" in ids
        assert "retired-gpu" not in ids

    @pytest.mark.asyncio
    async def test_offers_keep_a_curated_reload_failure(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        api.store.set_scrape_error(
            "offers.curated", "Catalogue validation failed (ValueError).",
        )

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            offers = (await client.get("/offers")).json()

        assert "reload failed" in offers["sources"]["curated"]["message"]


class TestSourcesFollowTheMode:
    @pytest.mark.asyncio
    async def test_all_mode_offers_every_feed(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "all")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged", "openrouter", "litellm"]

    @pytest.mark.asyncio
    async def test_curated_mode_offers_only_what_it_can_serve(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged"]

    @pytest.mark.asyncio
    async def test_a_cached_feed_stays_offered_when_refresh_is_off(self, monkeypatch):
        # `none` serves a store another deployment filled; a feed that is still
        # there is still servable, so hiding it would remove working data.
        monkeypatch.setenv(MODE_ENV, "none")
        api.store.set_models([dict(FEED)], source="openrouter")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged", "openrouter"]

    @pytest.mark.asyncio
    async def test_health_names_the_mode(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "none")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()
        assert health["scrapers"] == "none"
        assert health["sources"] == {}


class TestAModeChangeLeavesMarkersBehind:
    """A store outliving a mode change must not report another mode's sources.

    A bundled Valkey survives an upgrade, and a `none` replica shares a cache
    another deployment fills, so a marker for a source this process never
    collects can still be there. Reporting it would flag this deployment stale
    for a feed it cannot refresh.
    """

    @pytest.mark.asyncio
    async def test_all_mode_ignores_a_curated_marker(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "all")
        api.store.set_models([dict(FEED)], source="merged")
        mark("models.openrouter")
        mark("models.litellm")
        mark("models.curated", age_hours=8 * 24)

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()
            models = (await client.get("/models")).json()

        assert "models.curated" not in health["sources"]
        assert models["stale"] is False

    @pytest.mark.asyncio
    async def test_curated_mode_ignores_the_feeds_it_no_longer_collects(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        for source in ("models.openrouter", "models.litellm", "cloud.aws", "offers.aws"):
            mark(source, age_hours=8 * 24)
        mark("models.curated")
        mark("offers.curated")

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()

        assert set(health["sources"]) == {"models.curated", "offers.curated"}
        assert not any(status["stale"] for status in health["sources"].values())

    @pytest.mark.asyncio
    async def test_a_curated_catalogue_past_the_store_ttl_is_stale(self, monkeypatch):
        # The store expires a model catalogue 25 hours after its last write, and
        # reads do not renew it, so health must not call the source fresh after
        # that: /models is already empty by then.
        monkeypatch.setenv(MODE_ENV, "curated")
        mark("models.curated", age_hours=26)

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()

        assert health["sources"]["models.curated"]["stale"] is True

    @pytest.mark.asyncio
    async def test_none_mode_reports_the_store_it_serves(self, monkeypatch):
        # `none` has no sources of its own, but the whole point is serving the
        # shared store, so its age is exactly what health should say.
        monkeypatch.setenv(MODE_ENV, "none")
        mark("models.openrouter", age_hours=8 * 24)

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()

        assert health["sources"]["models.openrouter"]["stale"] is True


class TestLifespanModes:
    @pytest.mark.asyncio
    async def test_curated_loads_the_seeds_and_schedules_no_network_job(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "curated")
        load_seeds = AsyncMock()
        load_models = AsyncMock()
        scheduler = MagicMock()
        monkeypatch.setattr(api, "store", MagicMock())
        monkeypatch.setattr(api, "load_device_names_from_perf_data", dict)
        monkeypatch.setattr(api, "AsyncIOScheduler", MagicMock(return_value=scheduler))
        monkeypatch.setattr(api, "job_load_hardware_costs", load_seeds)
        monkeypatch.setattr(api, "job_load_curated_models", load_models)
        scrape_models = AsyncMock()
        scrape_rates = AsyncMock()
        monkeypatch.setattr(api, "job_scrape_models", scrape_models)
        monkeypatch.setattr(api, "job_scrape_cloud_rates", scrape_rates)

        async with api.lifespan(api.app):
            pass

        load_seeds.assert_awaited_once()
        load_models.assert_awaited_once()
        scrape_models.assert_not_awaited()
        scrape_rates.assert_not_awaited()
        scheduled = {call.args[0] for call in scheduler.add_job.call_args_list}
        assert scheduled == {load_seeds, load_models}
        # The store expires a model catalogue after 25 hours, so a reload
        # interval longer than that would empty /models while /health still
        # called the catalogue fresh.
        intervals = {
            call.args[0]: call.args[1].interval
            for call in scheduler.add_job.call_args_list
        }
        assert intervals[load_models] < timedelta(hours=25)

    @pytest.mark.asyncio
    async def test_none_refreshes_nothing(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "none")
        scheduler = MagicMock()
        load_seeds = AsyncMock()
        load_models = AsyncMock()
        scrape_models = AsyncMock()
        scrape_rates = AsyncMock()
        monkeypatch.setattr(api, "store", MagicMock())
        monkeypatch.setattr(api, "load_device_names_from_perf_data", dict)
        monkeypatch.setattr(api, "AsyncIOScheduler", MagicMock(return_value=scheduler))
        monkeypatch.setattr(api, "job_load_hardware_costs", load_seeds)
        monkeypatch.setattr(api, "job_load_curated_models", load_models)
        monkeypatch.setattr(api, "job_scrape_models", scrape_models)
        monkeypatch.setattr(api, "job_scrape_cloud_rates", scrape_rates)

        async with api.lifespan(api.app):
            pass

        for job in (load_seeds, load_models, scrape_models, scrape_rates):
            job.assert_not_awaited()
        scheduler.add_job.assert_not_called()

    @pytest.mark.asyncio
    async def test_an_unknown_mode_stops_the_startup(self, monkeypatch):
        monkeypatch.setenv(MODE_ENV, "sometimes")
        store = MagicMock()
        monkeypatch.setattr(api, "store", store)

        with pytest.raises(ValueError, match="sometimes"):
            async with api.lifespan(api.app):
                pass

        store.connect.assert_not_called()
