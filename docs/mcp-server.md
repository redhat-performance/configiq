# ConfigIQ MCP server

ConfigIQ exposes one stable MCP server, presented by the MCP gateway
([`services/mcp-gateway`](../services/mcp-gateway)). It proxies the inference
sizing and pricing APIs while keeping MCP session state in one process,
separate from the horizontally scaled sizing service.

## Install

### Use the deployed instance (no install)

The gateway is already running at `https://aisimulators.configiq.dev/mcp` for
the commit-tracking environment, and at `https://aisimulators.configiq.io/mcp`
for the release. Point any MCP client at one and go straight to the example
below.

### Run the gateway locally

```bash
git clone https://github.com/redhat-performance/configiq.git
cd configiq/services/mcp-gateway
uv sync
uv run uvicorn api_service.app:app --host 0.0.0.0 --port 8090
```

The MCP server is then at `http://localhost:8090/mcp` (SSE) and
`http://localhost:8090/mcp/http` (Streamable HTTP).

### Expose the REST API as an MCP server directly

The sizing service can serve MCP directly without the gateway. Install the
`mcp` extra, then run the API as usual:

```bash
cd services/aisimulators
uv venv && uv pip install -e '.[mcp]'
uv run uvicorn tools.api_service.app:app --host 0.0.0.0 --port 7860
```

The MCP server is then at `http://localhost:7860/mcp` and
`http://localhost:7860/mcp/http`. Tool names there are FastAPI's generated
operation IDs (for example `post_recommend_recommend_post`), not the gateway's
short names. The shared `configiq` package provides the mount helper; the
service calls it after its last route is declared, because the tool list is
snapshotted when the server is built.

## Connect

Every client needs the gateway URL:

| Client | How to connect |
|---|---|
| Claude Desktop, deployed gateway | Add a custom connector with `https://aisimulators.configiq.io/mcp` |
| Claude Desktop, local gateway | `mcp-remote` stdio bridge (see below) |
| MCP Inspector | `npx @modelcontextprotocol/inspector https://aisimulators.configiq.io/mcp` |
| Any client that accepts a `url` | `https://aisimulators.configiq.io/mcp` |

The commit-tracking environment serves the same paths at
`https://aisimulators.configiq.dev/mcp`.

For a client that only speaks Streamable HTTP, use the `/mcp/http` path.

### Claude Desktop: hosted gateway

Claude Desktop connects to a remote server through a **custom connector**, not
through a URL in `claude_desktop_config.json`:

1. Open **Settings → Connectors → Add custom connector**.
2. Name it `ConfigIQ` and enter `https://aisimulators.configiq.io/mcp`.

The connector is opened from Anthropic's infrastructure, so the URL must be
publicly reachable. It cannot point at `localhost`.

### Claude Desktop: local gateway

A local gateway is reached with a stdio bridge. Add this to
`claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "configiq": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:8090/mcp"]
    }
  }
}
```

`mcp-remote` runs locally, forwards stdio to the gateway, and is the supported
way to reach a local server from a client that only launches commands. Restart
Claude Desktop after editing the file.

Clients that accept a URL natively, including MCP Inspector, can use
`https://aisimulators.configiq.io/mcp` or `http://localhost:8090/mcp` directly.

## Use it: an example

Ask in natural language:

> Recommend a GPU configuration for Llama 3.1 70B Instruct on an H100 for 32
> concurrent users, 4,000 token inputs, 1,000 token outputs, TTFT under 2
> seconds and TPOT under 30 ms.

The client calls the `recommend` tool with:

```json
{
  "model_path": "meta-llama/Llama-3.1-70B-Instruct",
  "system": "h100_sxm",
  "target_concurrency": 32,
  "ttft": 2000,
  "tpot": 30,
  "isl": 4000,
  "osl": 1000
}
```

`model_path` and `system` are required. With `objective='min_gpus'` (the
default) and `sla_mode='enforce'` (the default), set exactly one of
`target_concurrency` or `target_request_rate`, plus a latency bound. `isl`,
`osl`, and `top_n` have API defaults; `ttft` and `tpot` do not, because a
missing latency target is not the same as a generous one. The result lists up
to `top_n` configurations that meet the targets, each with GPU count, TP/PP, and
replicas.

