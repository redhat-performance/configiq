# Project overview

ConfigIQ is a Next.js web application for LLM inference sizing, GPU comparison,
and cost modeling. The frontend uses same-origin Next.js API routes to reach the
AISimulators and aicostings services without exposing service URLs to the browser.

## Audience

- ML engineers sizing GPU clusters for inference
- Platform engineers evaluating cloud vs on-premise costs
- Finance and procurement teams modeling GPU spend

## Tools

| Tool | Description |
|---|---|
| Performance | Instant GPU memory and throughput estimate |
| Recommend Sizing | Full inference sizing with batching and quantization |
| KV Cache Calculator | Memory breakdown and KV cache capacity analysis |
| Saved results | Compare, export, and import saved result snapshots |
| Hybrid Savings | Cloud vs on-premise cost modeling |
| GPU Explorer | Side-by-side GPU comparison table and charts |
| Routing Economics | Multi-tier model routing cost analysis |
| Cluster cost | Estimate costs for multi-node GPU clusters |

## Guides

- [In-app help](help.md): search, ask, and take a tour without leaving the page
- [User scenarios and sizing paths](user-scenarios.md): which tool to use
  for which ask, the scenarios we test sizing against, and how to size
  multiple workloads
- [Settings and simulators](settings.md): simulator, backend, and version
  choices, and how a shared link behaves
- [Using ConfigIQ in a dashboard](dashboard-plugin.md): console navigation,
  deploy controls, and saved preferences when the site is embedded
- [Recipes](recipes.md): published deployments matched to your cluster's approved
  hardware, with the benchmark evidence, when a dashboard offers them
- [Costs](costs.md): hosted, rented, and purchased assumptions
- [Model and GPU caveats](model-gpu-caveats.md): known limits and estimates
- [Tested-model validation](tested-models.md): measured pairs and classifiers
- [Pareto validation](pareto-validation.md): predictions checked against
  measured data
- [Throughput demand sizing](demand-sizing.md): what `met` means when sizing
  from a target request rate, and how to read an unmet result
- [Simulator scorecard](validation-scorecard.md): prediction agreement scored
  across every measured model and GPU
- [MCP server](mcp-server.md): connect Claude and other MCP clients to ConfigIQ
- [REST API](api.md): endpoint reference and examples
- [Contributing](contributing-guide.md): run the app and prepare a change
- [DeepWiki](https://deepwiki.com/redhat-performance/configiq): AI-generated,
  third-party docs from the codebase; not curated documentation

## Running ConfigIQ

ConfigIQ can run standalone or inside an OpenShift AI dashboard as a community
plugin. The operator and developer guides are kept in the repository rather than
in this in-app index:

- [Community plugin](https://github.com/redhat-performance/configiq/blob/main/docs/community-plugin.md):
  the dashboard integration, its charts, and how the pieces fit.
- [Installing on Kubernetes](https://github.com/redhat-performance/configiq/blob/main/docs/kubernetes-install.md):
  the site chart, routes, registration, and air-gapped images.
- [Kubernetes prerequisites](https://github.com/redhat-performance/configiq/blob/main/docs/kubernetes-prerequisites.md):
  what a cluster needs before a deployment from the page can become Ready.
- [Embedded deployment contract](https://github.com/redhat-performance/configiq/blob/main/docs/embedded-deployment.md):
  origins, the capability handshake, navigation, and the deployment gate.
