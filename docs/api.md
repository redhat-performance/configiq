# AISimulators REST API reference

The REST API is served by AISimulators, the sizing service behind ConfigIQ. It
provides GPU recommendation and performance estimation for LLM inference.
Interactive docs are at `/docs` on the service; the OpenAPI spec lives in
[`services/aisimulators/docs/api/openapi.yaml`](../services/aisimulators/docs/api/openapi.yaml).

Every sizing response reports the `simulator` that produced it. Optional
sections such as memory breakdowns are present only when that simulator supports
them; absent means unavailable, never zero.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/recommend` | Find an optimal GPU configuration for a workload |
| POST | `/predict` | Single-point performance estimate for a given parallelism configuration |
| POST | `/estimate` | Deprecated alias for `/predict` |
| POST | `/memory` | Estimate the GPU memory breakdown for a model configuration |
| GET | `/models` | List supported model architectures |
| GET | `/systems` | List supported GPU systems |
| GET | `/backends` | List supported serving backends and engine versions |
| GET | `/networks` | List network fabrics reported by the serving simulator |
| GET | `/simulators` | List simulators this deployment can run, and the default |
| GET | `/metrics` | Service metrics via content negotiation |

Deployment artifacts are rendered by a different service. See
[Deployment artifacts](#deployment-artifacts).

Which tool to use for which ask is covered in
[user scenarios](user-scenarios.md#which-tool-to-use-when).

## Request defaults

Defaults belong to the API, not to the webapp. Only send the values you
actually chose; when a field is omitted the service resolves it.

`POST /recommend`:

| Field | Default | Notes |
|---|---|---|
| `isl` | `4000` | Input sequence length |
| `osl` | `1000` | Output sequence length |
| `top_n` | `5` | Number of configurations returned. `concurrency_capacity` returns `8` by default, or `6` when no disaggregated option exists, unless `top_n` is set explicitly |
| `objective` | `min_gpus` | Also `throughput_demand`, `concurrency_capacity`, `pareto` |
| `sla_mode` | `enforce` | `none` is required by the demand and capacity objectives |
| `ttft` / `tpot` | none | Required by `sla_mode='enforce'` unless an end-to-end latency bound is set |

`objective='min_gpus'` with `sla_mode='enforce'` requires exactly one of
`target_concurrency` or `target_request_rate`. The demand and capacity
objectives have their own requirements, described in the OpenAPI spec. See
[Throughput demand sizing](demand-sizing.md) for what `demand.met`, the
arrival-window rate, and the search coverage fields mean.

When a `min_gpus` request states `target_concurrency`, a measured answer must
sustain that many in-flight requests within the latency SLA. An unmeasured
candidate can still be returned, and its target is unverified. The response then
carries `concurrency_target: {requested, achieved, met}`; `achieved` is the mean
in-flight count the winning replay measured, never the requested number echoed
back, and `met` is `null` when the simulator reported no measurement. If no
measured configuration sustains the target and no eligible candidate is
unmeasured, the API returns 422 naming the requested concurrency and the best
count any candidate reached, instead of returning an undersized cluster. A
target larger than one replay can generate is also rejected with 422 rather than
reported as met. `achieved` counts a small
ramp/drain shortfall as a pass because a closed-loop run that fills every slot
still averages slightly below the cap. The service README documents the request
slice, its cap, and the environment knobs.

`POST /predict` requires a model, a GPU system, and explicit parallelism. It
does not search: it evaluates the configuration you give it. It also accepts
`prefix`, the leading tokens of `isl` shared by every request, and
`requests_per_load_unit`, the simulated requests per concurrency slot. Omitting
the request count simulates one request in total; setting it simulates
`max(1, round(batch_size × value))` requests. The Performance page sends `1` by
default, so its concurrent-users control adds load; clearing the field there is
an explicit single-request run. `/recommend` accepts `prefix` but not
`requests_per_load_unit`.

`POST /memory` requires `model_path` and `system`. The selected simulator
answers it from its own memory model; a simulator that does not model memory
rejects the request rather than returning an empty breakdown.

`POST /memory` can also size one role of an `engine` section a previous run
reported, instead of hand-written sizing fields. Send the section, the `role`
(`agg`, `prefill` or `decode`), and optionally `isl` and `osl` to get
`kv_per_request_bytes`. The service reads the limits from the section and
refuses sizing fields sent beside it; a disaggregated deployment is two
requests. See the AISimulators README for the rules.

Webapp workload presets are not API defaults. Preset names and values come from
the deployment's `config.json`, so a preset is a convenience for filling the
form, not a statement about the API contract.

## Examples

### Recommend a configuration

```bash
curl -X POST https://aisimulators.configiq.dev/recommend \
  -H "Content-Type: application/json" \
  -d '{
    "model_path": "meta-llama/Llama-3.1-70B-Instruct",
    "system": "h100_sxm",
    "target_concurrency": 32,
    "ttft": 2000,
    "tpot": 30,
    "isl": 4000,
    "osl": 1000
  }'
