# configiq (shared Python library)

Cross-service utilities for the ConfigIQ backend services under `services/`
(aisimulators, aicostings, ...). Consolidates machinery that would otherwise
be copy-pasted into every service.

Import name: `configiq`. Distribution name: `configiq`.

## Modules

| Module | Needs extra | Purpose |
|---|---|---|
| `configiq.systems` | — | GPU system ids (`supported_systems`) and vendor display names (`load_device_names_from_perf_data`) from the aisim SDK. Lazy-imports the SDK; degrades to empty results if absent. |
| `configiq.otel` | `otel` | OpenTelemetry tracing + dual Prometheus/OTLP-JSON metric providers. |
| `configiq.metrics` | `otel` | Generic HTTP + process instruments, `record_http_request`, `MetricsMiddleware`, and `get_meter` for domain instruments. |
| `configiq.observability` | `otel` | One call — `enable(app, ...)` — to wire tracing + metrics + middleware, plus `metrics_response(accept)` for a `/metrics` endpoint. |
| `configiq.engine` | `engine` | The engine-limit contract (`EngineSection` and its parts): what a run evaluated and how each value is known. The simulator service produces it and the deployment service consumes it, so neither owns it. `contracts/engine-section.schema.json` is the committed schema both services are tested against; rewrite it with `python -m configiq.engine contracts/engine-section.schema.json` from this directory. |
| `configiq.model_facts` | none | Whether a model has expert layers and what its architecture is, classified from the model's normalized config with the SDK's own verdict. The simulator reports it with `include=model_info` and the deployment renderer feeds it to the generator, and the two must classify a model identically, so neither owns it. The SDK is imported when a fact is asked for, so the package imports without it. The tests that reach the real SDK are in `services/aimanifests/tests/unit/test_model_facts.py`. |
| `configiq.mcp` | `mcp` | `mount(app, ...)` to expose a FastAPI app as MCP tools — SSE at `/mcp`, streamable HTTP at `/mcp/http`. Call it after the last route. |

The `otel`/`metrics`/`observability`/`mcp` modules import their dependencies at
module load, so import them behind a `try/except ImportError` in services that
keep observability optional. `configiq.systems` has no hard dependencies and is
always importable.

## Usage in a service

```python
# GPU catalog (always available)
from configiq import systems
names = systems.load_device_names_from_perf_data()   # {id: "NVIDIA H200", ...}
ids = systems.supported_systems()                    # {"h200_sxm", ...}

# Observability (optional)
try:
    from configiq import observability
    observability.enable(app, service_name="aicostings",
                         service_version="0.1.0", meter_name="aicostings.api")
    _OBS = True
except ImportError:
    _OBS = False

# MCP (optional) — mount AFTER the last route: fastapi-mcp builds its tool
# list from the routes that exist when mount() runs. The shared helper mounts
# SSE at /mcp and Streamable HTTP at /mcp/http.
try:
    from configiq import mcp as mcp_support
    _MCP = True
except ImportError:
    _MCP = False
...  # every @app.get / @app.post
if _MCP:
    mcp_support.mount(app, name="aicostings", description="...")
```

## Consumed as a path dependency

Services depend on this package via a uv path source, so local edits are picked
up without reinstalling:

```toml
# services/<service>/pyproject.toml
dependencies = ["configiq[otel,mcp]", ...]

[tool.uv.sources]
configiq = { path = "../configiq-py", editable = true }
```

In containers the build context is the repository root, and each service's
Containerfile installs this package before its own:

```dockerfile
COPY services/configiq-py /src/configiq-py
COPY services/<service>   /src/<service>
RUN pip install ./configiq-py && pip install ./<service>
```
