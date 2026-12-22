# SPDX-License-Identifier: Apache-2.0

"""Complete billable offers. No GPU arithmetic or pricing-page browser automation."""

from __future__ import annotations

import os
import re
from datetime import UTC, datetime
from html.parser import HTMLParser

import aiohttp

from ..offers import PriceSource, RentalOffer, load_curated_offers
from .cloud_rates import AWS_PRICING_REGIONS, RateRecord

COREWEAVE_URL = "https://www.coreweave.com/pricing"
GCP_SKUS_URL = "https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus"

# A2 Ultra uses shared A2 CPU/RAM rates. OnDemand also contains DWS and
# reserved SKUs, so both category and the standard-price description must match.
GCP_A2_COMPONENT_SKUS = {
    ("Compute", "GPU"): ("gpu", r"Nvidia Tesla A100 80GB GPU running in .+"),
    ("Compute", "CPU"): ("cpu", r"A2 Instance Core running in .+"),
    ("Compute", "RAM"): ("ram", r"A2 Instance Ram running in .+"),
    ("Storage", "LocalSSD"): ("ssd", r"SSD backed Local Storage(?: in .+)?"),
}

# Provider names as the providers brand themselves; the id is only a fallback.
PROVIDER_LABELS = {"aws": "AWS", "azure": "Microsoft Azure", "gcp": "Google Cloud", "ibmcloud": "IBM Cloud"}

# These aliases describe *different* physical GPUs from the SDK identities used
# by the legacy aggregate feed. Do not inherit those historical approximations.
UNSUPPORTED_VARIANTS = {"p4d.24xlarge", "Standard_ND96asr_v4", "Standard_NC80adis_H100_v5"}


class IncompleteCollection(ValueError):
    """A provider collection missed part of its scope, so it must not replace a complete snapshot."""


def snapshot(offers: list[RentalOffer], scope: dict) -> dict:
    return {"offers": [offer.model_dump(mode="json") for offer in offers],
            "collected_at": datetime.now(UTC).isoformat(), "scope": scope}


def snapshot_from_rates(provider: str, records: list[RateRecord]) -> dict:
    """The provider is fetched once; this is a second view of the raw records."""
    curated = load_curated_offers().rented
    if any(record.get("collection_partial") for record in records):
        raise IncompleteCollection("Incomplete provider collection; retain the last complete snapshot")
    result: dict[tuple, RentalOffer] = {}
    now = datetime.now(UTC)
    managed = set()
    for record in records:
        name = record.get("instance_name")
        if not name or name in UNSUPPORTED_VARIANTS:
            continue
        if record.get("currency") != "USD" or record.get("unit") not in {"Hrs", "1 Hour"}:
            continue
        kind = "spot" if record.get("on_demand") is None else "on_demand"
        prior = next((offer for offer in curated if offer.provider == provider and offer.instance_name == name), None)
        region = record["provider_region"]
        offer = RentalOffer(
            id=f"{provider}:{region}:{name}:{kind}", system_id=record["system_id"], provider=provider,
            provider_region=region, instance_name=name, gpu_count=record["gpus_per_instance"],
            hourly_cost=record["instance_hourly_cost"], rate_kind=kind,
            max_instances_per_replica=prior.max_instances_per_replica if prior else None,
            interconnect=prior.interconnect if prior else None,
            source=PriceSource(kind="automated", label=f"{PROVIDER_LABELS.get(provider, provider.upper())} public instance price",
                               url=record["source_url"], retrieved_at=now, effective_at=record.get("effective_at")),
        )
        key = (region, name, kind)
        # Exact duplicate meters are not separate offers. Never mix a price
        # with the GPU count from a different SKU as aggregate min() can do.
        if key not in result or offer.hourly_cost < result[key].hourly_cost:
            result[key] = offer
        managed.add(name)
    if not result:
        raise ValueError("No validated complete instance offers")
    # Include previously managed shapes so an instance removed by the provider
    # cannot return from the seed catalogue on the next successful refresh.
    if provider == "aws":
        from .cloud_rates import AWS_GPUS_PER_INSTANCE
        managed.update(set(AWS_GPUS_PER_INSTANCE) - UNSUPPORTED_VARIANTS)
    regions = [f"aws.{region}" for region in AWS_PRICING_REGIONS] if provider == "aws" else sorted({r[0] for r in result})
    if provider == "gcp":
        regions.append("gcp.public-reference")
    return snapshot(list(result.values()), {"instances": sorted(managed), "regions": regions,
                                            "rate_kinds": ["on_demand", "spot"]})


