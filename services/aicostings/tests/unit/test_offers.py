# SPDX-License-Identifier: Apache-2.0

"""Complete-offer contract, collectors and snapshot lifecycle."""

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError

from tools.api_service.offers import RentalOffer, assemble_offers, load_curated_offers
from tools.api_service.scrapers.offer_collectors import (
    CoreWeavePricingParser,
    parse_coreweave_prices,
    parse_gcp_a2_prices,
    snapshot,
    snapshot_from_rates,
)


def offer(**overrides):
    return RentalOffer.model_validate({
        "id": "test", "system_id": "l40s", "provider": "aws", "provider_region": "aws.us-east-1",
        "instance_name": "g6e.xlarge", "gpu_count": 1, "hourly_cost": 2.0, "rate_kind": "on_demand",
        "source": {"kind": "automated", "label": "Test provider", "url": "https://example.com/pricing"},
        **overrides,
    })


def test_catalogue_preserves_full_servers_not_card_prices():
    data = load_curated_offers()
    assert len(data.rented) == 28
    assert len(data.purchased) == 19
    server = next(record for record in data.purchased if record.id == "l40s:server:1")
    assert server.purchase_price == 35000
    assert server.installation_cost == 2500
    assert server.price_basis == "complete_server"
    h200 = next(record for record in data.purchased if record.id == "h200_sxm:server:8")
    assert h200.purchase_price == 370000  # Complete server, not the legacy per-GPU card price.
    assert all(record.source.kind == "curated" and record.source.retrieved_at is None for record in data.purchased)


@pytest.mark.parametrize("field,value", [("gpu_count", 0), ("gpu_count", 1.5), ("hourly_cost", 0),
                                        ("hourly_cost", float("inf")), ("hourly_cost", True), ("currency", "EUR"),
                                        ("rate_basis", "gpu_hour")])
def test_contract_rejects_incomplete_or_incompatible_prices(field, value):
    with pytest.raises(ValidationError):
        offer(**{field: value})


def test_successful_snapshot_removes_old_offer_without_reviving_curated_price():
    curated = load_curated_offers().model_dump(mode="json")
    snapshot = {"offers": [], "collected_at": datetime.now(UTC).isoformat(),
                "scope": {"instances": ["g6e.xlarge"], "regions": ["aws.us-east-1"]}}
    data = assemble_offers(curated, {"aws": snapshot}, {})
    assert not any(record.instance_name == "g6e.xlarge" for record in data.rented)
    assert any(record.instance_name == "g6e.48xlarge" for record in data.rented)


def test_failed_refresh_retains_last_good_price_but_marks_it_stale():
    record = offer()
    snapshot = {"offers": [record.model_dump(mode="json")], "collected_at": datetime.now(UTC).isoformat(),
                "scope": {"instances": [record.instance_name], "regions": [record.provider_region]}}
    data = assemble_offers(None, {"aws": snapshot}, {"offers.aws": {"message": "Failed"}})
    assert data.rented[0].hourly_cost == 2
    assert data.rented[0].source.stale
    assert data.sources["aws"].state == "stale"
    snapshot["collected_at"] = (datetime.now(UTC) - timedelta(hours=26)).isoformat()
    assert assemble_offers(None, {"aws": snapshot}, {}).rented[0].source.stale
    snapshot["collected_at"] = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    assert assemble_offers(None, {"aws": snapshot}, {}).sources["aws"].state == "stale"
    snapshot["collected_at"] = datetime.now(UTC).isoformat()
    recovered = assemble_offers(None, {"aws": snapshot}, {})
    assert recovered.sources["aws"].state == "fresh"
    assert not recovered.rented[0].source.stale


def test_no_automatic_snapshot_means_explicit_curated_or_unconfigured_not_fake_live():
    data = assemble_offers(load_curated_offers().model_dump(mode="json"), {}, {})
    assert data.sources["gcp"].state == "unconfigured"
    assert all(record.source.kind == "curated" for record in data.rented)
    failed = assemble_offers(load_curated_offers().model_dump(mode="json"), {}, {"offers.aws": {}})
    assert not any(record.provider == "aws" for record in failed.rented)