```

### Predict performance

```bash
curl -X POST https://aisimulators.configiq.dev/predict \
  -H "Content-Type: application/json" \
  -d '{
    "model_path": "meta-llama/Llama-3.1-70B-Instruct",
    "system": "h100_sxm",
    "tp_size": 8,
    "pp_size": 1
  }'
```

`/predict` returns TTFT, TPOT, throughput, and a memory breakdown when the
simulator provides one. `/estimate` is the deprecated alias; use `/predict` in
new work.

### Estimate memory

```bash
curl -X POST https://aisimulators.configiq.dev/memory \
  -H "Content-Type: application/json" \
  -d '{
    "model_path": "meta-llama/Llama-3.1-70B-Instruct",
    "system": "h100_sxm"
  }'
```

## Deployment artifacts

`POST /deploy` and `GET /deploy/targets` are served by the **aimanifests**
service, not by AISimulators. They render a pinned Kubernetes bundle from a
configuration a simulator already evaluated. They size nothing: pass the `engine`
section a prediction or recommendation returned with `include=engine`, the
workload it was measured against (`isl`, `osl`, optionally `concurrency`), and the
catalog `system`. The artifact reproduces those limits or the request fails. A
limit the pinned generator cannot render, such as an explicit KV-cache dtype or
quantization mode, is refused rather than silently replaced by a backend default.

The request and the artifact are the same ones AISimulators served. The response
now also carries `review`, which holds what a reviewer must see before applying
the object. The contract, the targets, the render gate and the refusals are in the
service README (`services/aimanifests/README.md`, section "Deployment artifacts"), and
the OpenAPI document is
[`services/aimanifests/docs/api/openapi.json`](../services/aimanifests/docs/api/openapi.json).

Most callers need no change, because they go through ConfigIQ:

| You call | It reaches the render service through |
|---|---|
| The site's `POST /api/deploy`, `GET /api/deploy/targets` | `AIMANIFESTS_GATEWAY_URL`. Unset, they answer 503 `AIMANIFESTS_NOT_CONFIGURED` |
| The MCP tools `deploy` and `deploy_targets` | The gateway's `AIMANIFESTS_GATEWAY_URL`. Unset, they answer 503 and name it |

Nothing falls back to AISimulators, which no longer has these routes.

### Calling the service directly

Before, a client called the simulator service:

```bash
# No longer served there
curl -X POST https://aisimulators.configiq.dev/deploy ...
```

Now it calls the render service, which is not published under a public host. On a
hosted environment, call the site on the same environment instead, where
`CONFIGIQ_URL` is the site's own origin:

```bash
curl -X POST "$CONFIGIQ_URL/api/deploy" \
  -H "Content-Type: application/json" \
  -d '{
    "target": "llminferenceservice",
    "system": "h200_sxm",
    "isl": 2048,
    "osl": 128,
    "model": { "uri": "pvc://models/qwen3-32b" },
    "engine": { "...": "the include=engine section" }
  }'
