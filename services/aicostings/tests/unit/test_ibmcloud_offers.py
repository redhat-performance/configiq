# SPDX-License-Identifier: Apache-2.0

"""IBM Cloud public Global Catalog collection contract."""

import copy
import json
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import aiohttp
import pytest

from tools.api_service.offers import assemble_offers, load_curated_offers
from tools.api_service.scrapers import cloud_rates
from tools.api_service.scrapers.cloud_rates import (
    IBMCLOUD_PROFILES,
    active_scrapers,
    parse_ibmcloud_pricing,
    scrape_ibmcloud,
)
from tools.api_service.scrapers.offer_collectors import snapshot_from_rates

PROFILE = "gx3d-160x1792x8h100"
NOW = datetime(2026, 12, 22, tzinfo=UTC)
FIXTURE = Path(__file__).parents[1] / "fixtures" / "ibmcloud_h100_pricing_sample.json"


@pytest.fixture
def pricing():
    # Captured 2026-12-22 from the public catalogue (us-south, H100 x8).
    return json.loads(FIXTURE.read_text())


def meter(pricing, suffix):
    return next(metric for metric in pricing["metrics"] if metric["metric_id"].endswith(suffix))


def test_pricing_reads_whole_instance_on_demand_and_spot_from_captured_response(pricing):
    assert parse_ibmcloud_pricing(PROFILE, pricing, NOW) == {"on_demand": 85.85, "spot": 21.4625}


def test_spot_is_optional_but_on_demand_is_required(pricing):
    pricing["metrics"] = [m for m in pricing["metrics"] if "spot" not in m["metric_id"]]
    assert parse_ibmcloud_pricing(PROFILE, pricing, NOW) == {"on_demand": 85.85}
    pricing["metrics"] = [m for m in pricing["metrics"] if "instance-hours" not in m["metric_id"]]
    with pytest.raises(ValueError, match="on_demand"):
        parse_ibmcloud_pricing(PROFILE, pricing, NOW)


def break_window_past(pricing):
    pricing["effective_until"] = "2026-12-21T00:00:00Z"


def break_window_future(pricing):
    pricing["effective_from"] = "2027-01-01T00:00:00Z"


def duplicate_meter(pricing):
    pricing["metrics"].append(copy.deepcopy(meter(pricing, "instance-hours-" + PROFILE)))


def tiered_price(pricing):
    tiers = meter(pricing, "instance-hours-" + PROFILE)["amounts"][0]["prices"]
    tiers.append({"quantity_tier": 2, "price": 80})


def other_currency(pricing):
    for amount in meter(pricing, "instance-hours-" + PROFILE)["amounts"]:
        amount["currency"] = "EUR"


def per_core_unit(pricing):
    meter(pricing, "instance-hours-" + PROFILE)["charge_unit"] = "Virtual Processor Core-Hour"


def multi_hour_quantity(pricing):
    meter(pricing, "instance-hours-" + PROFILE)["charge_unit_quantity"] = 730


def zero_price(pricing):
    meter(pricing, "instance-hours-" + PROFILE)["amounts"][0]["prices"][0]["price"] = 0


def boolean_price(pricing):
    meter(pricing, "instance-hours-" + PROFILE)["amounts"][0]["prices"][0]["price"] = True


def expired_on_demand_meter(pricing):
    # The price list is current, but the selected on-demand meter ended earlier.
    meter(pricing, "instance-hours-" + PROFILE)["effective_until"] = "2026-12-21T00:00:00Z"


def future_spot_meter(pricing):
    meter(pricing, "spot-" + PROFILE)["effective_from"] = "2027-01-01T00:00:00Z"


def meter_without_window(pricing):
    del meter(pricing, "instance-hours-" + PROFILE)["effective_until"]


def no_metrics(pricing):
    del pricing["metrics"]


@pytest.mark.parametrize("break_it", [
    break_window_past, break_window_future, duplicate_meter, tiered_price, other_currency,
    per_core_unit, multi_hour_quantity, zero_price, boolean_price, no_metrics,
    expired_on_demand_meter, future_spot_meter, meter_without_window,
])
def test_ambiguous_or_out_of_window_pricing_fails_instead_of_publishing(pricing, break_it):
    break_it(pricing)
    with pytest.raises(ValueError):
        parse_ibmcloud_pricing(PROFILE, pricing, NOW)