def test_rate_projection_retains_whole_instance_and_excludes_wrong_gpu_variants():
    records = [{"system_id": "a100_sxm", "provider_region": "aws.us-east-1", "instance_name": name,
                "gpus_per_instance": 8, "instance_hourly_cost": 32, "on_demand": 4,
                "source_url": "https://example.com/aws.json", "currency": "USD", "unit": "Hrs"}
               for name in ("p4d.24xlarge", "p4de.24xlarge")]
    data = snapshot_from_rates("aws", records)
    assert len(data["offers"]) == 1
    assert data["offers"][0]["instance_name"] == "p4de.24xlarge"
    assert data["offers"][0]["hourly_cost"] == 32
    assert data["offers"][0]["rate_basis"] == "instance_hour"


COREWEAVE_FIXTURE = Path(__file__).parents[1] / "fixtures" / "coreweave_pricing_sample.html"


@pytest.mark.parametrize("provider,region,instance,label", [
    ("aws", "aws.us-east-1", "p5.48xlarge", "AWS public instance price"),
    ("azure", "azure.eastus", "Standard_ND96amsr_A100_v4", "Microsoft Azure public instance price"),
    ("gcp", "gcp.us-central1", "GCP a2-ultragpu-8g", "Google Cloud public instance price"),
    ("ibmcloud", "ibmcloud.us-south", "gx3d-160x1792x8h100", "IBM Cloud public instance price"),
    ("newcloud", "newcloud.mars", "x1", "NEWCLOUD public instance price"),
])
def test_price_source_names_the_provider_as_it_brands_itself(provider, region, instance, label):
    record = {"system_id": "a100_sxm", "provider_region": region, "instance_name": instance,
              "gpus_per_instance": 8, "instance_hourly_cost": 32, "on_demand": 4,
              "source_url": "https://example.com/prices", "currency": "USD", "unit": "Hrs"}
    data = snapshot_from_rates(provider, [record])
    assert data["offers"][0]["source"]["label"] == label


def coreweave_row(name="NVIDIA HGX B200", price="$68.80", inference="$8.60"):
    cells = [name, "8", "180", "128", "2,048", "61.44", price, "$34.11", inference]
    return ('<h5></h5>'
            '<div class="table-row-v2 w-dyn-item kubernetes-gpu-pricing"><div class="table-grid">'
            + ''.join(f'<div class="table-v2-cell"><div>{cell}</div></div>' for cell in cells)
            + '</div></div><p>Pricing based on GPUs is exclusively applicable to inference platform customers.</p>')


def test_coreweave_keeps_instance_spot_and_restricted_per_gpu_prices_distinct():
    offers = parse_coreweave_prices(coreweave_row())
    assert [(record.gpu_count, record.hourly_cost, record.eligibility) for record in offers] == [
        (8, 68.8, "standard"), (8, 34.11, "standard"), (1, 8.6, "inference_platform")]
    assert offers[1].rate_kind == "spot"
    assert all(record.source.kind == "automated" and record.source.price_date is None for record in offers)
    assert parse_coreweave_prices(coreweave_row(price="Contact sales"))[0].rate_kind == "spot"


def test_coreweave_fails_on_layout_or_eligibility_changes():
    with pytest.raises(ValueError):
        parse_coreweave_prices('<p>Contact sales</p>')
    with pytest.raises(ValueError):
        parse_coreweave_prices(coreweave_row().replace("exclusively applicable", "changed terms"))
    with pytest.raises(ValueError):
        parse_coreweave_prices(coreweave_row(name="NVIDIA L40"))  # not L40S