COREWEAVE_REGION = "global"


class CoreWeavePricingParser(HTMLParser):
    """Read the published GPU rows, not desktop/mobile price duplicates.

    The provider currently renders pricing in HTML. A schema change produces
    an explicit collector failure instead of guessing at nearby dollar values.
    """

    def __init__(self):
        super().__init__()
        self.depth = 0
        self.row_depth: int | None = None
        self.cell_depth: int | None = None
        self.cell: list[str] = []
        self.cells: list[str] = []
        self.rows: list[list[str]] = []
        self.unrecognized = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag != "div":
            return
        self.depth += 1
        classes = attrs.get("class", "").split()
        # A product listed in more than one CMS collection carries a combined
        # token such as `gpu-pricing-and-kubernetes-gpu-pricing`.
        if any(token == "kubernetes-gpu-pricing" or token.endswith("-and-kubernetes-gpu-pricing") for token in classes):
            self.row_depth = self.depth
            self.cells = []
        elif self.row_depth is not None and "table-v2-cell" in classes:
            self.cell_depth = self.depth
            self.cell = []
        elif self.row_depth is None and "table-row-v2" in classes and any("gpu-pricing" in token for token in classes):
            # Looks like a GPU price row but is not a recognised variant: never
            # skip it silently, or a listed product would vanish from the snapshot.
            self.unrecognized += 1

    def handle_data(self, data):
        if self.cell_depth is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag != "div":
            return
        if self.cell_depth == self.depth:
            self.cells.append(" ".join(" ".join(self.cell).split()))
            self.cell_depth = None
        if self.row_depth == self.depth:
            self.rows.append(self.cells)
            self.row_depth = None
        self.depth -= 1


COREWEAVE_SYSTEMS = {
    "NVIDIA HGX B200": "b200_sxm", "NVIDIA HGX B300": "b300_sxm",
    "NVIDIA GB200 NVL72": "gb200", "NVIDIA GB300 NVL72": "gb300",
    "NVIDIA HGX H100": "h100_sxm", "NVIDIA HGX H200": "h200_sxm",
    "NVIDIA A100": "a100_sxm", "NVIDIA L40S": "l40s",
    "NVIDIA RTX PRO 6000 Blackwell Server Edition (High Memory)": "rtx_pro_6000_server",
    "NVIDIA RTX PRO 6000 Blackwell Server Edition (Standard Memory)": "rtx_pro_6000_server",
}


