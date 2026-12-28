# aicostings

GPU and LLM pricing API for AI infrastructure cost modelling.

## Overview

aicostings provides live pricing data for frontier LLM APIs and GPU cloud
compute. It scrapes pricing from multiple providers on a schedule, caches
results in Valkey, and serves them via a REST API.

**Endpoints:**

| Endpoint | Description |
|---|---|
| `GET /models` | Frontier LLM API pricing ($/M tokens, by provider and tier); `?source=merged\|openrouter\|litellm` selects a feed |
| `GET /systems` | GPU pricing (cloud $/hr by provider.region, hardware new/used range) |
| `GET /offers` | Versioned complete rental-instance and purchase-server offers, collection status and provenance |
| `GET /health` | Service status (last scrape timestamps, staleness flags) |
| `GET /metrics` | Prometheus / OTLP-JSON metrics (requires the `otel` extra) |
| `GET /mcp` | MCP over SSE, exposing the API as tools (requires the `mcp` extra) |
| `GET,POST,DELETE /mcp/http` | The same MCP tools over streamable HTTP |

The GPU system catalog and vendor display names in `/systems` come from the
aisim SDK (via the shared `configiq.systems` module), so aicostings and
the aisimulators API never drift on which GPUs exist or how they're named.

## Quick start

This service depends on the in-tree [`configiq`](../configiq-py) package (a uv
path dependency) and on the aisim SDK wheels published by the Red Hat
fork. The SDK's Rust-compiled core is currently **manylinux x86_64 only**, so a
full install (and the test suite) runs on x86-64 Linux or in the container.

```bash
# Install with the shared lib, SDK wheels, and dev + observability extras.
uv sync --extra dev --extra otel --extra mcp

# Start Valkey (requires podman or docker)
podman run -d --name valkey -p 6379:6379 registry.redhat.io/rhel9/valkey-8

# Run the API server
uv run python -m tools.api_service.app

# Run tests
uv run pytest -v
```

The API will be available at `http://localhost:8080`.

### Container

The image bundles the shared `configiq` package, so its build context is the
repository root:

```bash
podman build -f services/aicostings/Containerfile -t aicostings .
# or, with Valkey, via compose from this directory:
podman compose up --build
```

On Kubernetes, the site chart (`deploy/chart`) runs this service and a Valkey
store by default, and points `VALKEY_URL` at the store's Service. The store is a
cache: it sits on no volume, so a restart re-scrapes. The Red Hat Valkey image
carries no password and defaults to loopback, so the chart starts it with
`--bind 0.0.0.0 --protected-mode no` behind a ClusterIP Service.

## Data sources

### Frontier model pricing

Two peer pricing feeds plus a curated override layer. Every model in the
response carries a `source` field so callers can trace where a price came from,
and `GET /models?source=` serves a single feed or the merged view:

- **OpenRouter** (`GET https://openrouter.ai/api/v1/models`) — `source="openrouter"`;
  structured pricing for 100+ models.
- **LiteLLM public cost map**
  ([official JSON](https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json)) —
  `source="litellm"`; fetched automatically without credentials. The map is keyed
  by model ID; only chat records with valid input/output token rates are used.
  USD/token is converted once to USD/million tokens. Malformed or unusably empty
  refreshes report a source error rather than replacing that source's cached prices.
- **Curated YAML overrides** (`data/model-overrides.yaml`, optional) —
  `source="override"`; adds models missing from both feeds and corrects
  individual fields.