class FakeCatalog:
    """Serve catalogue documents by path; a missing path is a 404."""

    def __init__(self, pricing, regions, extra=None):
        self.pricing = pricing
        self.calls = []
        self.documents = {}
        for profile, (model, gpus) in IBMCLOUD_PROFILES.items():
            plan = f"plan-{profile}"
            self.documents[f"{profile}?include=metadata.other&languages=%2A"] = {
                "geo_tags": list(regions),
                "metadata": {"other": {"profile": {"default_config": {"gpu_model": model, "gpu_count": gpus}}}}}
            self.documents[f"{profile}/pricing"] = {"starting_price": {"plan_id": plan}}
            deployments = [{"id": f"{plan}:{region}{n}", "kind": "deployment", "geo_tags": [region]}
                           for region in regions for n in (1, 2 if region == "us-south" else 1)]
            self.documents[f"{plan}/%2A?_limit=100&_offset=0"] = {"resources": deployments, "count": len(deployments)}
            for deployment in deployments:
                self.documents[f"{deployment['id']}/pricing"] = self.priced(profile, gpus)
        self.documents.update(extra or {})

    def priced(self, profile, gpus):
        document = copy.deepcopy(self.pricing)
        for metric in document["metrics"]:
            metric["metric_id"] = metric["metric_id"].replace(PROFILE, profile)
        if "a100p" in profile:  # The catalogue publishes no spot meter for A100.
            document["metrics"] = [m for m in document["metrics"] if "spot" not in m["metric_id"]]
        return document

    async def get(self, _session, _gate, path):
        self.calls.append(path)
        return copy.deepcopy(self.documents.get(path))


@pytest.fixture
def catalog(monkeypatch, pricing):
    clock = MagicMock(wraps=datetime)
    clock.now.return_value = NOW
    monkeypatch.setattr(cloud_rates, "datetime", clock)

    def install(regions=("us-south", "eu-de"), extra=None):
        fake = FakeCatalog(pricing, regions, extra)
        monkeypatch.setattr(cloud_rates, "_ibmcloud_get", fake.get)
        return fake
    return install


MAPPING = cloud_rates.load_gpu_id_mapping()


async def test_collection_keeps_whole_instance_prices_per_region_and_kind(catalog):
    catalog()
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    h100 = [r for r in records if r["instance_name"] == PROFILE]
    assert {(r["provider_region"], r["on_demand"] is not None) for r in h100} == {
        ("ibmcloud.us-south", True), ("ibmcloud.us-south", False), ("ibmcloud.eu-de", True), ("ibmcloud.eu-de", False)}
    on_demand = next(r for r in h100 if r["provider_region"] == "ibmcloud.eu-de" and r["on_demand"] is not None)
    spot = next(r for r in h100 if r["provider_region"] == "ibmcloud.eu-de" and r["spot_median"] is not None)
    assert (on_demand["system_id"], on_demand["gpus_per_instance"], on_demand["instance_hourly_cost"]) == ("h100_sxm", 8, 85.85)
    assert on_demand["on_demand"] == pytest.approx(85.85 / 8) and on_demand["spot_median"] is None
    assert spot["instance_hourly_cost"] == 21.4625 and spot["on_demand"] is None
    assert on_demand["effective_at"] == "2026-12-01T00:00:00Z"
    assert on_demand["source_url"].startswith("https://globalcatalog.cloud.ibm.com/api/v1/")


async def test_only_reviewed_profiles_with_a_simulated_system_are_collected(catalog):
    fake = catalog()
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    assert not any("gaudi" in path for path in fake.calls)
    assert {r["system_id"] for r in records} == {"l4", "l40s", "a100_pcie", "h100_sxm", "h200_sxm"}
    assert {r["instance_name"] for r in records} == set(IBMCLOUD_PROFILES)
    with pytest.raises(ValueError, match="no GPU system mapping"):
        await scrape_ibmcloud(MagicMock(), {})