def parse_coreweave_prices(
    html: str, configurations: list[RentalOffer] | None = None, *, complete_page: bool = False,
) -> list[RentalOffer]:
    parser = CoreWeavePricingParser()
    parser.feed(html)
    if parser.unrecognized:
        raise ValueError("CoreWeave GPU pricing rows use an unrecognised layout")
    # The public page publishes one GPU table with no regional split. Validate
    # that contract before replacing the provider snapshot. Do not hardcode
    # prices or demand that delisted GPUs remain. A regional split returning
    # would repeat product rows, which fails as duplicate offers.
    if complete_page and (
        not html.rstrip().lower().endswith("</html>") or not parser.rows
        or "w-pagination-next" in html or any(len(cells) not in {8, 9} for cells in parser.rows)
    ):
        raise ValueError("CoreWeave pricing page is incomplete or its table contract changed")
    offers = []
    now = datetime.now(UTC)
    region = COREWEAVE_REGION
    for cells in parser.rows:
        if len(cells) not in {8, 9}:
            raise ValueError("CoreWeave GPU pricing layout changed")
        name = cells[0]
        system = COREWEAVE_SYSTEMS.get(name)
        if not system:
            continue  # Unknown GPUs need an explicit, reviewed SDK identity.
        count = int(cells[1].split("^")[0])
        # Published A100 pricing must describe the 80GB variant we simulate.
        if system == "a100_sxm" and cells[2] != "80":
            continue
        slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
        for column, kind, eligibility in [(6, "on_demand", "standard"), (7, "spot", "standard"),
                                           (8, "on_demand", "inference_platform")]:
            if column >= len(cells) or not re.fullmatch(r"\$[\d,]+(?:\.\d+)?", cells[column]):
                continue  # N/A and Contact sales are never zero-price offers.
            gpu_count = 1 if eligibility == "inference_platform" else count
            prior = next((record for record in configurations or [] if record.provider == "coreweave"
                          and record.system_id == system and record.gpu_count == gpu_count
                          and record.eligibility == eligibility), None)
            offers.append(RentalOffer(
                id=f"coreweave:{region}:{slug}:{gpu_count}:{kind}:{eligibility}",
                system_id=system, provider="coreweave", provider_region=f"coreweave.{region}",
                instance_name=f"CoreWeave {gpu_count}× {name}", gpu_count=gpu_count,
                hourly_cost=float(cells[column].removeprefix("$").replace(",", "")), rate_kind=kind,
                eligibility=eligibility,
                max_instances_per_replica=prior.max_instances_per_replica if prior else None,
                interconnect=prior.interconnect if prior else None,
                source=PriceSource(kind="automated", label="CoreWeave public pricing page",
                                   url=COREWEAVE_URL, retrieved_at=now),
            ))
    if not offers:
        raise ValueError("CoreWeave page contains no validated GPU offers")
    if any(offer.eligibility == "inference_platform" for offer in offers) and "exclusively applicable" not in html:
        raise ValueError("CoreWeave inference eligibility terms changed")
    if len({offer.id for offer in offers}) != len(offers):
        raise ValueError("Duplicate CoreWeave GPU rows")
    return offers


async def scrape_coreweave_offers(session: aiohttp.ClientSession) -> dict:
    async with session.get(COREWEAVE_URL, timeout=aiohttp.ClientTimeout(total=30)) as response:
        if response.status != 200:
            raise RuntimeError(f"CoreWeave pricing returned HTTP {response.status}")
        offers = parse_coreweave_prices(await response.text(), load_curated_offers().rented, complete_page=True)
    return snapshot(offers, {"all": True})