A KV cache ask works the same way:

> Estimate the KV cache memory for Llama 3.1 70B Instruct on h100_sxm.

calls the `memory` tool with:

```json
{
  "model_path": "meta-llama/Llama-3.1-70B-Instruct",
  "system": "h100_sxm"
}
```

`system` is required: the same model has a different memory footprint on each
GPU system, so the service will not guess one.

Sizing requests run one workload per call. See
[user scenarios](user-scenarios.md#sizing-multiple-workloads) for guidance on
sizing multiple workloads.

| Tool | Purpose |
|---|---|
| `recommend` | Find an optimal GPU configuration for a workload |
| `predict` | Predict performance for a given configuration |
| `estimate` | Deprecated alias for `predict` |
| `memory` | Estimate KV cache memory for a model configuration |
| `backends` | List supported serving backends and engine versions |
| `models` | List supported model architectures |
| `systems` | List supported GPU systems |
| `pricing_sources` | List available hosted-model pricing feeds |
| `pricing_models` | List hosted model prices from a pricing feed |
| `pricing_systems` | List GPU system prices from a pricing feed |
| `deploy_targets` | List deployment targets and whether this deployment can render them |
| `deploy` | Render a deployable artifact (Dynamo `DynamoGraphDeployment` or llm-d) |

The gateway does not currently expose `GET /networks`, even though the sizing
API does. Ask the API directly if you need the fabric list.

### Deployment artifacts over MCP

`deploy` takes the `engine` section a prediction or recommendation returned with
`include=engine`; nothing is re-sized. A typical sequence is `predict` with
`include=engine`, then `deploy` with the section it returned:

```json
{
  "target": "llm-d",
  "system": "h200_sxm",
  "isl": 4000,
  "osl": 1000,
  "engine": "<the engine section the prediction returned>"
}
```

`engine` is the object `include=engine` returned, verbatim and complete: a
section that omits a limit, or states one the target cannot render, is refused
rather than filled in.

`target`, `engine`, `system`, `isl`, and `osl` are required. The workload is not
defaulted because the artifact states the request lengths the evaluated run used,
and guessing them would describe a different run than the one that was measured.

The tool returns the bundle as a JSON file list (`path`, `contents`, `mode`), so
a client can write it, or read `PROVENANCE.md` first. The REST endpoint's binary
`format=zip` is not exposed: MCP results are JSON. Call `deploy_targets` first
when a target may be unavailable in a given deployment: a target that cannot run
its render gate reports `available: false` with the reason instead of failing a
render.

## Tools

Inference sizing tools proxy to the AISimulators REST API. Tool names are the
gateway operation IDs. Full request parameters are in the
[REST API reference](api.md). The MCP tools take the same bodies.

Pricing tools read the aicostings service. Pricing is cost data, not sizing
data: it never changes a GPU count.

`deploy` and `deploy_targets` read the aimanifests service, which renders a
deployment artifact from the `engine` section a sizing tool returned with
`include=engine`. The tool names and bodies are the ones they always had. The
gateway reads the service's address from `AIMANIFESTS_GATEWAY_URL`, which has no
default: a gateway without it answers both tools with a 503 that names the
variable, and never asks the sizing service, which no longer has those routes.

## Deployment notes

- The retired top-level API hosts (`aisimulators.dev`, `aicostings.dev`, and
  the `.xyz` names) answer with a 308 redirect to the apex subdomains
  (`aisimulators.configiq.io`, `aisimulators.configiq.dev`), so an MCP path
  published under an old name keeps working. MCP clients do not reliably follow
  HTTP redirects, so configure the canonical URL instead of relying on the
  redirect. Their REST endpoints remain owned by the original services.
- The gateway container listens on port 8090. The sizing service container
  listens on port 7860 and the deployment service container on port 8080.

## Related

- [REST API](api.md): endpoint reference and examples
- [User scenarios](user-scenarios.md): which tool to use for which ask
