# SPDX-License-Identifier: Apache-2.0

"""Scrape-mode tests: how much of the public feeds a deployment may reach.

AICOSTINGS_SCRAPERS=all|curated|none decides which jobs run, which sources are
reported, and which hosted-model feeds /sources offers. An unrecognised value
must fail rather than fall back to the network, because the install that sets it
is the one that cannot reach it.
"""

from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import ASGITransport, AsyncClient

from tools.api_service import app as api
from tools.api_service.scrape_mode import SCRAPERS_ENV, scrape_mode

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


@pytest.fixture(autouse=True)
def setup_store(monkeypatch):
    monkeypatch.delenv(SCRAPERS_ENV, raising=False)
    api.store.connect()
    api.store.flush()
    yield
    api.store.flush()
    api.store.close()


class TestScrapeMode:
    def test_defaults_to_all(self, monkeypatch):
        monkeypatch.delenv(SCRAPERS_ENV, raising=False)
        assert scrape_mode() == "all"

    def test_blank_is_the_default(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "  ")
        assert scrape_mode() == "all"

    def test_case_and_surrounding_space_are_tolerated(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, " Curated ")
        assert scrape_mode() == "curated"

    def test_unknown_value_names_the_setting_and_the_modes(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "offline")
        with pytest.raises(ValueError, match=r"AICOSTINGS_SCRAPERS='offline'.*all, curated, none"):
            scrape_mode()


class TestCuratedModelsJob:
    @pytest.mark.asyncio
    async def test_serves_the_bundled_catalogue_without_a_feed(self, monkeypatch):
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
    async def test_an_empty_catalogue_is_a_reason_not_a_success(self):
        # The image ships no model-overrides.yaml, so a deployment in curated
        # mode has no model prices; /health must say why rather than show a
        # fresh source with nothing behind it.
        await api.job_load_curated_models()

        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()

        source = health["sources"]["models.curated"]
        assert source["last_success"] is None
        assert "model-overrides.yaml" in source["last_error"]["message"]


class TestSourcesFollowTheMode:
    @pytest.mark.asyncio
    async def test_all_mode_offers_every_feed(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "all")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged", "openrouter", "litellm"]

    @pytest.mark.asyncio
    async def test_curated_mode_offers_only_what_it_can_serve(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "curated")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged"]

    @pytest.mark.asyncio
    async def test_a_cached_feed_stays_offered_when_refresh_is_off(self, monkeypatch):
        # `none` serves a store another deployment filled; a feed that is still
        # there is still servable, so hiding it would remove working data.
        monkeypatch.setenv(SCRAPERS_ENV, "none")
        api.store.set_models([dict(FEED)], source="openrouter")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            ids = [s["id"] for s in (await client.get("/sources")).json()["sources"]]
        assert ids == ["merged", "openrouter"]

    @pytest.mark.asyncio
    async def test_health_names_the_mode(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "none")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            health = (await client.get("/health")).json()
        assert health["scrapers"] == "none"
        assert health["sources"] == {}


class TestLifespanModes:
    @pytest.mark.asyncio
    async def test_curated_loads_the_seeds_and_schedules_no_network_job(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "curated")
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

    @pytest.mark.asyncio
    async def test_none_refreshes_nothing(self, monkeypatch):
        monkeypatch.setenv(SCRAPERS_ENV, "none")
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
        monkeypatch.setenv(SCRAPERS_ENV, "sometimes")
        store = MagicMock()
        monkeypatch.setattr(api, "store", store)

        with pytest.raises(ValueError, match="sometimes"):
            async with api.lifespan(api.app):
                pass

        store.connect.assert_not_called()
