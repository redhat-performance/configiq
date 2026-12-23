# SPDX-License-Identifier: Apache-2.0

"""The bundled hosted-model price snapshot a curated install serves."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
import yaml
from httpx import ASGITransport, AsyncClient

from tools.api_service import app as api
from tools.api_service.scrape_mode import MODE_ENV
from tools.api_service.scrapers import models as scrapers
from tools.refresh_model_catalogue import SELECTION_PATH, build, render, selected_ids

RECORD = {
    "id": "acme/model-1", "name": "Acme: Model 1", "provider": "Acme", "tier": "balanced",
    "price_per_m_input": 1.0, "price_per_m_output": 2.0, "context_window": 8192,
    "billing": {"currency": "USD", "request_price": 0, "overrides": [], "unsupported": [],
                "input_cache_read_per_million": 0.1},
}


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.delenv(MODE_ENV, raising=False)
    monkeypatch.setattr(scrapers, "CURATED_OVERRIDES_PATH", tmp_path / "no-overrides.yaml")
    api.store.connect()
    api.store.flush()
    yield
    api.store.flush()
    api.store.close()


def bundle(monkeypatch, tmp_path, as_of, models):
    path = tmp_path / "model-catalogue.yaml"
    path.write_text(yaml.safe_dump({"schema_version": 1, "as_of": as_of, "models": models}))
    monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", path)
    return path


class TestBundledFile:
    def test_every_record_is_a_priced_chat_model_with_provenance(self):
        as_of, records = scrapers.load_model_catalogue()
        assert as_of and records
        ids = [m["id"] for m in records]
        assert len(ids) == len(set(ids))
        for m in records:
            assert m["source"] == "snapshot" and m["updated_at"] == as_of
            assert m["price_per_m_input"] >= 0 and m["price_per_m_output"] > 0, m["id"]
            assert m["billing"]["currency"] == "USD" and m["billing"]["unsupported"] == [], m["id"]
            assert m["tier"] in {"fast", "balanced", "frontier"}
            assert m["context_window"] and m["context_window"] > 0

    def test_it_carries_cache_rates_for_hybrid_cache_pricing(self):
        _, records = scrapers.load_model_catalogue()
        cached = [m for m in records if "input_cache_read_per_million" in m["billing"]]
        assert len(cached) > len(records) / 2

    def test_open_weight_checkpoints_keep_their_identity(self):
        # Hybrid matches a self-hosted model to hosted offers by checkpoint id.
        _, records = scrapers.load_model_catalogue()
        assert {m["hugging_face_id"] for m in records if m.get("hugging_face_id")} >= {
            "openai/gpt-oss-120b", "deepseek-ai/DeepSeek-V4-Pro"}


class TestLoading:
    def test_a_missing_file_is_an_empty_snapshot(self, monkeypatch, tmp_path):
        monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", tmp_path / "absent.yaml")
        assert scrapers.load_model_catalogue() == (None, [])
        assert scrapers.curated_catalog() == []

    @pytest.mark.parametrize("content", ["models: {a: 1}", "- just\n- a list", "models:\n  - name: no id\n"])
    def test_an_unreadable_file_raises_rather_than_serving_nothing(self, monkeypatch, tmp_path, content):
        path = tmp_path / "bad.yaml"
        path.write_text("as_of: '2026-01-01'\n" + content if content.startswith("models") else content)
        monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", path)
        with pytest.raises((TypeError, ValueError)):
            scrapers.load_model_catalogue()

    def test_records_without_a_date_are_refused(self, monkeypatch, tmp_path):
        path = tmp_path / "undated.yaml"
        path.write_text(yaml.safe_dump({"models": [RECORD]}))
        monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", path)
        with pytest.raises(ValueError, match="as_of"):
            scrapers.load_model_catalogue()

    def test_overrides_patch_the_snapshot_like_they_patch_a_feed(self, monkeypatch, tmp_path):
        bundle(monkeypatch, tmp_path, "2026-12-01", [RECORD])
        overrides = tmp_path / "o.yaml"
        overrides.write_text(yaml.safe_dump({"models": [
            {"id": "acme/model-1", "price_per_m_input": 0.5},
            {"id": "own/model", "name": "Own", "provider": "Own", "tier": "fast",
             "price_per_m_input": 1, "price_per_m_output": 2, "context_window": 4096},
        ]}))
        monkeypatch.setattr(scrapers, "CURATED_OVERRIDES_PATH", overrides)

        by_id = {m["id"]: m for m in scrapers.curated_catalog()}

        assert by_id["acme/model-1"]["price_per_m_input"] == 0.5
        assert by_id["acme/model-1"]["price_per_m_output"] == 2.0
        assert by_id["acme/model-1"]["billing"]["input_cache_read_per_million"] == 0.1
        assert by_id["acme/model-1"]["source"] == "override"
        assert by_id["own/model"]["source"] == "override"

    def test_the_snapshot_is_never_added_to_a_live_merge(self, monkeypatch, tmp_path):
        bundle(monkeypatch, tmp_path, "2026-12-01", [RECORD])
        live = {"x/live": {"id": "x/live", "source": "openrouter"}}
        assert [m["id"] for m in scrapers.apply_curated_overrides(live, [])] == ["x/live"]


class TestServedFreshness:
    async def served(self, monkeypatch, tmp_path, as_of):
        monkeypatch.setenv(MODE_ENV, "curated")
        bundle(monkeypatch, tmp_path, as_of, [RECORD])
        await api.job_load_curated_models()
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            return (await client.get("/models")).json()

    @pytest.mark.asyncio
    async def test_a_curated_install_serves_the_snapshot_dated_by_its_prices(self, monkeypatch, tmp_path):
        day = (datetime.now(UTC) - timedelta(days=10)).date().isoformat()
        body = await self.served(monkeypatch, tmp_path, day)

        assert [m["id"] for m in body["models"]] == ["acme/model-1"]
        assert body["models"][0]["source"] == "snapshot"
        assert body["updated_at"].startswith(day)
        assert body["stale"] is False

    @pytest.mark.asyncio
    async def test_an_old_snapshot_is_reported_stale_even_though_it_loaded_today(self, monkeypatch, tmp_path):
        day = (datetime.now(UTC) - timedelta(days=api.SNAPSHOT_MAX_AGE_DAYS + 5)).date().isoformat()
        body = await self.served(monkeypatch, tmp_path, day)

        assert body["updated_at"].startswith(day)
        assert body["stale"] is True

    @pytest.mark.asyncio
    async def test_an_undated_override_does_not_make_an_old_snapshot_look_fresh(self, monkeypatch, tmp_path):
        old_day = (datetime.now(UTC) - timedelta(days=api.SNAPSHOT_MAX_AGE_DAYS + 30)).date().isoformat()
        overrides = tmp_path / "o.yaml"
        overrides.write_text(yaml.safe_dump({"models": [
            {"id": "own/model", "name": "Own", "provider": "Own", "tier": "fast",
             "price_per_m_input": 1, "price_per_m_output": 2, "context_window": 4096},
        ]}))
        monkeypatch.setattr(scrapers, "CURATED_OVERRIDES_PATH", overrides)
        body = await self.served(monkeypatch, tmp_path, old_day)
        assert {m["id"] for m in body["models"]} == {"acme/model-1", "own/model"}
        assert body["updated_at"].startswith(old_day)
        assert body["stale"] is True

    @pytest.mark.asyncio
    async def test_dates_with_and_without_an_offset_can_be_compared(self, monkeypatch, tmp_path):
        day = (datetime.now(UTC) - timedelta(days=10)).date().isoformat()
        overrides = tmp_path / "o.yaml"
        overrides.write_text(yaml.safe_dump({"models": [
            {"id": "acme/model-1", "price_per_m_input": 0.5, "updated_at": f"{day}T12:00:00+02:00"},
        ]}))
        monkeypatch.setattr(scrapers, "CURATED_OVERRIDES_PATH", overrides)
        body = await self.served(monkeypatch, tmp_path, day)
        assert [m["id"] for m in body["models"]] == ["acme/model-1"]
        assert body["stale"] is False
        assert body["updated_at"] is not None

    @pytest.mark.asyncio
    async def test_all_mode_never_ages_a_live_catalogue_by_a_snapshot(self, monkeypatch, tmp_path):
        monkeypatch.setenv(MODE_ENV, "all")
        api.store.set_models([{**RECORD, "source": "openrouter", "updated_at": "2020-01-01"}], source="merged")
        api.store.mark_scrape("models.openrouter")
        async with AsyncClient(transport=ASGITransport(app=api.app), base_url="http://test") as client:
            body = (await client.get("/models")).json()
        assert body["stale"] is False


class TestRefreshTool:
    def test_it_keeps_the_live_record_and_drops_what_the_loader_owns(self):
        live = [{**RECORD, "source": "openrouter", "updated_at": "x"}, {**RECORD, "id": "b/other"}]
        assert build(live, ["acme/model-1"]) == [RECORD]

    def test_an_id_missing_from_the_feed_stops_the_refresh(self):
        with pytest.raises(SystemExit, match="gone/model"):
            build([RECORD], ["acme/model-1", "gone/model"])

    def test_the_rendered_file_reads_back_through_the_loader(self, monkeypatch, tmp_path):
        path = tmp_path / "m.yaml"
        path.write_text(render("2026-12-22", [RECORD]))
        monkeypatch.setattr(scrapers, "MODEL_CATALOGUE_PATH", path)
        as_of, records = scrapers.load_model_catalogue()
        assert as_of == "2026-12-22"
        assert records[0]["billing"]["input_cache_read_per_million"] == 0.1


class TestSelection:
    """The snapshot holds exactly the offers its selection names."""

    def test_the_snapshot_is_the_selection(self):
        _, records = scrapers.load_model_catalogue()
        assert sorted(m["id"] for m in records) == sorted(selected_ids())

    def test_every_selected_offer_says_why_it_is_there(self):
        selection = json.loads(SELECTION_PATH.read_text())
        for entry in selection["selected"]:
            assert set(entry["reasons"]) <= {"tested", "known", "baseline"} and entry["reasons"], entry["id"]
            assert entry["models"], entry["id"]

    def test_the_selection_names_the_catalogues_it_was_built_from(self):
        selection = json.loads(SELECTION_PATH.read_text())
        assert set(selection["inputs"]["simulators"]) == {"aisim", "blis"}
        assert selection["inputs"]["feed"]["source"] == "openrouter"

    def test_every_tested_model_has_a_hosted_price(self):
        config = Path(__file__).resolve().parents[4] / "public" / "config.json"
        if not config.exists():
            pytest.skip("repository config not available")
        tested = json.loads(config.read_text())
        selection = json.loads(SELECTION_PATH.read_text())
        priced = {m for entry in selection["selected"] for m in entry["models"]}
        for model in [*tested["approvedModels"], *tested.get("huggingFaceModels", [])]:
            assert model in priced, f"{model} has no hosted offer in the snapshot"

    def test_a_missing_or_duplicated_selection_stops_the_refresh(self, tmp_path):
        path = tmp_path / "s.json"
        path.write_text(json.dumps({"selected": []}))
        with pytest.raises(SystemExit):
            selected_ids(path)
        path.write_text(json.dumps({"selected": [{"id": "a/b"}, {"id": "a/b"}]}))
        with pytest.raises(SystemExit):
            selected_ids(path)
