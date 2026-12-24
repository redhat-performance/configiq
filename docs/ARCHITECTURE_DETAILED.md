# Detailed architecture

This document describes the current ConfigIQ architecture. The frontend is a
Next.js 16 App Router application; GPU sizing and performance calculations are
provided by the AISimulators service rather than a client-side inference engine.

See [architecture.md](./architecture.md) for the short version and
[DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md) for UI conventions.

## System overview

```text
Browser
  |
  v
Next.js App Router
  |-- pages and interactive components
  |-- same-origin /api route handlers
  |     |-- AISimulators proxy and response adapters
  |     |-- aicostings proxies
  |     |-- deployment artifact proxies
  |     |-- model config lookup (configured model source)
  |     `-- application metrics, capabilities, and health
  |
  `--> AISimulators REST service
       `-- aisim SDK: GPU sizing, performance, and memory estimation

Next.js server routes --> aicostings REST service
                          `-- cloud GPU, hardware, and hosted-model pricing

Next.js server routes --> aimanifests REST service
                          `-- deployment artifacts rendered from an evaluated
                              engine section
```

In production, deployment is managed outside this repository for the public
hosts, and by the charts in `deploy/chart` and `plugin/chart` for Kubernetes
installs. The public host contract is a standalone Next.js container plus the
two Python services, typically behind nginx; the Kubernetes and dashboard
shapes are described below. See [RELEASE_PROCESS.md](./RELEASE_PROCESS.md),
[kubernetes-install.md](./kubernetes-install.md) and
[community-plugin.md](./community-plugin.md).

## Frontend structure

| Area | Location | Responsibility |
|---|---|---|
| App Router pages | `app/*/page.tsx` | Route-level composition |
| App shell | `components/layout/AppShell.tsx` | PatternFly page, masthead, and sidebar |
| Predict workflow | `app/predict/` | Explicit `/api/predict` performance requests and result display |
| Recommend workflow | `app/recommend/` | GPU sizing requests, including streamed progress |
| Simulator setting | `contexts/SettingsContext.tsx`, `app/settings/` | Persisted global simulator selection for Predict, Recommend, KV cache, and Hybrid Savings |
| KV cache calculator | `app/kv-cache/` | `/api/memory` requests and memory breakdown display |
| Catalog hook | `lib/hooks/useCatalog.ts` | Same-origin GPU, model, and backend catalog |
| Costings hook | `lib/hooks/useCostings.ts` | Same-origin pricing and health data |
| Complete offers hook | `lib/hooks/useInfrastructureOffers.ts` | Validated whole-instance/server prices; isolated from the shared pricing cache |
| Benchmark comparison | `app/validation/compare/` | Red Hat and InferenceX benchmark filters, every compatible simulator's predictions, and PatternFly flip-tile charts |
| API adapters | `lib/api/` | Request shapes, response normalization, and error handling |
| Legacy catalogs | `lib/gpu-math/` | Historical static data and types; no new sizing formulas |

React components own presentation and user interaction. They should not contain
GPU sizing formulas or call external service URLs directly from the browser.

## Dashboard embedding

The same site runs standalone or framed by an OpenShift AI dashboard. Embedding
is runtime configuration (`CONFIGIQ_EMBED_ORIGINS`) plus a browser handshake; it
is not iframe detection, a hostname check or a second build.

```mermaid
flowchart LR
  subgraph browser["Browser"]
    console["Dashboard console"]
    frame["ConfigIQ iframe"]
  end
  dash["rhods-dashboard"]
  cm["community-plugins-config"]
  plugin["configiq-plugin<br/>static bundle"]
  site["configiq-site<br/>Next.js"]
  aisi["configiq-aisimulators"]
  aim["configiq-aimanifests"]
  aic["configiq-aicostings"]
  vk["configiq-valkey"]
  k8s["Kubernetes API"]

  cm -. "registration" .-> dash
  console --> dash
  dash -- "/_mf/configiq" --> plugin
  console -- "renders" --> frame
  frame --> site
  site --> aisi
  site --> aim
  site --> aic
  aic --> vk
  frame -. "capabilities, navigation, deploy" .-> console
  console -- "/api/k8s<br/>signed-in user" --> k8s
```

| Component | Location | Responsibility |
| --- | --- | --- |
| Protocol | `shared/embed-protocol/` | Channel name, schemas, origin rule, configuration and review TTL |
| Site configuration | `lib/embed/config.ts`, `app/api/integration/route.ts` | Parse the exact-origin allow-list and report `standalone` or `embedded` |
| Site bridge | `lib/embed/bridge.ts`, `components/embed/` | Probe, validate and pin the reply; hide and restore chrome; move offered links |
| Plugin entries | `plugin/src/tools.ts`, `plugin/extensions.ts` | One navigation entry and one route per site path |
| Parent adapter | `plugin/src/adapter.ts` | Frame and origin checks, capability reply, navigation offer, operation dispatch |
| Kubernetes operations | `plugin/src/operations.ts` | Discovery, projects, access reviews, dry-run review, create, status |
| Deploy UI | `components/deploy/` | Review dialog and standalone manifest download |

The site imports nothing from `plugin/` in shipped code; its embed tests import
the adapter on purpose, to prove the seam without a dashboard. The plugin
imports `shared/` and its own `src/`. The deployment gate is `canDeploy` from the
pinned capability reply, not whether the deployment can render a download. The
object to create is rendered by `POST /deploy` in the aimanifests service, reviewed through
the dashboard proxy, and submitted unchanged. See
[embedded-deployment.md](./embedded-deployment.md) for the message contract and
[community-plugin.md](./community-plugin.md) for install and operations.

## Request flows

### Predict performance

1. `app/predict/Performance.tsx` builds an explicit model, system, workload,
   backend, simulator, and parallelism request. The simulator comes from the
   global Settings selection. BLIS P/D predictions also include the chosen
   network fabric and per-pool settings.
2. `lib/api/estimate-adapter.ts` posts it to `/api/predict?include=config,memory`.
3. The Next.js route delegates to `lib/api/predict-proxy.ts`, which calls the
   AISimulators `/predict` endpoint server-side.
4. The adapter normalizes timing, memory, serving configuration, and warnings
   into the `InferenceConfigResult` shape used by the page.
5. With `include=memory`, the response carries the memory the run's own pools
   hold. Each record describes one GPU; a disaggregated worker also states its
   own peak, and the headline figure is the larger per-GPU peak. A run that
   reports no pool memory says so rather than borrowing another simulator's
   answer.

### KV cache memory

1. `app/kv-cache/KvCacheCalc.tsx` sends the model, system, workload,
   parallelism, backend, simulator, and memory-fraction choice to `/api/memory`.
2. `lib/api/kv-cache-calc.ts` forwards the request to AISimulators `/memory` and
   normalizes the per-rank summary, the four-bucket per-GPU breakdown, warnings,
   and simulator provenance. A memory fraction the view does not state is
   omitted, so the simulator's own default applies and the response reports the
   setting as unstated.
3. The page renders the size one rank (one GPU) holds, labels the result with
   the simulator that answered, and never accepts a response that names a
   different simulator than the request.

### Saved candidate memory

1. A Pareto row is saved with no memory, because a sweep reports none. The
   entry keeps the engine section the row was evaluated with.
2. When the saved results page opens, `lib/comparison/memory-backfill.ts` sends
   each unsized candidate's section, role, simulator, and workload to
   `/api/memory/engine`, once per role of the deployment.
3. `lib/api/engine-memory.ts` forwards them to AISimulators `/memory`, which
   reads the limits from the section, and refuses an answer that names another
   simulator or role.
4. The page fills only the figures still missing from the stored set, matched by
   entry id, and shows "Estimating…" or "Not estimated" with the reason in the
   meantime. Decision: [2026-12-23-saved-candidate-memory.md](decisions/2026-12-23-saved-candidate-memory.md).

### Recommend sizing

1. The recommend page sends a validated request to `/api/recommend`.
2. `lib/api/recommend.ts` calls AISimulators `/recommend` and normalizes the
   selected configuration, simulator provenance, topology, phases, throughput,
   and any memory data the selected simulator provides.
3. Streaming clients request `text/event-stream`; the route emits one
   `completed` event. The service owns the GPU search window for both
   simulators, so the browser never replays windows or forwards candidate
   bounds. AISim resolves its fit floor and a wide first window
   server-side, refines below a feasible candidate and grows after a
   no-candidate window under one request-wide time budget; BLIS performs one
   bounded aggregate TP search, plus a bounded P/D grid when a fabric is
   selected, and returns the actual search summary.

### Catalog and pricing

1. `useCatalog` calls `/api/catalog`.
2. The catalog route discovers simulators from `/simulators`, then fetches each
   simulator's `/systems`, `/models`, `/backends`, and `/networks` and folds
   identity, the default flag, description, and capabilities into one
   `simulators` list. The response is `{ simulators, timeoutSeconds }`.
   `useCatalog` derives the page's top-level defaults (GPUs, models, specs,
   backends, fabrics, objectives) from the default simulator's entry, and also
   builds a per-simulator support map. Sizing pages then render the selected
   simulator's models, systems, networks, and objectives when it has a support
   entry, falling back to those top-level defaults only when it does not — so a
   non-default selection does not show the default simulator's capabilities.
   An unavailable non-default simulator stays listed with `available: false`
   and empty capability lists, rather than being dropped; an unavailable
   default simulator makes the route return 502, because every page that lists
   models or systems needs that entry. The legacy top-level `systems`,
   `models`, `backends`, `networks`, and `objectives` fields with
   `simulators: []` are returned when no simulator descriptors are available:
   either an older service without `/simulators`, or a current service whose
   `/simulators` failed or returned no valid descriptors while its unscoped
   catalogue succeeded. The response shape alone does not prove the upstream
   predates `/simulators`. The network list supplies fabrics for BLIS P/D
   predictions; AISim does not consume it. This same-origin response shape
   ships with the frontend that reads it. When one ConfigIQ instance uses
   another's `/api/catalog` as its gateway, upgrade the downstream reader
   first: the newer route accepts an older upstream's legacy lists, but an
   older downstream expects lists the reduced response no longer sends.
3. `useCostings` calls `/api/costings/models`, `/api/costings/systems`, and
   `/api/costings/health`. Hybrid Savings, GPU explorer and Cost sources are
   available without the Experimental toggle and load prices once settings are
   ready. Hybrid Savings uses the models-only scope, omitting the legacy systems-pricing
   request; the Cost sources page and GPU explorer use the full scope. Cluster cost
   and Routing economics keep their existing Experimental guards. Caches are
   isolated by pricing source and scope. Empty/stale startup data retries after
   one minute, while healthy data retains the usual one-hour cache lifetime.
4. Those routes proxy the aicostings service; pricing data is not part of the
   AISimulators sizing response.
5. Hybrid Savings separately reads `/api/costings/offers` → aicostings `/offers`.
   The versioned feed supplies complete rental/server records and provenance,
   replacing frontend price arrays. Price refreshes rejoin the current sizing
   results without rerunning simulation. Missing/incompatible feeds show an
   explicit warning, never a hidden local price fallback. Curated server and
   uncovered rental estimates remain centralised in the backend and labelled.
   General rental selection excludes Spot, Capacity Blocks and inference-only
   offers. Backend source status and transport refresh errors remain distinct;
   degraded sources retry after one minute instead of the healthy one-hour TTL.
   Manual rental choices use provider, region, SKU, topology and billing terms,
   so changing a collector ID or price does not discard a still-valid choice.
6. Hybrid Savings sends the Settings simulator and backend version with each
   sizing request, narrows the catalogue using simulator capabilities, and
   rejects results from a different simulator. Cost formulas remain client-side;
   performance and GPU sizing remain service-owned.

### Benchmark comparison

1. The comparison page requests benchmark rows through the same-origin
   `/api/validation/benchmark` route. `mode=resolve` validates and repairs a
   selection and returns effective filters, filter options, measured runtime
   configurations, adjustment reasons, an unavailable reason, and
   `versionFallback`; `mode=data` returns the aggregated benchmark rows for a
   resolved selection, plus `benchmarkVersion` / `inferencexVersion` reporting
   the normalized release each source's matched rows use.
2. The route reads the public Red Hat Hugging Face Parquet files and the
   InferenceX measured snapshot through server-side configuration. It caches
   both sources for five minutes and derives filter options from their union.
   Measured runtime configurations retain their source and serving settings; a
   selection returns only its own source's rows. If either dataset fails to
   load, measurements from the other remain available.
3. The page starts from the shared model and GPU defaults, with input tokens,
   output tokens, and tensor parallel size blank. The user can choose any one
   workload field first; the other two option lists narrow to workload tuples
   measured for the current model, GPU, backend, version, and selected values.
   Runtime configurations become available after all three workload fields are
   selected. Serving backend and version come from Settings and are never
   repaired implicitly: a backend/version the benchmark did not measure produces
   an explicit empty state linking to Settings. When Settings leaves the version
   at the simulator default, the resolver uses the newest measured release for
   that backend and GPU and explains the substitution via `versionFallback`.
4. Changing the model or GPU clears the workload fields so the user can choose
   among that selection's measured tuples. Invalid supplied selections, such as
   values from an older shared link, repair to the nearest measured value. The
   model is never changed silently; the GPU repairs only when the model has no
   data there. Every repair is returned as an adjustment reason and shown in the
   UI.
5. Dataset availability alerts remain visible while the page refreshes filter
   options. A fresh response clears an alert when that dataset is available
   again, avoiding repeated disappearance and reappearance during selection.
6. Selected measurements are grouped by source and concurrency. The page asks
   every simulator in the catalog that supports the selected model, GPU, and
   serving backend to predict at up to 24 measured concurrency levels, with at
   most three requests in flight. The Settings simulator does not restrict this
   list. A simulator that cannot run the workload is skipped with a reason
   instead of being substituted. The measured release is sent only when that
   simulator lists it for the GPU; otherwise the field is omitted and the
   service resolves its own default.
7. Prediction assumptions default to the selected benchmark run's serving mode
   and precision. Pipeline, data, and expert parallelism are not recorded by the
   benchmark and default to the simulator's own resolution; changing any
   assumption requires an explicit override and labels the affected series.
   Percentage differences are hidden when a prediction's resolved version,
   serving mode, or assumptions differ from the measurement.
8. PatternFly flip tiles show source-labeled measured and predicted values for
   TTFT, TPOT, throughput, throughput per user, and request latency. Clicking a
   tile, or activating its table button from the keyboard, flips it to a table
   of that metric with the benchmark value, each simulator's value, and the
   difference. Each predicted series is labeled with the simulator and version
   that actually produced the results. An unavailable dataset is shown
   separately from a configuration that simply matches no rows.

### Tested-model envelopes

1. `lib/hooks/useTestedModels.ts` loads `/api/tested-models`, which parses the
   host-mounted `registry.json` through `lib/tested-models/registry-types.ts`.
   Schema v2 exposes each pair's status (`validated` or
   `measured_no_envelope`), coverage, gate result, diagnostics, and the
   `approvedModels` list.
2. Model pickers treat only registry-validated models as tested. Approved models
   and measured-only pairs remain selectable but never claim a validated
   envelope.
   With Tested only off, the GPU picker keeps the full active catalog. Predict
   and Recommend prioritize systems with measurements and badge only validated
   pairings as Tested. Turning on Tested only limits GPU choices or Hybrid
   Savings candidates to systems with a validated pairing for the current
   model. A shared view carries the filter when it is active. Older links
   open with the filter off.
3. Before a prediction result is shown, the sizing pages call
   `/api/tested-models/classify`. A pair that fails the gate returns
   `measured_no_envelope` with no verdict; a backend the pair was not measured
   on returns `no_measurements`; unavailable registry data is distinct from
   "untested".
4. The feedback component and classify response link to the canonical pair graph
   at `/tested-models/<pair-id>`, falling back to
   `/tested-models?model=<modelId>&system=<systemId>`. Legacy `?pair=` links
   redirect to the pair route.

## API route map

| Route | Method | Upstream or role |
|---|---|---|
| `/api/recommend` | POST | AISimulators `/recommend`, with normalized and streaming modes |
| `/api/predict` | POST | AISimulators `/predict` |
| `/api/estimate` | POST | Compatibility alias for predict |
| `/api/memory` | POST | AISimulators `/memory` |
| `/api/memory/engine` | POST | AISimulators `/memory` sized from one role of a saved engine section |
| `/api/catalog` | GET | Combined simulator list with each simulator's systems, models, backends, fabrics, and objectives |
| `/api/validation/benchmark` | GET | Resolved benchmark filters, repairs, options, and source-specific aggregated measurements from Red Hat and InferenceX measured datasets |
| `/api/tested-models` | GET | Host-mounted tested-model registry (schema v1/v2, gate, statuses) |
| `/api/tested-models/classify` | POST | Gate-aware envelope classification; no verdict for non-validated pairs or a backend the pair was not measured on |
| `/api/tested-models/dashboard/[pairId]` | GET | Sanitized measured graph data for one model/system pair |
| `/api/gpus` | GET | AISimulators systems transformed to the legacy GPU shape |
| `/api/deploy` | POST | aimanifests `/deploy`, as JSON or `?format=zip`; 503 `AIMANIFESTS_NOT_CONFIGURED` when the deployment has no render service |
| `/api/deploy/targets` | GET | aimanifests `/deploy/targets` |
| `/api/hf-config` | GET | Model configuration lookup against the configured model source; reports `unconfigured` when the deployment has none |
| `/api/costings/models` | GET | aicostings hosted-model pricing |
| `/api/costings/systems` | GET | aicostings GPU cloud and hardware pricing |
| `/api/costings/health` | GET | aicostings source health |
| `/api/costings/sources` | GET | aicostings source metadata |
| `/api/costings/offers` | GET | Versioned complete-instance/server pricing and collection status |
| `/api/capabilities` | GET | Which optional services this deployment has configured, with a reason for each one it lacks |
| `/api/integration` | GET | Standalone or embedded, and the exact dashboard origins allowed to frame the site |
| `/api/version` | GET | Build version, commit and process identity for preflight and e2e |
| `/api/health` | GET | Application and gateway health |
| `/api/metrics` | GET | Application metrics |

The canonical external service contracts are maintained by the service
repositories and their OpenAPI specifications under `services/`.

## Service structure

```text
services/
  configiq-py/       Shared Python library: catalog, OpenTelemetry, MCP
  aisimulators/      FastAPI wrapper around the aisim SDK
  aicostings/        FastAPI pricing service with scheduled scrapers and Valkey
  aimanifests/       Read-only FastAPI service: matches published recipes to approved
                     hardware, renders deployment artifacts from an evaluated engine
                     section, and returns the manifest to review
```

The aisimulators wrapper does not reimplement GPU math. The SDK is installed as
an external wheel in the service container, and the same wheels are pinned by
aicostings and aimanifests (CI checks they are identical). aimanifests uses the SDK
only for the generator and model facts its deployment renderer calls, never to
size. The aicostings service uses the
shared `configiq` package for GPU system identity and display names.

The aimanifests service is different in kind. It is cluster-local, has no write
access and is reached through the dashboard's service proxy as the signed-in user,
never through the site's anonymous Route. It reports what it can do as
capabilities, each available or unavailable with a reason, and it imports the
hardware adapter in one module. See its
[README](../services/aimanifests/README.md) and the
[decision](decisions/2026-12-22-aimanifests-service.md).

## Design constraints

- Keep sizing and performance formulas in AISimulators.
- Keep pricing collection and normalization in aicostings.
- Keep recipe matching and manifest review in aimanifests, and never give it write access.
- Keep browser calls same-origin; resolve gateway URLs on the server.
- Define request and response interfaces in `lib/api/` rather than using `any`.
- Use server components by default and add client components only for browser
  APIs, state, or event handlers.
- Use PatternFly v6 and the Red Hat typography and color tokens.

## Adding a new calculation

1. Add or update the AISimulators API contract and service implementation.
2. Add a typed request/response adapter under `lib/api/`.
3. Add or update the corresponding Next.js route handler if a new proxy is
   required.
4. Update the page and tests without duplicating the formula in React.
5. Update this route map and the relevant service OpenAPI documentation.