- **Bundled price snapshot** (`data/model-catalogue.yaml`) — `source="snapshot"`;
  the whole hosted-model catalogue of a `SCRAPING_MODE=curated` install, which
  cannot reach the feeds. It is never merged under live data, because a live
  feed is always fresher than a dated snapshot. Overrides patch it the same way
  they patch a feed. Every record carries the snapshot's `as_of` date as
  `updated_at`, `/models` reports the oldest record's date as its own, and the
  catalogue is `stale` once that date is more than 120 days old, however
  recently the service started.

  *Which offers are in it* follows a stated rule, not a hand-picked list
  (`data/model-catalogue-selection.json` records the result and the reason for
  each offer):

  1. **tested**: every model ConfigIQ measures (`approvedModels` and
     `huggingFaceModels` in `public/config.json`, and the default models);
  2. **known**: every model both simulators can size (the intersection of the
     AISim and BLIS catalogues, recorded with their versions in
     `scripts/curated-hosted-models/simulator-models.json`);
  3. **baseline**: the hosted comparison models the application itself names
     (`FRONTIER_MODELS`), since a closed model has no checkpoint to match.

  Tested and known models are matched to offers with the same function the
  Hybrid page uses (`resolveHostedPricing`), restricted to the offers the page
  accepts as standard token prices. The snapshot therefore holds exactly the
  prices the page would pick, never one it would reject, and a serving-format
  variant (an NVFP4 or FP8 build) resolves to the checkpoint's offer as it does
  on the page. A model with no hosted offer is listed under `uncovered` in the
  selection rather than dropped, so a gap is visible. Every tested model has an
  offer; what remains uncovered is a few simulator-known models with no
  hosted counterpart and the application's stale Gemini baselines. Models whose
  reasoning tokens are priced separately are not priceable and are never
  selected.

  To refresh, regenerate the selection and then the records:

  ```bash
  npx tsx scripts/curated-hosted-models/cli.ts --refresh-simulators   # when a simulator pin changes
  npx tsx scripts/curated-hosted-models/cli.ts
  cd services/aicostings && uv run python -m tools.refresh_model_catalogue
  ```

  Review the diff like any data change; it is never run at build or runtime.

The default `merged` view is a union keyed by model id. On a duplicate id the
precedence is **overrides > OpenRouter > LiteLLM**. Overrides are applied as
*field-level patches* — an override overlays only the fields it specifies onto
the matching scraped record, so unspecified fields keep tracking the live feeds;
an override for an id neither feed has is a full add.

OpenRouter's optional `hugging_face_id` is retained alongside the offer `id`.
Hybrid Savings uses this checkpoint identity ahead of name/slug aliases when
present, preventing base, Instruct, distilled or different-version checkpoints
from being silently substituted. Older records without this metadata retain
strict legacy matching. The source's offer ID and pricing provenance do not change.

Model records additionally retain `model_author`/`serving_provider` when known,
separate `max_input_tokens`, `max_output_tokens`, `max_context_tokens`, and
normalized `billing` metadata. `billing.currency` is USD, `request_price` is
USD/request, cache rates and input/output tier rates are USD/million tokens.
`billing.overrides` is ordered, with a strictly exceeded `min_prompt_tokens`
threshold and partial `input_per_million`, `output_per_million`, `request_price`,
`input_cache_read_per_million`, and `input_cache_write_per_million` fields. Alternative
cache write retention pricing is flagged as unsupported where applicable.
OpenRouter overrides retain feed order; LiteLLM's standard
`*_cost_per_token_above_<N>k_tokens` fields are sorted by increasing threshold.
Alternate batch/priority/flex rates are not standard-tariff overrides. Unhandled
conditions or additional charges are recorded in `billing.unsupported` so Hybrid
Savings can exclude them rather than silently assuming the base tariff. Cache
metadata is not an inferred discount. OpenRouter's catalogue does not identify
a guaranteed serving endpoint, so `serving_provider` is null. Existing base-rate,
provider, source-selection and merge-precedence fields remain compatible.

### Cloud GPU pricing