def parse_gcp_a2_prices(skus: list[dict], regions: list[str]) -> list[RentalOffer]:
    """Conservative A2 Ultra composition: GPU + vCPU + RAM + bundled Local SSD.

    Other machine families remain explicitly curated until their component
    mappings are implemented and validated. Ambiguous/tiered prices fail closed.
    Public catalogue prices only: never call billingAccounts or private quotes.
    """
    offers = []
    now = datetime.now(UTC)
    for region in regions:
        components: dict[str, list[tuple[float, str, str | None]]] = {key: [] for key in ("gpu", "cpu", "ram", "ssd")}
        for sku in skus:
            category = sku.get("category", {})
            if region not in sku.get("serviceRegions", []) or category.get("usageType") != "OnDemand":
                continue
            match = GCP_A2_COMPONENT_SKUS.get((category.get("resourceFamily"), category.get("resourceGroup")))
            if not match or not re.fullmatch(match[1], sku.get("description", ""), flags=re.IGNORECASE):
                continue
            component = match[0]
            pricing = sorted(
                (item for item in sku.get("pricingInfo", []) if item.get("effectiveTime")
                 and datetime.fromisoformat(item["effectiveTime"]) <= now),
                key=lambda item: item["effectiveTime"],
            )
            if not pricing:
                continue
            current = pricing[-1]
            expression = current.get("pricingExpression", {})
            tiers = expression.get("tieredRates", [])
            expected_units = {"h"} if component in {"gpu", "cpu"} else {"GiBy.h", "GiBy.mo"}
            if expression.get("usageUnit") not in expected_units or len(tiers) != 1 or tiers[0].get("startUsageAmount", 0) != 0:
                continue
            price = tiers[0].get("unitPrice", {})
            if price.get("currencyCode") != "USD":
                continue
            hourly = int(price.get("units", 0)) + int(price.get("nanos", 0)) / 1_000_000_000
            if expression["usageUnit"] == "GiBy.mo":
                hourly /= 730
            if hourly > 0:
                components[component].append((hourly, sku.get("skuId", ""), current.get("effectiveTime")))
        if any(len(matches) != 1 for matches in components.values()):
            raise ValueError(f"Google Cloud region {region} has incomplete or ambiguous A2 Ultra component prices")
        rates = {key: matches[0][0] for key, matches in components.items()}
        for count in (1, 2, 4, 8):
            name = f"a2-ultragpu-{count}g"
            offers.append(RentalOffer(
                id=f"gcp:{region}:{name}:on_demand", system_id="a100_sxm", provider="gcp",
                provider_region=f"gcp.{region}", instance_name=f"GCP {name}", gpu_count=count,
                hourly_cost=count * (rates["gpu"] + 12 * rates["cpu"] + 170 * rates["ram"] + 375 * rates["ssd"]),
                rate_kind="on_demand", source=PriceSource(
                    kind="automated", label="Google Cloud public catalogue: GPU + vCPU + RAM + bundled Local SSD",
                    url=GCP_SKUS_URL,
                    retrieved_at=now, effective_at=max(match[0][2] or "" for match in components.values()) or None,
                ),
            ))
    if not offers:
        raise ValueError("Google Cloud catalogue has no unambiguous complete A2 Ultra prices; component mapping requires validation")
    return offers


async def scrape_gcp_offers(session: aiohttp.ClientSession) -> dict:
    key = os.environ["GCP_BILLING_API_KEY"]
    skus = []
    token = ""
    seen = set()
    while True:
        params = {"currencyCode": "USD", "pageSize": "5000", "pageToken": token}
        try:
            async with session.get(GCP_SKUS_URL, params=params, headers={"X-Goog-Api-Key": key},
                                   allow_redirects=False, timeout=aiohttp.ClientTimeout(total=60)) as response:
                if response.status != 200:
                    raise RuntimeError(f"Google Cloud public catalogue returned HTTP {response.status}")
                data = await response.json()
        except (aiohttp.ClientError, TimeoutError):
            # Transport exceptions may contain request details; never expose credentials.
            raise RuntimeError("Google Cloud public catalogue request failed") from None
        if (not isinstance(data, dict) or not isinstance(data.get("skus"), list)
                or any(not isinstance(sku, dict) for sku in data["skus"])
                or not isinstance(data.get("nextPageToken", ""), str)):
            raise ValueError("Google Cloud public catalogue returned an invalid page")
        skus.extend(data["skus"])
        token = data.get("nextPageToken", "")
        if not token:
            break
        if token in seen:
            raise ValueError("Repeated Google Cloud pagination token")
        seen.add(token)
    regions = [region.strip() for region in os.getenv("GCP_PRICING_REGIONS", "us-central1").split(",") if region.strip()]
    offers = parse_gcp_a2_prices(skus, regions)
    return snapshot(offers, {"instances": [f"GCP a2-ultragpu-{count}g" for count in (1, 2, 4, 8)],
                             "regions": [f"gcp.{region}" for region in regions] + ["gcp.public-reference"],
                             "rate_kinds": ["on_demand"]})
