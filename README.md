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
- [Using ConfigIQ in a dashboard](docs/dashboard-plugin.md): console
  navigation, the Deploy control, and saved preferences when the page is framed
- [Community plugin](docs/community-plugin.md): the OpenShift AI dashboard
  integration, its charts, and how the pieces fit
- [Installing on Kubernetes](docs/kubernetes-install.md): the site chart, routes,
  registration, and air-gapped images
- [Kubernetes prerequisites](docs/kubernetes-prerequisites.md): what a cluster
  needs before a deployment from the page can become Ready
- [Embedded deployment contract](docs/embedded-deployment.md): origins, the
  capability handshake, navigation, and the deployment gate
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

## Run it your way

One codebase serves the public site, a Kubernetes install, and an OpenShift AI
dashboard that embeds it as a community plugin.

```mermaid
flowchart LR
  subgraph standalone["Standalone"]
    user1["Browser"] --> site1["ConfigIQ site"]
  end
  subgraph embedded["Embedded in a dashboard"]
    user2["Browser"] --> dash["OpenShift AI dashboard"]
    dash -- "community plugin" --> frame["ConfigIQ page"]
    frame --> site2["ConfigIQ site"]
  end
  site1 --> aisi["AISimulators"]
  site2 --> aisi
```

| Shape | Entry point | Guide |
| --- | --- | --- |
| Public site | `configiq.io` and `configiq.dev` | [Documentation index](https://configiq.dev/docs) |
| Standalone Kubernetes | `deploy/chart` | [Installing on Kubernetes](docs/kubernetes-install.md) |
| OpenShift AI dashboard | `deploy/chart` + `plugin/chart` | [Community plugin](docs/community-plugin.md) |

The site is anonymous in every shape and holds no cluster credentials. In a
dashboard, the console supplies the navigation and, after a pinned browser
handshake, lets a result create the serving resource through the dashboard's own
Kubernetes proxy as the signed-in user. There is no second build: the same site
is framed.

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
| Backend APIs | [AISimulators](https://aisimulators.configiq.dev/docs) for multi-simulator sizing, estimation, and capabilities; aicostings for pricing; aimanifests (read-only) for matching published recipes to approved hardware |
| Dashboard plugin | Module Federation remote (React 18 + PatternFly 6) served by its own chart; shared protocol in `shared/embed-protocol/` |

## Project structure

```
app/                  Next.js App Router pages and same-origin API routes
components/           PatternFly UI, including the deploy dialog and embed helpers
contexts/             Settings and other client providers
lib/                  API clients, shared-view contracts, embed bridge, docs
deploy/chart/         Helm chart: the site, its Route and the AISimulators service
plugin/               Module Federation remote, adapter, operations and chart
shared/embed-protocol/ Channel schemas and origin rule, imported by both sides
services/             Python services: configiq-py, aisimulators, aicostings, aimanifests
e2e/embedded/         Two-origin browser harness for the embed seam
docs/                 Guides, architecture docs and ADRs
scripts/tested_models/ Tested-model dataset, classifier, and artifact pipeline
```

Shipped site code imports nothing from `plugin/`; the plugin imports only
`shared/`. (The site's embed tests import the adapter deliberately, to exercise
the seam without a dashboard.) That one-way boundary is what keeps one codebase
deployable standalone or embedded.
See [docs/community-plugin.md](docs/community-plugin.md).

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
