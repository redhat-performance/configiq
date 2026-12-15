# ConfigIQ

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/redhat-performance/configiq)

LLM inference sizing, GPU comparison, and cost modeling for engineers and infrastructure teams.

## Live

- [configiq.io](https://configiq.io) (latest release)
- [configiq.dev](https://configiq.dev) (latest commit)

Built with Next.js + PatternFly, powered by the [AISimulators REST API](https://aisimulators.configiq.dev/docs) for multi-simulator sizing and estimation.

## Documentation

- [Documentation index](https://configiq.dev/docs): every guide in the app
- [In-app help](docs/help.md): search, ask, and guided tours
- [User scenarios](docs/user-scenarios.md): which tool to use for which ask
- [REST API reference](docs/api.md): endpoints, defaults, and provenance
- [Contributing](docs/contributing-guide.md): run the app and prepare a change
- [DeepWiki](https://deepwiki.com/redhat-performance/configiq): AI-generated,
  third-party overview of the codebase; not curated documentation

Documentation pages are rendered from Markdown at build time and served at
stable addresses such as `/docs/settings#sharing-a-view`.

## What it does

| Tool | Description |
|------|-------------|
| **Performance** | Fast GPU memory and cost estimate from model + load profile |
| **Recommend Sizing** | Detailed sizing with batching, quantization, and cost modeling |
| **KV Cache Calculator** | Memory breakdown and KV cache capacity analysis |
| **GPU Explorer** | Compare GPUs across memory, throughput, cost, and availability |
| **Hybrid Savings** | Model cost savings across cloud, on-premise, and hybrid strategies |
| **Routing Economics** | Analyze request routing between model tiers |
| **Cluster cost** | Estimate costs for multi-node GPU clusters |

## Tested-model validation

ConfigIQ maintains empirically trained performance-envelope classifiers for
supported model and hardware pairs. The classifiers are built from sanitized,
pinned ground-truth data and served by Triton FIL; the webapp consumes their
registry and dashboard payloads through `/api/tested-models`. Registry schema v2
distinguishes validated classifiers from measured pairs without a validated
envelope, and from models that are approved for measurement but have no data.
Only validated pairs emit a verdict; every measured pair links to its graph at
`/tested-models/<pair-id>`.

The complete pipeline, data boundary, artifact schema, and deployment procedure
are documented in [docs/tested-models.md](docs/tested-models.md). Source scripts
and regression tests are under [scripts/tested_models](scripts/tested_models).

## Getting started

### Prerequisites

- Node.js 24 LTS or 26+ — the versions `engines` declares and the test runner
  supports; CI and the container image run Node 24 LTS
- npm >= 10

### Setup

```bash
git clone https://github.com/redhat-performance/configiq.git
cd configiq
npm install
cp .env.example .env.local
npm run dev
```

App runs at **http://localhost:3000**.

### Available commands

```bash
npm run dev          # Start dev server (http://localhost:3000)
npm run build        # Production build
npm run type-check   # TypeScript check without building
npm run lint         # ESLint
npm test             # Vitest test suite
```

## Tech stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 16 App Router + TypeScript |
| UI | PatternFly v6 |
| Backend APIs | [AISimulators](https://aisimulators.configiq.dev/docs) for multi-simulator sizing, estimation, and capabilities; aicostings for pricing |

## Project structure

```
app/                  Next.js App Router pages
  layout.tsx          Root layout, fonts, PatternFly CSS imports
  page.tsx            Homepage
  recommend/          Recommend sizing tool
  kv-cache/           KV Cache Calculator
  predict/             Predict performance
  gpu-explorer/       GPU Explorer
  hybrid-savings/     Hybrid Savings
  routing/            Routing Economics
  settings/           App settings
  api/                Next.js same-origin proxies and application APIs
    recommend/        POST — GPU sizing via AISimulators /recommend
    predict/          POST — GPU performance via AISimulators /predict
    memory/           POST — memory breakdown via AISimulators /memory
    gpus/             GET — GPU catalog via AISimulators /systems
    catalog/          GET — combined systems, models, backends, and network-fabrics catalog
    estimate/         POST — compatibility alias for predict
    hf-config/        GET — model config lookup against the configured hub
    capabilities/     GET — which optional services this deployment configured
    health/           GET — health check
    costings/         Pricing-service proxies
    metrics/          Application metrics
components/
  layout/
    AppShell.tsx      Top-nav masthead + sidebar navigation
lib/
  api/                AISimulators and aicostings API clients
docs/                 Architecture docs and ADRs
scripts/tested_models/ Tested-model dataset, classifier, and artifact pipeline
```

## Contributing

### Before opening a PR

Run these checks before opening a PR:

```bash
npm run type-check   # Must be clean
npm run lint         # Must be clean
npm run build        # Must succeed
```

### Code conventions

1. **GPU math belongs in `aisimulators`** — never write sizing formulas inside React components.
2. **Pricing belongs in the `aicostings` service** — never add costing inside React components.
3. **PatternFly only** — do not add Tailwind, shadcn/ui, or any other component library.
4. **Sentence case everywhere** — no title case in headings or labels.
5. **Server components by default** — add `"use client"` only when needed.
6. **No `any` types** — TypeScript strict mode is enforced.

## License

Apache License 2.0. See [LICENSE](LICENSE).
