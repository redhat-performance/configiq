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

- `recommend`, `predict`, `estimate`, `memory`. `memory` can size one role of an
  `engine` section a previous answer returned (`include=engine`): send `engine`,
  `role`, and optionally `isl` and `osl`. Only the fields the caller sets are
  forwarded in that form, because the service refuses sizing limits beside the
  section; without `engine` the documented defaults are sent as before.
- `backends`, `models`, `systems`
- `pricing_sources`, `pricing_models`, `pricing_systems`

The canonical gateway URL is `https://aisimulators.configiq.dev/mcp` for the
commit-tracking environment and `https://aisimulators.configiq.io/mcp` for the
release. The retired top-level API hosts (`aisimulators.dev`, `aicostings.dev`,
and the `.xyz` names) answer with a 308 redirect to the apex subdomains; their
REST endpoints remain owned by their original services.