def test_coreweave_complete_page_contract_rejects_truncation_but_allows_delisting():
    def page(rows):
        return '<html>' + ''.join(coreweave_row(name) for name in rows) + '</html>'

    full = page(["NVIDIA HGX B200", "NVIDIA HGX H200"])
    offers = parse_coreweave_prices(full, complete_page=True)
    assert len(offers) == 6
    assert {record.provider_region for record in offers} == {"coreweave.global"}
    for partial in [full.removesuffix('</html>'), '<html></html>',
                    full.replace('</html>', '<a class="w-pagination-next">Next</a></html>')]:
        with pytest.raises(ValueError):
            parse_coreweave_prices(partial, complete_page=True)
    # A regional split returning repeats product rows rather than being merged.
    with pytest.raises(ValueError, match="Duplicate"):
        parse_coreweave_prices(page(["NVIDIA HGX B200", "NVIDIA HGX B200"]), complete_page=True)
    # Legitimate removal of a product must not revive a seed.
    removed = parse_coreweave_prices(page(["NVIDIA HGX B200"]), complete_page=True)
    curated = {"rented": [record.model_dump(mode="json") for record in offers]}
    result = assemble_offers(curated, {"coreweave": snapshot(removed, {"all": True})}, {})
    assert result.sources["coreweave"].state == "fresh"
    assert result.rented and all(record.system_id == 'b200_sxm' for record in result.rented)


def test_coreweave_reads_every_gpu_row_on_the_captured_page():
    html = COREWEAVE_FIXTURE.read_text()
    published = re.findall(r'<div role="listitem" class="table-row-v2[^"]*gpu-pricing[^"]*"', html)
    parser = CoreWeavePricingParser()
    parser.feed(html)
    assert len(published) == len(parser.rows) == 12
    assert not parser.unrecognized


def test_coreweave_rejects_a_gpu_row_class_it_does_not_recognise():
    row = coreweave_row("NVIDIA HGX H100").replace("kubernetes-gpu-pricing", "gpu-pricing-preview")
    with pytest.raises(ValueError, match="unrecognised layout"):
        parse_coreweave_prices(coreweave_row() + row)
    combined = coreweave_row("NVIDIA HGX H100").replace("kubernetes-gpu-pricing", "gpu-pricing-and-kubernetes-gpu-pricing")
    assert {record.system_id for record in parse_coreweave_prices(coreweave_row() + combined)} == {"b200_sxm", "h100_sxm"}


def test_coreweave_parses_the_captured_single_table_page():
    # Captured 2026-12-22, after the page dropped its regional tables.
    offers = parse_coreweave_prices(COREWEAVE_FIXTURE.read_text(), load_curated_offers().rented, complete_page=True)
    by_key = {(record.system_id, record.gpu_count, record.rate_kind, record.eligibility): record for record in offers}
    assert {record.provider_region for record in offers} == {"coreweave.global"}
    assert by_key[("h200_sxm", 8, "on_demand", "standard")].hourly_cost == 65.12
    assert by_key[("h200_sxm", 8, "spot", "standard")].hourly_cost == 23.68
    assert by_key[("h200_sxm", 1, "on_demand", "inference_platform")].hourly_cost == 8.14
    # The H100 row carries a combined collection class and must not be skipped.
    assert by_key[("h100_sxm", 8, "on_demand", "standard")].hourly_cost == 64.56
    assert by_key[("h100_sxm", 8, "spot", "standard")].hourly_cost == 22.24
    assert by_key[("h100_sxm", 1, "on_demand", "inference_platform")].hourly_cost == 8.07
    # "Contact sales" is never a zero-price offer, and unmapped GPUs are skipped.
    assert ("gb300", 4, "on_demand", "standard") not in by_key
    assert ("gb300", 4, "spot", "standard") in by_key
    assert not any("GH200" in record.instance_name or " L40 " in record.instance_name for record in offers)
    assert len({record.id for record in offers}) == len(offers)


def gcp_sku(description, price, unit="h", group="GPU"):
    return {"skuId": description, "description": description, "serviceRegions": ["us-central1"],
            "category": {"usageType": "OnDemand", "resourceGroup": group,
                         "resourceFamily": "Storage" if group == "LocalSSD" else "Compute"}, "pricingInfo": [{
                "effectiveTime": "2026-10-01T00:00:00Z", "pricingExpression": {
                    "usageUnit": unit, "tieredRates": [{"startUsageAmount": 0, "unitPrice": {
                        "currencyCode": "USD", "units": str(int(price)), "nanos": round((price - int(price)) * 1e9)}}]}}]}


