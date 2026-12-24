# ConfigIQ MCP gateway

The MCP gateway presents one stable MCP server for ConfigIQ. It proxies the
inference sizing and GPU pricing APIs while keeping MCP session state in one
process, separate from the horizontally-scaled AISimulators REST service.

## Endpoints

- `GET /mcp` — MCP over SSE
- `GET,POST,DELETE /mcp/http` — MCP over Streamable HTTP
- `GET /health` — readiness check (not an MCP tool)
- `GET /metrics` — Prometheus or OTLP metrics for request counts and latency

## Tools

- `recommend`, `predict`, `estimate`, `memory`
- `backends`, `models`, `systems`
- `pricing_sources`, `pricing_models`, `pricing_systems`
- `deploy_targets`, `deploy`

## Upstream services

| Variable | Used by | Default |
|---|---|---|
| `AISIMULATORS_GATEWAY_URL` | the sizing and catalog tools | `http://host.containers.internal` |
| `AICOSTINGS_GATEWAY_URL` | the pricing tools | `http://host.containers.internal:8080` |
| `AIMANIFESTS_GATEWAY_URL` | `deploy_targets`, `deploy` | none |

`AIMANIFESTS_GATEWAY_URL` has no default on purpose. A gateway without it answers
the two deployment tools with a 503 that names the variable, and never asks the
sizing service, which no longer serves `/deploy`.

The canonical gateway URL is `https://aisimulators.configiq.dev/mcp` for the
commit-tracking environment and `https://aisimulators.configiq.io/mcp` for the
release. The retired top-level API hosts (`aisimulators.dev`, `aicostings.dev`,
and the `.xyz` names) answer with a 308 redirect to the apex subdomains; their
REST endpoints remain owned by their original services.