```

On your own installation, call the render service's base URL, which is whatever
`AIMANIFESTS_GATEWAY_URL` names for the site. The paths, the request, the artifact,
`?format=zip` and the `{"detail": ...}` error bodies are unchanged. Bodies over
1 MiB are refused with 413. The README
section "Migrating from AISimulators" has the full list.

`GET /deploy/targets` reports each target's release pins and whether this
deployment can render it. A target does not name a simulator: it renders limits,
and the same `engine` section is accepted whichever simulator evaluated it. An
unavailable target states why rather than disappearing, and `is_default` names
the target a client with no saved choice uses when it is available; otherwise the
client selects the first available target. A successful render returns the files,
the render-gate checks that verified them, and any accepted departure (such as a
deliberate engine release mismatch). Add `?format=zip` for the same bundle as an
archive with the scripts' executable bit preserved.

A validated recipe often needs settings no engine limit names: an attention
backend, a tool-call parser, an environment variable. Each role's `extra_args`
and `env` carry them, and the artifact appends them verbatim to that role's
model server. The render gate checks they arrive as given, and the bundle warns
that the simulator did not evaluate them. To keep one source for every setting,
a flag that names a limit the role states, a value the engine section already
names (`--model`, `--served-model-name`), or one the target already renders is
refused, as is a short alias such as `-tp`; to pass such a limit as a flag,
leave its field's value null. Model identity is refused on every target, whether
the target spells it as a flag or as a positional argument. A variable in `env`
takes precedence over one the target sets, except one the target fills from a
secret, which is refused. Only the names of these settings are recorded in
`PROVENANCE.md`; values are omitted there because they are caller input.

An `engine` section also reports the router configuration the run routed with
(`router`: the policy, its file in the simulator's pinned build, and the digest
of the text). When it is present, the render gate compares that digest with the
configuration text the artifact's own router values embed. If they differ the
render fails: the artifact would deploy a router the prediction never priced. A
section that reports no router, or a target that installs none, skips the check
with the reason instead of pretending the artifact matches.

The browser never assembles manifests. The page offers **Download** whenever the
deployment has a render service configured, and `/api/capabilities` reports that
as `deploy`; the REST and MCP endpoints do not depend on it.

## Model architecture facts

`POST /recommend` and `POST /predict` accept `include=model_info`, which reports
whether a model has expert layers using the same model config and MoE check the
renderer uses. It is not a sizing result: it answers whether expert
tensor/expert parallelism apply at all, so a client that assembles its own
manifest does not have to guess from a model name or from a missing
`num_experts` value. `is_moe: false` means those limits are inapplicable and
must not be mapped; tensor parallelism is unchanged. `is_moe: true` means they
apply, and whether a specific expert layout is supported remains the caller's
mapping decision. The model id is resolved as a Hugging Face repository id, or
supply the checkpoint's `config.json` as `model_config_data` to make it
authoritative for a custom or unresolvable id.

The facts are classified once, before evaluation, and the evaluation is handed
the same config, so they describe the run. A config that ships inside the
service image (a bundled catalog model) is reported as `source: "resolved"`; a
supplied `model_config_data` is reported as `source: "supplied-config"`. A
config the request cannot pin is reported `available: false` with a reason
instead of being looked up again and claimed equal: that covers an id whose
config would be fetched from the model hub at evaluation time, and a local
checkpoint directory whose files can change before or during the run. For
BLIS, a supplied config is not the simulator's input at all — it prices its own
catalog graph — so the section is explicitly unavailable there.

The section travels beside the evaluated answer: `{model, available, is_moe,
architecture, source, reason}`. A model whose architecture cannot be established
does not fail the sizing answer; the section reports `available: false` with a
`reason`, and the facts stay null. It is never reported as dense. That
classification failure is separate from evaluation: a request the simulator
rejects still returns that error. The SDK's classification is authoritative:
the section reports its dense or MoE verdict and does not reinterpret raw expert
counts to overturn it. Omitting the include leaves the field null, and a service
image that predates it reports no section; clients must state that capability
gap rather than infer an architecture.

## Run the service locally

```bash
cd services/aisimulators
uv venv && uv pip install -e . --group dev
uv run uvicorn tools.api_service.app:app --reload --port 7860
```

The API is then at `http://localhost:7860` with interactive docs at
`http://localhost:7860/docs`. The `otel` and `mcp` extras are optional:

```bash
uv pip install -e '.[otel]'
uv pip install -e '.[mcp]'
```

## Sizing multiple workloads

One call per workload. There is no single mixed-workload endpoint. See
[user scenarios](user-scenarios.md#sizing-multiple-workloads).

## MCP

The sizing and pricing APIs are available as MCP tools. The ConfigIQ MCP
gateway presents them with short, stable tool names, and the sizing service can
also mount MCP directly with its own generated names. See
[MCP server](mcp-server.md) for the two shapes.