def gcp_components():
    return [gcp_sku("Nvidia Tesla A100 80GB GPU running in Americas", 5),
            gcp_sku("A2 Instance Core running in Americas", .1, group="CPU"),
            gcp_sku("A2 Instance Ram running in Americas", .01, "GiBy.h", group="RAM"),
            gcp_sku("SSD backed Local Storage", .02, "GiBy.h", group="LocalSSD")]


def test_gcp_requires_all_machine_components_and_rejects_ambiguous_prices():
    skus = gcp_components()
    offers = parse_gcp_a2_prices(skus, ["us-central1"])
    assert [record.gpu_count for record in offers] == [1, 2, 4, 8]
    for record in offers:
        assert record.instance_name == f'GCP a2-ultragpu-{record.gpu_count}g'
        assert record.hourly_cost == pytest.approx(record.gpu_count * (5 + 12 * .1 + 170 * .01 + 375 * .02))
    for invalid in [skus[:-1], [*skus, skus[0]]]:
        with pytest.raises(ValueError):
            parse_gcp_a2_prices(invalid, ["us-central1"])
    future_price = gcp_sku("Nvidia Tesla A100 80GB GPU running in Americas", 100)["pricingInfo"][0]
    future_price["effectiveTime"] = "2100-01-01T00:00:00Z"
    skus[0]["pricingInfo"].append(future_price)
    assert parse_gcp_a2_prices(skus, ["us-central1"])[0].hourly_cost == offers[0].hourly_cost


@pytest.mark.parametrize('invalid', ['currency', 'unit', 'region', 'tier'])
def test_gcp_rejects_incomplete_regions_and_incompatible_components(invalid):
    skus = gcp_components()
    expression = skus[0]['pricingInfo'][0]['pricingExpression']
    if invalid == 'currency':
        expression['tieredRates'][0]['unitPrice']['currencyCode'] = 'EUR'
    elif invalid == 'unit':
        expression['usageUnit'] = 'GiBy.h'
    elif invalid == 'tier':
        expression['tieredRates'].append(expression['tieredRates'][0])
    regions = ['us-central1', 'europe-west4'] if invalid == 'region' else ['us-central1']
    with pytest.raises(ValueError):
        parse_gcp_a2_prices(skus, regions)


def test_partial_collection_and_missing_topology_metadata_fail_closed(monkeypatch):
    from tools.api_service.scrapers import offer_collectors

    record = {"collection_partial": True}
    with pytest.raises(ValueError, match='Incomplete provider'):
        snapshot_from_rates('aws', [record])
    monkeypatch.setattr(offer_collectors, 'load_curated_offers', MagicMock(side_effect=ValueError('Invalid metadata')))
    with pytest.raises(ValueError, match='Invalid metadata'):
        snapshot_from_rates('aws', [])


@pytest.mark.asyncio
async def test_collection_job_keeps_last_good_on_partial_projection_then_recovers(monkeypatch):
    from tools.api_service import app as api

    last_good = snapshot([offer()], {"all": True})
    snapshots = {"aws": last_good}
    store = MagicMock()
    store.set_offer_snapshot.side_effect = snapshots.__setitem__
    record = {"system_id": "l40s", "provider_region": "aws.us-east-1", "instance_name": "g6e.xlarge",
              "gpus_per_instance": 1, "instance_hourly_cost": 3, "on_demand": 3,
              "source_url": "https://example.com/aws.json", "currency": "USD", "unit": "Hrs",
              "collection_partial": True}

    async def collect(_session, publish_offers):
        publish_offers("aws", [record])
        return {}, {"aws": None}

    monkeypatch.setattr(api, 'store', store)
    monkeypatch.setattr(api, 'scrape_all_cloud_rates', collect)
    monkeypatch.setattr(api, 'scrape_coreweave_offers', AsyncMock(side_effect=ValueError('Partial page')))
    await api.job_scrape_cloud_rates()
    assert snapshots['aws'] is last_good
    store.set_scrape_error.assert_any_call('offers.aws', 'Incomplete collection; retaining the last complete snapshot.')
    # The legacy source health is independent of complete-offer publication.
    assert not any(call.args == ('offers.aws',) for call in store.mark_scrape.call_args_list)
    record.pop('collection_partial')
    await api.job_scrape_cloud_rates()
    assert snapshots['aws']['offers'][0]['hourly_cost'] == 3
    store.mark_scrape.assert_any_call('offers.aws')