async def test_profile_whose_catalogue_gpu_changed_fails_rather_than_misprice(catalog):
    for field, value in [("gpu_count", 4), ("gpu_model", "H200")]:
        fake = catalog()
        path = f"{PROFILE}?include=metadata.other&languages=%2A"
        fake.documents[path]["metadata"]["other"]["profile"]["default_config"][field] = value
        with pytest.raises(ValueError, match="no longer matches the reviewed H100 x8"):
            await scrape_ibmcloud(MagicMock(), MAPPING)
    fake.documents[path] = {"metadata": {}}
    with pytest.raises(ValueError, match="no catalogue configuration"):
        await scrape_ibmcloud(MagicMock(), MAPPING)
    del fake.documents[path]  # Retired from the catalogue: skipped, the rest still collect.
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    assert records and not any(r["instance_name"] == PROFILE for r in records)


async def test_only_regions_the_profile_is_offered_in_are_published(catalog):
    fake = catalog()
    # The plan prices eu-de, but the profile no longer lists it as available.
    path = f"{PROFILE}?include=metadata.other&languages=%2A"
    fake.documents[path]["geo_tags"] = ["us-south"]
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    assert {r["provider_region"] for r in records if r["instance_name"] == PROFILE} == {"ibmcloud.us-south"}
    assert {r["provider_region"] for r in records if r["instance_name"] != PROFILE} == {"ibmcloud.us-south", "ibmcloud.eu-de"}
    for invalid in (None, [], [1]):
        fake.documents[path]["geo_tags"] = invalid
        with pytest.raises(ValueError, match="lists no regions"):
            await scrape_ibmcloud(MagicMock(), MAPPING)


async def test_identically_priced_duplicate_deployments_are_one_offer(catalog):
    catalog()  # us-south has two deployments per profile in the fake, as in the real catalogue.
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    south = [r for r in records if r["provider_region"] == "ibmcloud.us-south" and r["instance_name"] == PROFILE]
    assert len(south) == 2
    assert len(snapshot_from_rates("ibmcloud", records)["offers"]) == len(records)


async def test_conflicting_duplicate_deployments_fail_the_collection(catalog, pricing):
    fake = catalog()
    plan = f"plan-{PROFILE}"
    other = copy.deepcopy(pricing)
    meter(other, "instance-hours-" + PROFILE)["amounts"][0]["prices"][0]["price"] = 99.0
    fake.documents[f"{plan}:us-south2/pricing"] = other
    with pytest.raises(ValueError, match="conflicting prices in us-south"):
        await scrape_ibmcloud(MagicMock(), MAPPING)


async def test_region_without_pricing_is_not_offered_and_empty_catalogue_is_an_error(catalog):
    fake = catalog()
    for path in [p for p in fake.documents if p.startswith(f"plan-{PROFILE}:eu-de") and p.endswith("/pricing")]:
        del fake.documents[path]
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    assert not any(r["provider_region"] == "ibmcloud.eu-de" and r["instance_name"] == PROFILE for r in records)
    assert any(r["provider_region"] == "ibmcloud.eu-de" for r in records)
    fake = catalog()
    for path in [p for p in fake.documents if "%2A?_limit" in p]:
        fake.documents[path] = {"resources": [], "count": 0}
    with pytest.raises(RuntimeError, match="no rate records"):
        await scrape_ibmcloud(MagicMock(), MAPPING)


async def test_invalid_deployment_page_fails_the_collection(catalog):
    fake = catalog()
    fake.documents[f"plan-{PROFILE}/%2A?_limit=100&_offset=0"] = {"resources": "not a list", "count": 1}
    with pytest.raises(ValueError, match="invalid deployment page"):
        await scrape_ibmcloud(MagicMock(), MAPPING)


async def test_expired_price_window_fails_so_last_good_prices_are_retained(catalog, pricing):
    pricing["effective_until"] = "2026-12-21T23:59:59.999Z"
    catalog()
    with pytest.raises(ValueError, match="effective window"):
        await scrape_ibmcloud(MagicMock(), MAPPING)


async def test_offers_carry_the_provider_label_and_no_curated_fallback_exists(catalog):
    catalog()
    records = await scrape_ibmcloud(MagicMock(), MAPPING)
    snapshot = snapshot_from_rates("ibmcloud", records)
    assert snapshot["scope"]["rate_kinds"] == ["on_demand", "spot"]
    result = assemble_offers(load_curated_offers().model_dump(mode="json"), {"ibmcloud": snapshot}, {})
    offers = [offer for offer in result.rented if offer.provider == "ibmcloud"]
    assert result.sources["ibmcloud"].state == "fresh"
    assert {offer.source.label for offer in offers} == {"IBM Cloud public instance price"}
    assert {offer.rate_kind for offer in offers} == {"on_demand", "spot"}
    # A100 has no spot meter, so none is invented.
    assert {o.rate_kind for o in offers if o.system_id == "a100_pcie"} == {"on_demand"}