Credential-free providers (Azure, AWS, Vast.ai, IBM Cloud) run out of the box. The
remaining providers require a per-provider API key and only run when their
environment variable is set (see [Configuration](#configuration)) — until then
they're skipped, so `/health` only ever reports providers actually being
scraped. GCP A2 Ultra collection has been validated against the public catalogue
in `us-central1`. The other key-gated providers still have **unverified**
response parsing; validate with a real key before trusting their output.

| Provider | Method | Status |
|---|---|---|
| Azure | Retail Prices API | Implemented (no key) |
| AWS | Price List bulk JSON (on-demand; spot deferred) | Implemented (no key) |
| CoreWeave | Public HTML pricing page | Complete offers only; validates the reviewed single-table layout and inference terms; changes outside these checks still require review |
| Vast.ai | Public marketplace API (spot-style median) | Implemented (no key) |
| RunPod | GraphQL API | Key-gated, parsing TODO |
| Lambda Labs | Cloud API | Key-gated, parsing TODO |
| GCP | Cloud Billing Catalog API | Key-gated A2 Ultra on-demand component prices; live-validated in `us-central1` with a real-response regression fixture |
| Scaleway | Product catalog API | Key-gated, parsing TODO |
| IBM Cloud | Global Catalog pricing (public) | Implemented (no key): on-demand and spot for the reviewed L4, L40S, A100 80 GB PCIe, H100 and H200 profiles in every region the profile is offered |

AWS covers on-demand only; spot pricing needs an AWS account
(`DescribeSpotPriceHistory`) and is a deliberate follow-up.

### Hardware purchase costs

- `new_usd`: curated YAML (`data/hardware-costs.yaml`), manually updated
  quarterly. Flagged as indicative in the API response.
- `used_usd`: eBay completed listings (to be implemented).

### Complete infrastructure offers

`GET /offers` has `schema_version: 1`, `rented`, `purchased` and per-collector
`sources`. It is additive: `/models`, `/sources` and the per-GPU meanings in
`/systems` are unchanged. `/systems?include=hardware` additionally retains
`new_node_usd` and `install_cost_node` where the original dataset provides them;
these do not change `new_usd` into a server price.

- Rentals identify an exact provider, region, SKU, GPU system/count, USD
  **whole-instance-hour** price, rate kind, eligibility and known deployment
  constraints. Never divide an 8-GPU instance price to create a rentable 1-GPU
  shape. Spot, Capacity Block and inference-platform-only rates are returned distinctly and
  excluded from Hybrid Savings' general rental selector.
- Purchases identify a **complete server**, GPU count, purchase/installation
  costs and what the estimate includes. Unknown installation costs remain null
  so the calculator can apply its explicit installation assumption.
- Each record distinguishes automated collection from curated estimates.
  Price/effective dates are nullable and separate from retrieval time. Reloading
  a YAML estimate does not make its price new.
- AWS/Azure reuse the existing collection requests, retaining exact SKUs and
  instance totals before the legacy per-GPU aggregation. GPU variants that do
  not match a supported simulated system are excluded from complete offers,
  rather than inheriting approximate legacy aliases (for example A100 40 GB
  versus 80 GB, or H100 NVL versus SXM).
- Azure's Retail Prices API throttles per client, and every restart starts a
  scrape, so a request answered with HTTP 429, a server error or a transport
  failure is retried up to four times: a server-supplied `Retry-After` (or
  `x-ms-ratelimit-retailprices-retry-after`) is honoured in full, otherwise the
  wait doubles from 15 seconds. A requested delay above 90 seconds, or any other
  client error, fails that SKU without retrying early. A SKU that still fails
  leaves the collection partial, which retains the last complete offer snapshot
  as stale, reports `Incomplete collection; retaining the last complete
  snapshot.` for `offers.azure`, and names the failed SKUs in the log. The IBM
  Cloud collector shares the same retry logic.
- CoreWeave prices refresh from the public page. GPU identity mappings and
  topology constraints still require review; they are not inferred from price.
  The page publishes a single GPU table with no regional split, so collected
  offers use `provider_region: coreweave.global` and replace the whole
  provider scope, including the older `coreweave.north-america` estimates.
  Collection requires a complete document, rows of the reviewed column count and
  no unhandled pagination. A truncated or inconsistent page retains the
  last-good snapshot as stale rather than publishing a partial replacement.
  A product removed from the page is dropped; a regional split returning
  repeats product rows and fails as duplicate offers until reviewed. These
  checks cannot detect every possible provider-side omission in an otherwise
  valid page.
- IBM Cloud reads the public Global Catalog, which needs no API key (do not
  add `IBMCLOUD_API_KEY` to a deployment: nothing reads it). Each reviewed VPC
  GPU profile has a pricing plan with one deployment per region, and only the
  regions the profile itself lists as available are published (a plan can price
  regions the profile is not offered in); the
  whole-instance `instance-hours-<profile>` meter is the on-demand price and
  `spot-<profile>` is the spot price when the catalogue publishes one (A100 has
  none, so none is invented). Offers are `provider_region: ibmcloud.<region>`,
  priced per instance, never divided. The profile-to-GPU table
  (`IBMCLOUD_PROFILES`, checked on every collection against each profile's own
  catalogue GPU model and count) and `data/gpu-id-mapping.yaml` are reviewed, not
  inferred from profile names: the A100 profiles are described by the catalogue
  as A100 PCIe 80 GB and map to the PCIe system, and
  Gaudi 3, B300 and V100 profiles are excluded because the catalogue does not
  list them or the SDK has no matching system. A meter that is missing, tiered,
  non-USD, not one instance-hour, non-positive or outside its effective window
  (on the price list or on a selected meter) fails the whole collection, retaining the last complete snapshot as stale.
  Price documents carry an effective window (monthly at the time of writing), so
  a refresh outside the published window fails rather than serving an expired
  price. Duplicate catalogue deployments for a region
  are accepted only when their prices are identical. Throttled and server-error
  responses are retried with `Retry-After`; other failures are not.
- GCP currently composes only A2 Ultra on-demand GPU, vCPU, RAM and bundled
  Local SSD charges. Missing, ambiguous or tiered components in any configured
  region fail the whole collection, retaining the last complete snapshot.
  Monthly SSD prices use 730 hours/month. The real-response regression fixture
  was collected on 2026-11-03 in `us-central1`; the complete catalogue was fetched
  with pagination, not just the fixture subset. Component identity requires the
  standard SKU description and resource category: A2 CPU/RAM prices are shared,
  while DWS, reserved, other GPU variants and other families' SSD rates are
  excluded even when Google labels them `OnDemand`. Other GCP shapes remain
  clearly curated, not automatically priced. Prices do not guarantee available
  GPU capacity. The collector never accesses billing-account/private contract APIs.
  The API key is sent in a header, never a query string; redirects and malformed
  catalogue pages fail the collection without publishing partial prices.

`data/infrastructure-offers.yaml` centralises the former Hybrid Savings
catalogue (28 rental references and 19 complete-server estimates). It is
manually maintained, **not** a live quote feed. Its historic server estimates
are preserved rather than silently replaced by inconsistent figures from the
older `hardware-costs.yaml` per-GPU dataset (for example H100/H200 nodes).
Maintainers should reconcile those estimates against commercial quotes.
Hybrid Savings no longer imports a frontend price snapshot.

Successful collections atomically replace each provider's declared scope.
Removed offers cannot reappear from curated seed data within that scope.
Failed refreshes retain the last-good snapshot, explicitly stale, for up to
seven days. After expiry the provider becomes unavailable; the API does not
silently resurrect superseded curated prices. Prices older than 25 hours are
stale even if no error was recorded. `/health` reports collector errors too.

**Rollout:** deploy this service first and verify `/offers`, then deploy the
frontend. An older service's HTTP 404 produces an actionable upgrade message,
not a local-data fallback. Hosted pricing and other tools keep their existing
API paths. Hybrid Savings fetches offers separately and reuses sizing results
when only prices change. Its former effective $500/month rental supporting-
infrastructure allowance is now an explicit editable Cost sources assumption;
it is not added to the cloud provider's list rate. Cluster Cost defaults and
Routing Economics are unchanged.

### System coverage

A result page can only cost a deployment on a system the offer catalogue
prices. `data/system-coverage.yaml` states, for every GPU system either
simulator can size, whether the bundled catalogue prices the rented path (a
standard on-demand offer) and the purchased path (a complete server), and why not
when it does not. `tests/unit/test_system_coverage.py` holds that file to the
offers in both directions and to `tests/fixtures/simulator-systems.json`, a
snapshot of each simulator's systems and stated board power, so a system that
gains a simulator or loses its prices is a visible change in the pull request
that causes it. It also fails when two sources disagree about a GPU's board
power: the same GPU must cost the same electricity whichever simulator sized it.

When the AISim SDK or BLIS pin moves, refresh the snapshot against a running
aisimulators service, review the diff, and declare any new system:

```bash
uv run python -m tools.refresh_simulator_systems --url http://localhost:7860
```

Collectors can publish more offers at run time than the bundled catalogue holds;
the coverage file describes what an install with no egress serves.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `VALKEY_URL` | `valkey://localhost:6379/0` | Valkey connection URL |
| `SCRAPING_MODE` | `all` | How much of the public feeds this deployment may reach: `all` scrapes every configured provider on schedule; `curated` makes no outbound request, serves only what ships in the image (curated model overrides, the curated offer catalogue, the hardware cost seed) and replaces the catalogue, cloud rates and provider offers a previous mode left in the store; `none` refreshes nothing and serves the store as it stands, so it needs a store that already has data — one another deployment fills, or an earlier `all`/`curated` run's cache. A fresh store stays empty. Model catalogues expire 25 hours after their last write, and cloud rates, hardware entries and offer snapshots after seven days (the curated offer catalogue after 30); reads do not renew them, so a store nothing refreshes empties on that schedule. Any other value stops the process at start-up. |
| `AWS_PRICING_REGIONS` | `us-east-1,us-west-2` | Comma-separated AWS regions to scrape GPU on-demand prices for |
| `RUNPOD_API_KEY` | _(unset)_ | Activates the RunPod scraper (parsing TODO) |
| `LAMBDA_API_KEY` | _(unset)_ | Activates the Lambda Labs scraper (parsing TODO) |
| `GCP_BILLING_API_KEY` | _(unset)_ | Backend-only key activating public A2 Ultra catalogue collection; restrict to the Cloud Billing API |
| `GCP_PRICING_REGIONS` | `us-central1` | Regions for the conservative GCP A2 Ultra component mapping |
| `SCALEWAY_SECRET_KEY` | _(unset)_ | Activates the Scaleway scraper (parsing TODO) |

## Architecture

- **FastAPI + Pydantic** — REST API
- **APScheduler 3.x** — embedded async scheduler (`AsyncIOScheduler`)
- **aiohttp** — concurrent provider fetches
- **Valkey** — data store with TTL-based staleness
- **configiq** — shared GPU system catalog, OpenTelemetry wiring, and MCP mount
  (observability + MCP are optional extras; the app degrades gracefully without them)

### Observability

With the `otel` extra installed, the app emits OpenTelemetry traces (OTLP HTTP to
`OTEL_EXPORTER_OTLP_ENDPOINT`, default `http://localhost:4318`) and exposes
`/metrics` in either Prometheus text or OTLP-JSON format (content-negotiated via
the `Accept` header). Alongside the standard HTTP/process instruments, aicostings
records domain metrics for scrape health: `costings.scrape.total`,
`costings.scrape.duration`, and `costings.scrape.records`, each labelled by
source.

All pricing data is scraped on schedule and cached in Valkey. API endpoints
read directly from Valkey with no outbound calls at query time.

**Scrape schedule:**

| Interval | Sources |
|---|---|
| 24 hours | Cloud GPU rates, hosted model pricing (OpenRouter + LiteLLM) |
| 7 days | Hardware costs (curated YAML) |

Curated datasets load at startup. Provider collections start immediately in the
background, without blocking API availability on a large AWS catalogue download.
Existing snapshots remain readable with their own freshness status; on a first
boot hosted prices may be empty until collection finishes. Shutdown cancels the
initial refresh before closing its store.

## API reference

The running service publishes its OpenAPI specification at `/openapi.json`
and interactive API documentation at `/docs`.

## Project structure

```text
data/
  gpu-id-mapping.yaml      # provider GPU name → AIC system ID
  hardware-costs.yaml      # GPU purchase prices (curated)
  infrastructure-offers.yaml # complete rental/server estimates (curated)
tools/
  api_service/
    app.py                 # FastAPI application + scheduler
    valkey.py              # Valkey client wrapper
    offers.py              # complete-offer schemas and snapshot assembly
    scrapers/
      models.py            # OpenRouter + LiteLLM cost map + curated overrides
      cloud_rates.py       # per-provider cloud rate scrapers
      offer_collectors.py  # whole-instance projection, CoreWeave and GCP
      hardware_costs.py    # hardware cost loader
tests/
  unit/                    # unit + integration tests
  fixtures/                # sample API responses for tests
Containerfile
compose.yml
```

## License

Apache License 2.0. See [LICENSE](../../LICENSE).