@pytest.mark.asyncio
async def test_other_validation_failures_still_report_only_their_type(monkeypatch):
    from tools.api_service import app as api

    store = MagicMock()

    async def collect(_session, publish_offers):
        publish_offers("aws", [])  # nothing validated at all, not a partial collection
        return {}, {"aws": None}

    monkeypatch.setattr(api, 'store', store)
    monkeypatch.setattr(api, 'scrape_all_cloud_rates', collect)
    monkeypatch.setattr(api, 'scrape_coreweave_offers', AsyncMock(side_effect=ValueError('x')))
    await api.job_scrape_cloud_rates()
    store.set_scrape_error.assert_any_call('offers.aws', 'Offer validation failed (ValueError).')


@pytest.mark.asyncio
async def test_offers_endpoint_is_additive_and_preserves_gpu_price_meaning(monkeypatch):
    from httpx import ASGITransport, AsyncClient

    from tools.api_service.app import app, store

    monkeypatch.setattr(store, "get_curated_offers", lambda: load_curated_offers().model_dump(mode="json"))
    monkeypatch.setattr(store, "get_offer_snapshots", dict)
    monkeypatch.setattr(store, "get_scrape_errors", dict)
    monkeypatch.setattr(store, "get_scrape_times", dict)
    monkeypatch.setattr(store, "get_all_cloud_rates", dict)
    monkeypatch.setattr(store, "get_all_hardware_costs", lambda: {"h100_sxm": {
        "new_usd": 39750, "new_node_usd": 318000, "install_cost_node": 22300}})
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/offers")
        legacy = await client.get("/systems?include=hardware")
        # Expiration must not bring back a superseded manual AWS price; a
        # successful curated reload is not a missing provider snapshot.
        monkeypatch.setattr(store, "get_scrape_times", lambda: {"offers.aws": "old", "offers.curated": "now"})
        expired = (await client.get("/offers")).json()
    assert response.status_code == 200
    assert response.json()["rented"][0]["rate_basis"] == "instance_hour"
    hardware = next(record for record in legacy.json()["systems"] if record["id"] == "h100_sxm")["hardware_cost"]
    assert hardware["new_usd"] == 39750
    assert hardware["new_node_usd"] == 318000
    assert not any(record["provider"] == "aws" for record in expired["rented"])
    assert expired["sources"]["aws"]["state"] == "unavailable"
    assert expired["sources"]["curated"]["message"] == "Manually maintained, dated estimates; not live quotes."


@pytest.mark.asyncio
async def test_startup_serves_curated_data_without_waiting_for_network_and_cancels_cleanly(monkeypatch):
    import asyncio

    from tools.api_service import app as api

    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def slow_collection():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    store = MagicMock()
    load = AsyncMock()
    monkeypatch.setattr(api, "store", store)
    monkeypatch.setattr(api, "load_device_names_from_perf_data", dict)
    monkeypatch.setattr(api, "AsyncIOScheduler", MagicMock())
    monkeypatch.setattr(api, "job_load_hardware_costs", load)
    monkeypatch.setattr(api, "job_scrape_models", AsyncMock())
    monkeypatch.setattr(api, "job_scrape_cloud_rates", slow_collection)
    async with api.lifespan(api.app):
        load.assert_awaited_once()
        await asyncio.wait_for(started.wait(), timeout=1)
        store.close.assert_not_called()
    assert cancelled.is_set()
    store.close.assert_called_once()