def test_ibmcloud_needs_no_credential_and_is_unavailable_until_collected(monkeypatch):
    monkeypatch.delenv("IBMCLOUD_API_KEY", raising=False)
    assert "ibmcloud" in [name for name, _ in active_scrapers()]
    data = assemble_offers(load_curated_offers().model_dump(mode="json"), {}, {})
    assert data.sources["ibmcloud"].state == "unavailable"
    failed = assemble_offers(None, {}, {"offers.ibmcloud": {}})
    assert "Collection failed" in failed.sources["ibmcloud"].message


class FakeResponse:
    def __init__(self, status, payload=None, headers=None):
        self.status, self.payload, self.headers = status, payload, headers or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def json(self):
        return self.payload


class FakeSession:
    def __init__(self, *outcomes):
        self.outcomes, self.requests = list(outcomes), 0

    def get(self, *_args, **_kwargs):
        self.requests += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


@pytest.fixture
def no_sleep(monkeypatch):
    sleep = AsyncMock()
    monkeypatch.setattr(cloud_rates.asyncio, "sleep", sleep)
    return sleep


async def get(session):
    import asyncio
    return await cloud_rates._ibmcloud_get(session, asyncio.Semaphore(1), "x/pricing")


async def test_throttling_and_server_errors_are_retried_with_retry_after(no_sleep):
    session = FakeSession(FakeResponse(429, headers={"Retry-After": "7"}), FakeResponse(503),
                          FakeResponse(200, {"ok": True}))
    assert await get(session) == {"ok": True}
    assert session.requests == 3
    assert [call.args[0] for call in no_sleep.await_args_list] == [7.0, 4.0]


async def test_retry_after_beyond_the_wait_limit_fails_instead_of_retrying_early(no_sleep):
    session = FakeSession(FakeResponse(429, headers={"Retry-After": "120"}), FakeResponse(200, {"ok": True}))
    with pytest.raises(RuntimeError, match="retry after 120s"):
        await get(session)
    assert session.requests == 1
    no_sleep.assert_not_awaited()
    # Exactly the limit is still honoured, in full.
    at_limit = FakeSession(FakeResponse(429, headers={"Retry-After": "30"}), FakeResponse(200, {"ok": True}))
    assert await get(at_limit) == {"ok": True}
    assert [call.args[0] for call in no_sleep.await_args_list] == [30.0]


async def test_missing_documents_are_none_but_other_failures_are_not_retried_or_hidden(no_sleep):
    assert await get(FakeSession(FakeResponse(404))) is None
    forbidden = FakeSession(FakeResponse(403))
    with pytest.raises(RuntimeError, match="HTTP 403"):
        await get(forbidden)
    assert forbidden.requests == 1


async def test_persistent_failures_surface_without_leaking_transport_detail(no_sleep):
    persistent = FakeSession(*[FakeResponse(500)] * 3)
    with pytest.raises(RuntimeError, match="HTTP 500"):
        await get(persistent)
    assert persistent.requests == 3
    flaky = FakeSession(*[aiohttp.ClientError("https://user:secret@example.invalid")] * 3)
    with pytest.raises(RuntimeError, match="request failed") as error:
        await get(flaky)
    assert "secret" not in str(error.value)


async def test_collection_failure_is_recorded_for_the_offers_view_without_raw_detail(monkeypatch):
    from tools.api_service import app as api

    store = MagicMock()

    async def collect(_session, publish_offers):
        return {}, {"ibmcloud": RuntimeError("https://user:secret@example.invalid")}

    monkeypatch.setattr(api, "store", store)
    monkeypatch.setattr(api, "scrape_all_cloud_rates", collect)
    monkeypatch.setattr(api, "scrape_coreweave_offers", AsyncMock(return_value={"offers": [], "scope": {"all": True}}))
    await api.job_scrape_cloud_rates()
    store.set_scrape_error.assert_any_call("offers.ibmcloud", "Collection failed (RuntimeError).")
