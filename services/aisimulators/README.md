# AISimulators REST API

A thin FastAPI wrapper over the [aisim](https://github.com/redhat-performance/aisim)
SDK, exposing GPU recommendation, performance estimation, and memory estimation
as HTTP endpoints. ConfigIQ's `app/api/*` proxy routes call this service.

This directory contains **only** the REST wrapper. The SDK itself is not vendored
here — it is installed as per-platform wheels published by the Red Hat fork's
GitHub Releases. Each `aisim` wheel bundles the Rust-compiled core and exposes
the `aisim` and `aisim_core` APIs used by this service (upstream still ships
`aisimulate` and `aisimulate_core` as compatibility aliases, which this service
does not import).

## Endpoints

| Method | Path | Description |
|---|---|---|
| POST | `/recommend` | GPU sizing recommendations |
| POST | `/predict` | Single-point performance prediction |
| POST | `/estimate` | Deprecated alias for `/predict` |
| POST | `/memory` | Memory / KV-cache breakdown |
| GET | `/models` | Supported models (per `simulator`) |
| GET | `/systems` | Supported GPU systems (per `simulator`) |
| GET | `/backends` | Backend/engine versions and memory defaults (per `simulator`) |
| GET | `/networks` | Network fabrics (per `simulator`; empty when it models none) |
| GET | `/simulators` | Simulator identity, label, description, version, and revision |
| GET | `/deploy/targets` | Deployment targets, their pins, and whether this deployment can render them |
| POST | `/deploy` | Deployable artifact rendered from an evaluated `engine` section |

`/recommend`, `/predict`, and `/estimate` accept an `include` query parameter for
optional sections (`config`, `memory`, `engine`, `model_info`, `debug`);
`/memory` accepts `debug`. See [Engine limits](#engine-limits-includeengine) for
`engine`, [model architecture facts](#model-architecture-facts-includemodel_info)
for `model_info`, [deployment artifacts](#deployment-artifacts-deploy) for
`/deploy`, and [Replay artifacts](#replay-artifacts-includedebug) for `debug`.

Full spec: [`docs/api/openapi.yaml`](docs/api/openapi.yaml).

## Run with the container (recommended)

The `aisim` wheels ship for `linux/amd64` (manylinux x86_64) and `linux/arm64`
(manylinux aarch64), so the container is the portable way to run this service on
either architecture. The build context is the repository root so the image can
pull in the shared `configiq-py` package and the repository `LICENSE`; pass the
Containerfile with `-f` and the platform that matches your host:

```bash
docker build --platform linux/amd64 \
  -f services/aisimulators/Containerfile -t aisimulators .
docker run --rm -p 7860:7860 aisimulators
curl http://localhost:7860/systems
```

Use `--platform linux/arm64` on an arm64 host (or to emulate it on an amd64
host).

The image also exposes the simulator CLIs at stable paths, plus the inputs the
deployment render gate needs:

```text
/usr/local/bin/aisimulate
/usr/local/bin/blis
/usr/local/bin/kustomize        # 5.7.1, pinned release
/opt/llm-d/<revision>/guides/   # pinned llm-d subtrees (AISIMULATORS_LLM_D_VENDOR_DIR)
```

BLIS is copied from its published multi-arch release image, pinned by tag and
index digest in the Containerfile
(`ghcr.io/inference-sim/blis:v0.26.0@sha256:…`), so the image carries exactly
the artifact upstream tested and no Go toolchain is involved. v0.26.0 carries
the decision stage,
[inference-sim/inference-sim#2693](https://github.com/inference-sim/inference-sim/pull/2693)
(`blis version --json` reporting each modelled engine tree and its roles),
[#2695](https://github.com/inference-sim/inference-sim/pull/2695)
(`blis catalog list`), and the reports this adapter reads:
[#2694](https://github.com/inference-sim/inference-sim/pull/2694)
(each pool's memory in the run's Result),
[#2696](https://github.com/inference-sim/inference-sim/pull/2696)
(the chip board power that list reports),
[#2763](https://github.com/inference-sim/inference-sim/pull/2763)
(the version document schema) and
[#2764](https://github.com/inference-sim/inference-sim/pull/2764)
(the catalog document schema). The release is reported as `v0.26.0` (with the
leading `v`) beside the pinned commit
(`inference-sim/inference-sim@93da4b49`); the release image is built without VCS
stamping, so the binary itself reports no release, and the image's OCI
`version`/`revision` labels (with the tag and digest in the Containerfile) are
what the pin proves. The service reports the release and commit from
`BLIS_VERSION` and `BLIS_COMMIT`. Every pull request pulls that pinned image and
reads its binary with `scripts/smoke_blis_pin.py`, which checks the image
labels, the version report, the catalog, and aggregated and disaggregated
predictions before the adapter can be paired with a build it cannot read; when
the build publishes the catalog document schema, the gate also validates the
catalog report against it. That gate runs on amd64, so a second CI job builds
this Containerfile natively on an arm64 runner and starts it, which exercises
the index's arm64 binary and the SDK's aarch64 wheel. See
`docs/RELEASE_PROCESS.md` for what the gate covers.

BLIS v0.19 and later embed their catalog and coefficient registry in the binary
and refuse the external clones earlier releases read, so a run takes neither
`--catalog` nor `--registry`. The API reads the same facts from the binary with
`blis catalog list --json`, so the image carries no data directory and cannot
pair a binary with a different build's catalog.

No example-scenario directory is bundled: the adapter generates a Scenario and
Deployment per request, so those files would be dead weight.

There is no build-time support manifest. The API asks the pinned binary for its
catalog at request time, and that report is the only source of BLIS support
facts:

- A model is priceable only when the build reports a graph for it. The public
  model identifier is the Hugging Face repo from the entry's `source` block
  (`Qwen/Qwen3-32B`); the catalog name (`qwen3-32b`) is accepted as an input
  alias.
- A model whose sparse-attention kernels need a larger cache block gets one from
  the kernel rule: DeepSeek-V4 requires 256 tokens, DeepSeek-V4.1 requires 64 on
  SM90 and 128 on other parts (from the chip's `compute_capability`), and a DSA
  sparse-MLA indexer requires 64. The rule uses the `architecture` and
  `attention` fields the report carries; a graph's per-cache block sizes are not
  in the report. A disaggregated deployment states one block size in both pools,
  because BLIS moves whole blocks across the handoff and refuses pools that
  disagree. Models with no such rule keep the 16-token colocated and 64-token
  disaggregated-pool defaults.
- The context window is the graph's stated `context_window`, and nothing else.
  Only some graphs state one; a model whose graph leaves it open reports `null`
  rather than a value derived from a file the build never read.
- Hardware and network keys are the report's own chip and fabric names. ConfigIQ
  system IDs are translated to catalog keys (`h100_sxm` → `h100`, `gb200` →
  `gb200-nvl72`); PCIe parts are deliberately not translated.
- Nothing is fabricated for a model or system the catalog does not list: the
  request returns an explicit unsupported error naming what is available.

## Simulator API behavior

`POST /predict` and `POST /recommend` accept `simulator: "aisim" | "blis"`
(`GET /simulators` is the authoritative list). The default remains
`aisim`. A BLIS request resolves its model, hardware, and fabric from the
pinned catalog, generates a temporary Scenario + Deployment for the requested
configuration, and passes it to `blis run`. Unsupported models, systems, fabrics,
or settings return an explicit client error. A BLIS failure is never retried
through AISim, and an unknown `simulator` value is a 422 rather than a
fall-through to another branch.

`gemm_quant_mode`, `moe_quant_mode` and `kvcache_quant_mode` are passed to the
selected simulator. A value that simulator's SDK does not name is a 422 whose
message names the field and the values it accepts; it is not reported as an
incomplete model config.

`POST /memory` answers from the selected simulator. AISim uses its SDK memory
model. BLIS reads the block its own run attaches to a Result, using the build's
memory kernel, so the endpoint and a `/predict` run describe the same pool:

- `max_num_tokens` becomes the pool's context window, `max_batch_size` the batch
  it admits, and `memory_fraction_value` the fraction of device memory it may
  use. Omit the fraction to let the simulator resolve its own default: AISim
  applies 1.0, while BLIS keeps the engine's choice. The block is fixed when the
  engine is constructed, so the service replays the smallest run that reports it
  — one request at a constant rate — and no prompt length or larger request count
  is needed or charges anything.
- The pool record is returned verbatim under `pools`, and the per-GPU summary
  fields are that record's per-rank terms (`total_gpu_capacity_bytes` is the
  device, `total_kv_size_bytes` one rank's KV bytes, `kv_size_per_token_bytes` one
  rank's bytes per token, `total_kv_size_tokens` one rank's token capacity).
- The legacy four-bucket `memory_breakdown` is an exact partition of the record's
  fixed occupancy: `weights` plus a redundant expert copy is weights, the peak
  activation is activations, the CUDA graph plus non-torch and engine buffers are
  runtime overhead, and communication buffers are their own term.
- BLIS sizes from a fraction of device memory, so `memory_fraction_kind=of_free`
  and the options it does not model (`fmha_quant_mode`, `comm_quant_mode`,
  `tolerance_fraction`) return 422 rather than being mapped onto another setting.

`POST /predict` returns each statistic twice: `ttft`, `tpot` and `request_latency`
are means, and `ttft_p50`, `tpot_p50` and `request_latency_p50` are the medians
over requests. A benchmark report states medians, so a comparison with one uses
these. A simulator that states no median returns null for them. BLIS reads its
Result's `ttft_p50_ms`, `tpot_p50_ms` and `e2e_p50_ms`; AISim's summary names the
same statistics `median_ttft_ms`, `median_itl_ms` and `median_e2e_latency_ms`.

`kvcache_quant_mode` takes `bf16`, `fp16`, `half`, `fp8`, `fp8_e4m3`,
`fp8_e5m2` and `nvfp4`; any other value is a 422. The adapter writes it under
the engine key each kind takes, so a run that states a KV precision evaluates
that precision instead of failing at start-up. SGLang names a smaller set of
values than vLLM; a value it cannot name is refused for that engine.

`gemm_quant_mode` takes `bf16`, `fp16`, `half`, `fp8`, `int8`, `int4`, `mxfp4` and
`nvfp4`, and reads AISim's `int8_wo` and `int4_wo` as `int8` and `int4`; any other
value is a 422. A value equal to the model's own checkpoint format (the catalog's
`weight_dtype`, for example `int4` for `kimi-k2.5`) is not an override and is left
out of the scenario, because the engine already prices the checkpoint in that
format; only a different format is applied.

`POST /memory` can also size a pool from an engine section a previous run
reported instead of from the sizing fields. Send the section as `engine` (a
sweep row's `candidates[].engine` or a result's `engine`), the `role` to size
(`agg`, `prefill` or `decode`) and, optionally, the workload's `isl` and `osl`:

- The role's parallelism, quantization and KV dtype, `max_num_seqs`, and memory
  fraction are read from the section, so a client forwards what it saved and
  never translates a limit into a memory-request field. A fraction the section
  does not state falls back to the backend's documented default for AISim and to
  the engine's own for BLIS.
- A disaggregated section is sized one role per request, so a client asks once
  per pool and reads each answer's `role`. A disaggregated section with no `role`
  is a 422.
- Sizing fields sent beside `engine` (`backend`, `backend_version`,
  `max_num_tokens`, `max_batch_size`, the memory fraction, the parallel widths, the
  quantization modes and `tolerance_fraction`) are a 422, as is a `model_path` that
  is not the section's model. `tensor_parallel_size` and `max_num_seqs` must be stated, and
  the served context is the section's `max_model_len` or else `isl + osl`; a
  limit the section leaves unmodeled is never guessed. A pipeline or data width it
  does not model is one, and the two MoE widths are forwarded only as a pair.
- `isl` and `osl` together add `kv_per_request_bytes` to the answer:
  `kv_size_per_token_bytes` (one rank's bytes per token) times `isl + osl`, so it
  is one GPU's share of one request's KV cache.
- The answer names the `simulator` and the `role` it sized, and a simulator
  without the memory capability is refused as below.

A Pareto sweep's `candidates[]` carry no memory block of their own (`configs[]`
reports pool memory only for the rows it sizes, under `include=memory`); a client
that needs a candidate's memory asks `POST /memory` with that candidate's
`engine`, when it needs it.

A request that names a simulator without a memory capability returns 422 instead
of borrowing another simulator's answer. A simulator that reports no per-pool
record answers with an empty `pools` list, and `warnings` carries anything the
caller must know about the answer.

## Replay artifacts (`include=debug`)

`POST /recommend`, `POST /predict`, `POST /estimate`, and `POST /memory` accept
`include=debug`. The response then carries a `debug` record of what the request
executed: a command line per run, the input files that command reads, and the
simulator releases and data revisions the run was made against. The record is
meant to be reproducible outside ConfigIQ — write the files to a directory and
run the command, or run the record's `script` (`run.sh`), on a machine with the
pinned simulators installed.

The record travels inline in the response rather than being fetched by id. The
service runs more than one worker process, so a later request has no guarantee of
reaching the worker that made a record; an id-addressed store would answer 404
for a record that exists.

What a command means:

| Simulator | `execution` | Meaning |
|---|---|---|
| BLIS | `subprocess` | The exact `blis run` process, with the scenario files ConfigIQ generated. The binary path is read from `BLIS_BINARY`, so the command does not name this image's layout. BLIS reads its embedded catalog, registry, and engine facts, so the command carries no external data path. |
| BLIS (memory) | `subprocess` | The `blis run` process whose Result carries the pool's memory block, with the same generated scenario a prediction of that request would read. |
| AISim | `in_process` | An equivalent CLI invocation, `aisimulate predict -c <file>` or `aisimulate recommend -c <file>`. The service calls the Python API directly, so the command repeats the same work rather than the same process. |
| AISim (memory) | `in_process` | A Python snippet calling `estimate_kv_cache`. The memory model has no CLI verb. |

`debug: null` is a real answer, not an error: recording is best-effort so a
simulation never fails because its description could not be built. It means the
request has no single command of its own — a `concurrency_capacity`
recommendation is an enumeration over the search space, not one invocation — or
that the artifacts exceeded the size cap (`AISIMULATORS_REPLAY_MAX_BYTES`,
default 2 MiB). Over the cap, per-candidate commands are dropped first and the
record says how many, because the command that produced the answer is what
explains the answer.

Each Pareto candidate's recorded invocation carries that candidate's
`candidate_id`, so a candidate row copies its own command instead of the sweep's.
`script` leaves candidate invocations out: running every candidate is not the
sweep. A record holds at most 512 invocations, and a version-fallback attempt
that failed is dropped from it — the record describes the run that produced the
answer, not the ones that did not. A GPU window the search skipped because the
model did not fit is dropped the same way, so `run.sh` never stops before the
window that answered.

Candidate ids name what a row measured, not the order the simulator recorded it
in: the deployment shape and the load it ran at. An aggregate row reads
`agg-tp2-r8-sstep-c268` (tensor shards, then the widths that differ from their
default — pipeline, attention data parallel, expert widths — replicas, strategy,
concurrent requests); a prefill/decode row reads `pd-p2x1-d4x1-c16` (each pool's
tensor shards and replica count, then the load). Both simulators use the same
grammar; a dimension a simulator does not model is absent rather than defaulted,
a row that never ran far enough to record a load omits the load segment, and a
repeated shape gets a short numeric suffix in ledger order.


## Engine limits (`include=engine`)

`POST /predict` and `POST /recommend` accept `include=engine`. Each answer then
carries the exact engine limits it was evaluated with: parallelism, replica
counts, `max_model_len`, `max_num_seqs`, `max_num_batched_tokens`, block size,
memory utilization, prefix caching, quantization, and the role layout
(`agg`, or `prefill` + `decode`).

Every field is an `EngineField`: a value plus a `source` that says why it holds
that value.

| Source | Meaning |
|---|---|
| `evaluated` | The simulator resolved and used it. A deployment must render it. |
| `requested` | The caller asked for it and it rides along to a role the simulator does not evaluate. |
| `backend-default` | No side stated a value, so the backend's own default applies. `value` is null when the artifact should leave the setting to the pinned engine. |
| `not-modeled` | The run states nothing. `value` is null; the field is not invented. |

The values are read from the run's own configuration, not reconstructed from
the request: a limit the request leaves out (a block size, a scheduler ceiling)
is reported as the simulator resolved it. A result that carries no compiled spec
— an unavailable run, or a record the ledger did not keep a config for — reports
`engine: null`, because a reconstructed default would describe a run that never
happened. BLIS reads the scenario document it wrote: a limit that document
states is `evaluated`, and one it leaves out is `backend-default` with no value.

`POST /recommend` reports the section on the recommended config for every
objective (minimum-GPU, throughput demand, and concurrency capacity), and a
Pareto sweep reports it per row in `candidates[].engine` and on each config in
`configs[]`, read from the scenario that candidate was evaluated with. A
concurrency-capacity answer marks each replica's `max_num_seqs` as `requested`:
the probe runs one request, while the answer sizes the deployment for the
caller's target concurrency split across replicas, so that limit was not
evaluated. Its `max_model_len` is the per-sequence context capacity was sized
for, not the model's larger native window, so one replica can hold it. A
candidate the ledger kept no config for reports `engine: null`.

This section is the sole input to `POST /deploy`, so the deployment is rendered
from the same numbers the prediction reported.


## Deployment artifacts (`/deploy`)

`GET /deploy/targets` lists the targets this service can render; `POST /deploy`
renders one. The request carries an `engine` section from `include=engine` and
nothing else that changes sizing: the artifact is a deployment of the evaluated
configuration, not a starting point for a new one.

| Target | Layout | Renders |
|---|---|---|
| `dynamo-dgd` | NVIDIA Dynamo | One `DynamoGraphDeployment` (aggregated: `VllmWorker`; disaggregated: `VllmPrefillWorker` + `VllmDecodeWorker`) |
| `llm-d` | llm-d well-lit path | A Kustomize overlay over the pinned llm-d v1.0.0 guide base: `Deployment` when aggregated, `DisaggregatedSet` when disaggregated, plus the pinned router Helm release |
| `llminferenceservice` | Serving resource | One `serving.kserve.io/v1alpha2` `LLMInferenceService`: `spec.template` when aggregated, `spec.template` + `spec.prefill` when disaggregated |

`llminferenceservice` is the service default: its catalog entry carries
`is_default: true` so a client with no saved choice does not have to infer one
from catalog order. It needs no vendored tree and no `kustomize`, so it is
available wherever the service runs. A choice a reader has saved, such as
`llm-d`, is kept. A default the deployment marks unavailable is not usable, and a
client falls back to the first available target.

### Serving resources (`llminferenceservice`)

This target renders the platform's own serving resource instead of a bundle. It
needs no vendored tree and no `kustomize`, so it is available wherever the
service runs. Its catalog entry states what a client must check before offering
it, instead of hard-coding a product or a release:

- `requires` names the API the target creates the resource with
  (`serving.kserve.io/v1alpha2` `llminferenceservices`). A client resolves it by
  discovery; an unresolvable one makes the target unavailable there.
- `model_sources` lists the accepted model uri schemes with their acquisition
  class. `pvc://` and `oci://` are mounted, `s3://` and `hf://` are copied in at
  startup, and only `pvc` is `verifiable` — a preflight can confirm the claim
  exists, never that the path inside it does.

Two values are deliberately not invented:

- **The image is left unset.** The target pins no engine release, so the
  platform's serving template selects the image and the artifact reports that
  the runtime version is unknown at render time. An `image` override is refused
  unless `allow_engine_version_mismatch` is set, because this service cannot
  check that the image runs the evaluated release. A requested image is
  rendered on every pool.
- **The startup probe is derived, or omitted.** With `model.weight_bytes` the
  budget is twice the weight read at a conservative 100 MiB/s, floored at 60 s
  and capped at 3600 s; `startup_probe_seconds` overrides it and is recorded as
  caller-supplied. A rendered probe checks the model server's own `/health`
  endpoint on port 8000 at the platform's probe cadence, because a budget alone
  is not a probe a container can run. Without a weight size no probe is
  rendered, and the artifact says startup is unbounded rather than guessing a
  budget.

The rendered resource always states `resources.requests` and `limits` for the
accelerator: one `nvidia.com/gpu` per tensor-parallel rank. The serving
controller does not derive a GPU request from `spec.parallelism`, so omitting it
produces a pod that starts without a device.

CPU, host memory and node placement are different: they are deployment
decisions, not simulator estimates. `cpu_cores`, `memory_gib` and
`node_selector` are rendered verbatim onto every pool when the caller states
them, and left unset — for the platform's serving template to decide — when they
are omitted. The checks and provenance report which of the two happened, so a
reader can tell an assumption from a measurement.

Request shapes this target refuses, with a reason, rather than approximating:

- an evaluated backend that is not the one the target renders, whose argument
  vocabulary the rendered flags belong to;
- no `model.uri`, or a scheme it does not advertise;
- `pipeline_parallel_size`, `data_parallel_size`, or a context-parallel width
  beyond 1 (it places tensor parallelism on one pod per replica);
- expert tensor parallelism that differs from tensor parallelism, or expert
  parallelism beyond 1;
- a replica count or topology the run marks `not-modeled`, which the target must
  state (serving limits marked `not-modeled` are omitted so the engine's own
  default applies);
- an `extra_args` flag that restates a limit the section already states, or an
  `env` entry that sets `VLLM_ADDITIONAL_ARGS`;
- a stated `router` policy: the resource leaves routing to the platform's
  serving template, so a policy the run routed with would not be installed;
- `model` or `startup_probe_seconds` sent to a target that resolves the model
  from the engine section, and `node_selector`, `cpu_cores` or `memory_gib` sent
  to a target that renders its own pod template.

`manifest` in the response is the object itself, alongside the same YAML in
`files`. A client applies the object it was given; it never parses the file to
rebuild one.

### Model architecture facts (`include=model_info`)

`POST /recommend` and `POST /predict` accept `include=model_info`. The answer
then carries a `model_info` section resolved from the same normalized model
config the evaluated run used, so a client that assembles its own manifest does
not need a second classifier or a model-name rule:

```json
{
  "model": "Qwen/Qwen3-32B",
  "available": true,
  "is_moe": false,
  "architecture": "Qwen3ForCausalLM",
  "source": "resolved",
  "reason": null
}
```

`is_moe: false` means the model has no expert layers, so expert tensor/expert
parallelism values do not apply and must not be mapped. `is_moe: true` means
they do apply; whether a particular expert layout is deployable remains the
client's mapping decision. The answer never changes tensor parallelism and is
not a sizing result.

`source` names where the config came from: `resolved` when the config ships
inside the service image for that model id (a bundled catalog model), and
`supplied-config` when the request's `model_config_data` was authoritative. The
model id is resolved as a Hugging Face repository id.

The facts are classified once, from the config the evaluation is handed, so
they describe the run rather than a later lookup. A config this request cannot
pin is never classified a second time and claimed equal. That covers a model id
whose config would be fetched from the model hub at evaluation time, and a
local checkpoint directory, whose files can change between the metadata read and
the evaluation (or between forked workers). Both report `available: false` with
a reason asking the caller to supply `model_config_data`.

The selected simulator's own inputs are the limit: BLIS prices its own embedded
catalog graph, so a supplied `model_config_data` is not what it evaluates. The
section is explicitly unavailable for BLIS rather than reporting facts the run
does not use.

A model this deployment cannot resolve, or a config that states no
architecture, does not fail the sizing answer. The section then reports
`available: false`, with `is_moe`, `architecture`, and `source` null and a
`reason` naming the cause. It is never reported as dense. That is a
classification failure, separate from the evaluation itself: a request whose
model the simulator refuses to evaluate still returns its own explicit error.
A service image built before this include reports no section; clients must
report that capability gap rather than infer an architecture.

The SDK's `check_is_moe` verdict is authoritative. This section reports the
same answer the renderer and scheduler use; it does not reinterpret
`num_experts`, `topk`, or a hybrid layer pattern to overturn a successful dense
answer. It makes no general claim that a config whose parser defaults absent
expert metadata to zero is a complete dense checkpoint.

The section is reported once, beside the evaluated answer, for every objective
and for a Pareto sweep; it describes the request's model, not each candidate.
Omitting the include leaves the field null.

An llm-d bundle is self-contained: it carries the subtrees of llm-d v1.0.0
(`378b42d18dabe0b9c4ced4e6f3670d93b52db08e`) that the overlay references,
under `llm-d/` at their repository-relative paths, so the overlay's
`../../../../../recipes/...` references resolve without a network fetch. The
bundle-root `kustomization.yaml` is post-processed to set the install namespace,
and, for a P/D layout, to replace the upstream base's moving `nightly` routing
sidecar with the pinned
`ghcr.io/llm-d/llm-d-router-disagg-sidecar:v1.0.0`.

### The render gate

Nothing is returned unverified. Every artifact is assembled in a scratch
directory and checked before the response is written:

| Check | What it proves |
|---|---|
| `kustomize-build` | A Kustomize target builds with the pinned tree, exactly as an installer would (skipped for a single-manifest target, whose assertions read the manifest directly). |
| `resources` | The expected kinds rendered (`DynamoGraphDeployment`, `Deployment`, or `DisaggregatedSet`). |
| `engine-limits` | Every evaluated limit and replica count appears in the rendered argv. |
| `images` | The model-server image is the pinned one, and a P/D layout also pins the routing sidecar. |
| `placeholders` | No upstream `REPLACE_*` placeholder survives. |
| `install-references` | Every file `install.sh` passes to Helm with `-f` is in the bundle (Kustomize targets only). |
| `router-config` | The router values the bundle installs embed the configuration text the evaluated run routed with. |

A failed check is a 500 naming the check, not a bundle that breaks on apply.

### Pins and refusals

A target renders limits, not a simulator: the same `engine` section is
renderable whichever simulator evaluated it, and `GET /deploy/targets` does not
name one. A limit the run left to the pinned engine (`backend-default` with no
value) is left to that engine: the artifact omits the flag when the generator
can, and warns in the bundle that no evaluated value backs it. A setting whose
deployment cannot be reproduced that way is refused.

The `engine` section must be reproducible by the target. A target refuses with
422 when:

- a limit it must render is `not-modeled` or is a `backend-default` with no
  value for a field the deployment cannot leave out (re-run the prediction, or
  choose a target that models it);
- the evaluated run states a limit the pinned generator does not render into the
  model server's argv (`enable_chunked_prefill`, `kv_cache_dtype`, or
  `quantization` when the source is `evaluated`), so deploying it would apply a
  backend default the prediction did not use. Re-run the prediction without that
  override;
- its pinned image runs a different engine release than the evaluated one. Set
  `allow_engine_version_mismatch: true` (and `image` when overriding the image)
  to accept the difference: it is recorded in `PROVENANCE.md` and printed by
  `preflight.sh`.
- the generator refuses the evaluated topology (for example a token budget that
  is not a multiple of 64).

A target whose pinned inputs are absent from this deployment answers 503, and
`GET /deploy/targets` reports `available: false` with the reason. Unknown target
ids answer 404 with the list of ids.

### Bundle contents

`README.md`, `PROVENANCE.md` (every pin, the evaluated limits, the gate's
checks, accepted warnings), `install.sh`, `preflight.sh`, and `verify.sh`, plus
the manifests or overlay. The overlay's own files are the ones the rendered
`kustomization.yaml` names — itself, the configurations it loads, and the
patches it applies — so a file the overlay references cannot be left behind
when a generator release adds one. `preflight.sh` is read-only and fails rather than
installing into a cluster whose CRDs, GPUs, or Helm are missing; `verify.sh`
waits for the rollout and queries `/v1/models`. `format=zip` returns the same
files with executable modes preserved.

The generator also produces benchmark artifacts (`k8s_bench.yaml`,
`bench_run.sh`, `sflow.yaml`, `cli_args_*`, `run_0.sh`). They reproduce the
measurement rather than deploy it, so they are left out and the artifact's
warnings say so.

### Running the render gate outside the container

The gate needs kustomize (or `kubectl`) and the pinned llm-d tree. Fetch the tree
once, then point the service at it:

```bash
export AISIMULATORS_LLM_D_VENDOR_DIR=/tmp/llm-d-vendor
scripts/fetch-llm-d-vendor.sh          # vendors <dir>/378b42d1.../guides/...
export AISIMULATORS_KUSTOMIZE_BIN=/usr/local/bin/kustomize   # optional
```

`AISIMULATORS_KUSTOMIZE_BIN` pins the binary when several are on `PATH`;
otherwise the service prefers `kustomize` and falls back to `kubectl kustomize`.
Without either, an llm-d render answers 503 rather than shipping unbuilt
manifests. The image vendors the tree at `/opt/llm-d` and installs kustomize
`5.7.1`; CI does the same before running the tests.

`scripts/smoke_deploy_gate.py` renders both layouts with the pair the gate
really uses, through the service's own command builder. CI runs it inside the
arm64 image, which is the only job that starts that image: `/systems` answers
whether or not the gate can build the vendored tree, so a missing vendor path or
an unusable kustomize would otherwise reach a deployment host unnoticed.


## AISim backend versions

`backend_version` is optional. When it is omitted, the service resolves it to the
system default — the SDK's `current` slot, the same value `/backends` reports in
`system_defaults`. The `current` alias means the same thing and behaves the same
way; `previous` and `next` name specific slots and are treated as pins. A model
can be absent from the default version's performance data while a newer version
covers it, so if the default cannot serve the request the service retries the
newest declared versions (at most three attempts) and reports the version it used
in `backend_version` and `provenance.engine_version`, plus a `warnings` entry
(`/predict`) or a warning on each returned config (`/recommend`). The resolved
fallback is cached per request shape — model, system, backend, and workload — so
a fallback for one shape never skips a default that covers another.

An explicit `backend_version` is never substituted. If the performance data
cannot serve it, `/predict`, `/estimate`, and `/recommend` return 422 and name
the versions the SDK ships for that system, so the caller can retry or omit the
field. The same 422 class covers a compute shape the selected data never
measured (`EmpiricalNotImplementedError` inside the replay engine), which
previously surfaced as a generic 500. A model/backend/GPU combination the
simulator cannot model is also a 422 — on `/predict`, `/estimate`, `/recommend`,
and `/memory` — including when the engine runner wraps the SDK's `ValueError` in
a `RuntimeError`; it is a client-actionable rejection, not a service failure.
Those endpoints keep the SDK's diagnostic as the detail rather than replacing it
with a generic sentence.

A workload the selected hardware cannot hold is also a 422, never a 500. The
SDK reports both cases as expected `NoResultsError` outcomes: the model does not
fit in GPU memory for any parallel config (`InsufficientMemoryError`), or the
requested batch exceeds KV-cache capacity for all of them
(`KVCacheCapacityError`). The service keeps the SDK's diagnostic as `detail` and
adds a machine-readable `code` beside it, so a client stops matching English:

- `INSUFFICIENT_MEMORY` — the model's weights and runtime state do not fit.
- `KV_CACHE_CAPACITY` — the requested batch does not fit the KV cache.

Both carry `gpu_retriable: true`: more GPUs mean more aggregate memory and
KV-cache capacity, and a smaller batch can also resolve the KV-cache case. The
classification matches the exception type in-process and the supervised worker's
message when the SDK crosses a process boundary. Any other unexpected failure
remains a 500.

### Model configs offline

The image runs with `AISIM_DATA_OFFLINE=1`, so the SDK never contacts Hugging
Face while serving. It reads a model's `config.json` from its data cache, and
the image build fills that cache once with `aisim data fetch --category
model-config`, which caches the configs of the SDK's shipped model manifest
(about 90 models, 50 MB). The build pins each model's `main` branch as it is
then. Gated repositories (the `meta-llama` ones) are skipped without a Hugging
Face token and stay unavailable.

A model outside that cache needs its config in the request: send it as
`model_config` (the ConfigIQ UI does) or the request is refused with a 422 that
says so. This is a change from the 0.15 SDK, which bundled some configs and
downloaded the rest at request time. `GET /models` lists what the catalog
offers.

### MoE / FFN width resolution

AISim validates that `tp_size * attention_dp_size * cp_size` equals
`moe_tp_size * moe_ep_size` for model families that can host MoE layers,
including dense variants such as dense Gemma 4. The service therefore resolves
an omitted width pair per worker to
`(tp_size * attention_dp_size, 1)`, meaning the FFN or expert block is
tensor-sharded across the attention group with no expert parallelism. This
applies to dense and MoE models alike, and to `/memory` as well as `/predict` and
`/recommend`.

An explicit pair is passed through unchanged. If only one width is supplied,
the other is inferred when it divides the attention width. Disaggregated
requests resolve each pool independently from `prefill_moe_tp_size` /
`prefill_moe_ep_size` and `decode_moe_tp_size` / `decode_moe_ep_size`, falling
back to the top-level pair, so pools with different TP widths receive matching
pairs. The response reports the resolved layout: `moe_tp` / `moe_ep` for an
aggregated prediction, and `prefill_config.moe_tp` / `decode_config.moe_tp`
(plus the matching `_ep` fields) for a disaggregated one. Clients should send
only widths they explicitly chose and display the returned values rather than
reconstructing the default. BLIS has no width invariant: it receives only the
widths the caller supplied, and its aggregated response reports those explicit
values (or null).

BLIS v0.19 fixes the engine tree its kernel prices: a Scenario states
`engine: {kind: vllm}` and no version, and a document that names one is refused.
`/backends?simulator=blis` reports, per engine kind, the upstream tree whose
serving behaviour the build's kernel prices, read from `blis version --json`
(provenance-only fields such as the build's own engine snapshot are not shown).
That identifier is the version and commit the build was recorded from, not a tag
the build can switch to: a build may price a tree ahead of the last tagged
release, so the value can look like `0.35.0+3b3ffc977c2a`, and it can name the
same identifier as the build's own engine snapshot when the build prices exactly
the tree it runs. It is still the one tree the build models, not a selection of
releases, and a deployment target's pinned engine version can differ without
either side being wrong. A BLIS build that predates the report lists no version,
and clients show the version as unreported rather than substituting the
snapshot. A request whose `backend_version` names a release the build does not
model is refused with a 422 naming the modeled release, when the build can
report it; a blank version takes the build's release. AISim aliases such as
`current` are not meaningful here.
The adapter always
states a concrete `engine.max_model_len`: the request's `max_seq_len` when set,
otherwise the catalog model's native context, otherwise `isl + osl`. It does not
emit `auto`, because BLIS resolves that from the model graph and some catalog
graphs (for example `gpt-oss-120b`) omit the context window. A P/D scenario
gives each pool its own limit from `prefill_max_seq_len` /
`decode_max_seq_len` when set, falling back to `max_seq_len`; AISim applies
the same per-pool fallback. Any other
`backend_version`, including AISim aliases such as `current`, is refused
with a 422 that names the modeled releases — BLIS treats `engine_version` as a
check, not a selector, so the service never substitutes a different release
silently.

`GET /backends`, `/models`, `/systems`, and `/networks` take `simulator` so a
client can ask what the selected simulator supports. `/backends?simulator=...`
reports `simulator_version`, `recommend_search` (`windowed` for AISim's
service-owned GPU window ladder, `single` for BLIS's one bounded search), and
`decision_front` (whether a Pareto answer carries a decision-stage prediction
beside the measured frontier). The BLIS
branch reports one entry per engine kind the pinned build models, with the tree
it models as that entry's version and default; a build that cannot report its
engines lists no backends at all, and the client shows the catalogue as
unavailable rather than guessing. Each entry's `version_support` states the
serving roles the build reports for that release, so `disaggregated` is true only
when it models both prefill and decode. `runtime_field` names that engine's own
memory-fraction control (`gpu_memory_utilization` or `mem_fraction_static`).
`/models?simulator=blis` returns the catalog's Hugging Face repo IDs (catalog
names are accepted as input aliases), and `/systems?simulator=blis` returns only
systems that resolve to a catalog chip, with `include=specs` reporting the chip
facts the build states — including the entry's per-GPU board power
(`tdp_watts`) where it states one — and leaving out (rather than filling in)
anything it does not. `/networks?simulator=aisim` is an
empty list, because AISim does not model an inter-node fabric; each
response includes `simulator`, and the BLIS response names its `default_network`.
Each backend entry reports `disaggregation_requires_fabric`, so a client knows
whether a P/D topology needs a fabric selection without matching on the
simulator ID. Each entry also reports `capacity_options.disaggregated`, which
tells a client whether a concurrency-capacity run can return disaggregated
alternatives; BLIS reports false because its capacity sizing is aggregate-only.
`/backends` also returns the simulator's `objectives` list, and
clients gate a sizing-goal selector on that list rather than on the simulator ID.

Simulator provenance includes the requested and resolved model, hardware,
simulator version, and engine version. BLIS prices the catalog's own model
configuration, so there is no cross-simulator config relation to report.
BLIS predictions carry the pool memory its own kernel sized for the run: with
`include=memory`, `memory_pools` holds one record per pool and each
disaggregated worker also gets its own record, its own four-bucket breakdown,
and its own per-GPU peak. The headline `memory` figure is the larger per-GPU
peak. A run whose build reports no pool memory says so in
`memory_unavailable_reason` rather than substituting another simulator's
answer. A `memory_breakdown` describes one GPU, not the cluster: weights are
already sharded across the deployment's parallelism and KV is one rank's pool,
so a client must not divide them again.

`POST /recommend?include=memory` reports the pool memory each returned
candidate's own run produced, in the same `memory` and `memory_breakdown`
fields. Every objective attaches it: an aggregate config carries its colocated
pool's per-GPU peak and four-bucket breakdown, while a disaggregated config
carries `memory_gb` and `memory_breakdown` on each worker and the config's
headline `memory` is the larger worker peak. A capacity probe reports the pool
of the shape it sized, and a Pareto row reports the pool of the run behind that
row. A build that reports no pool memory leaves those fields absent for every
candidate rather than substituting a figure, and without `include=memory` the
fields stay unset.

A `gpu_memory_utilization` / `memory_fraction_value` the request omits is left
out of the generated scenario, so the engine's own default applies. The response
reports `serving_config.gpu_memory_utilization` as null when the run did not
state one; a client shows the setting as unstated rather than substituting its
own default.

Both `/predict` and `/recommend` accept `prefix`, the shared prefix cached as a
subset of `isl`; a value larger than `isl` or a supplied context limit is
rejected with 422. The contract is simulator-neutral: `prefix=200, isl=2048`
means 200 cached tokens and 1848 uncached tokens, and the peak context stays
`isl + osl`. AISim consumes the pair as stated. BLIS instead prepends
`--prefix-tokens` to `--prompt-tokens`, so the adapter asks BLIS to generate
only the `isl - prefix` suffix while keeping `--prefix-tokens` at the requested
prefix. That keeps the served prompt at `isl` tokens, so a scenario sized at
`isl + osl` can serve it. A fully cached prompt (`prefix == isl`) has no
positive suffix for BLIS to generate and is rejected with 422. `/predict`
forwards the translated request to the simulator so the cached tokens reduce
prefill, and `/recommend` also applies the capacity credit described below.

BLIS `/predict` supports both colocated and prefill/decode-disaggregated
scenarios for every engine kind whose build report names the `prefill` and
`decode` roles. P/D requests require a `fabric` from `GET /networks`, the same
GPU system for both pools, and `attention_dp_size=1`. The adapter generates separate
role pools, a NIXL transfer connector, and a router configuration that
disaggregates every request. Both modes accept `requests_per_load_unit` and
simulate `max(1, round(batch_size x requests_per_load_unit))` total requests
when it is specified, the same rule AISim uses. When omitted, both modes
simulate one total request.

Both modes also name the router configuration the run routed with, from the
reference files the pinned build embeds (`blis router-configs --json`): the
colocated guide for an aggregated scenario and the P/D guide for a
disaggregated one. The adapter writes the file verbatim beside the scenario and
verifies its digest against the build's report, so the run and the artifact
that describes it name the same bytes rather than two copies that can drift. A
build that ships no file for the layout, or ships bytes that do not match its
own digest, is refused instead of falling back to a configuration this service
composes.

The run also pins the prompt and output token distributions to the requested
ISL/OSL (`min = max = requested`, stdev 0), so a prompt longer than BLIS's
default 7000-token ceiling is simulated instead of rejected. With a shared
prefix the pinned prompt is the uncached suffix above, so
`prompt-tokens + prefix-tokens == isl`.

BLIS `/recommend` searches aggregate TP candidates
for `min_gpus` and also searches bounded P/D TP and worker-count combinations,
with one node per pool and DP=PP=1. It defaults to `roce-200g` when the
`fabric` field is omitted, and `throughput_demand` covers both aggregate and P/D
candidates on the same grid. Send `fabric: null` or `mode=agg` to request
aggregate-only candidates; the response then warns, naming the cause, that P/D
candidates were not searched. A named fabric is a topology assumption, so an
unknown one is rejected with 422 even when the search excludes P/D (for example
`mode=agg`). A disaggregated result names the resolved fabric in
`configs[].fabric`. `concurrency_capacity` is aggregate-only. `pareto`
enumerates both topology modes when a fabric is selected and rejects `mode`,
because a sweep has no single serving mode to narrow.

`mode` names the deployments a sizing search covers, for both simulators.
`agg` searches aggregated candidates only; omitting it or sending `disagg`
keeps the simulator's existing search. Omission is not the same as
`fabric: null`: an omitted fabric takes the catalog default (BLIS:
`roce-200g`), while an explicit null asks for aggregate candidates only. The
field is rejected with 422 where it cannot narrow anything: with
`objective=pareto`, with `objective=concurrency_capacity` and `disagg`, and as
`mode=agg` combined with `prefill_max_seq_len`/`decode_max_seq_len`
(per-pool limits only exist in a P/D deployment). A simulator that models P/D
only through a fabric (`disaggregation_requires_fabric` on `/backends`, true
for BLIS) also rejects `mode=disagg` when the request resolves to no fabric.
Validation reads that capability flag, never the simulator ID.

`mode=disagg` is accepted with `objective=throughput_demand` for both
simulators. A demand search covers aggregate and P/D candidates when the serving
engine models both roles and `mode` is not `agg`. BLIS also prices the P/D KV
transfer through a fabric, so its demand search stays aggregate-only when the
request resolves no fabric. `mode=agg`, a missing fabric for BLIS, or an engine
without both roles keeps the search aggregate-only with a warning that names the
cause. The exception is an explicit `mode=disagg`: when the engine does not
model both roles, the request returns 422 rather than falling back to an
aggregate search the caller did not ask for. The response says what ran in
`sweep.modes_searched` rather than echoing the request, so a client should read
that field instead of assuming the requested mode was searched.

Both simulators report what the search covered in `sweep.modes_searched`
(contract values `agg`/`disagg`; null when the simulator reported no search
facts). `chosen_mode` describes the recommendation, which can be aggregated
even when P/D candidates were evaluated. AISim reports the union over the
GPU windows that returned a result, so a one-GPU window contributes `agg` only;
BLIS reports the modes its candidate grid reached, where a candidate that ran
and failed still counts, and also lists them in
`search_summary.modes_searched`.

BLIS recommendation sizes closed-loop concurrency by default. With
`objective=throughput_demand` `sla_mode=none` it instead replays open-loop
traffic: each candidate runs `blis run --rate <target_request_rate>` with
`num_requests = max(4, round(rate x 5 s))`, so the request count scales with the
offered rate rather than a fixed concurrency slot. `BLIS_DEMAND_WINDOW_SECONDS`
(default 5) and `BLIS_DEMAND_MAX_REQUESTS` (default 5000) bound that slice. The
achieved rate for sizing uses an estimate of the arrival window:
`completed_requests / (vllm_estimated_duration_s - e2e_mean_ms / 1000)`, falling
back to `responses_per_sec` (then `tokens_per_sec / osl`) when duration is
missing. BLIS times a run to its last completion, so the subtraction
approximates the final drain. A candidate is compliant only when its sizing
estimate passes the target,
`dropped_unservable == 0`, and `completed_requests >= num_requests`; when none
comply, the response is 200 with `demand.met=false` and the best observed rate.
That 200 applies only when at least one candidate produced a usable measurement:
if every evaluated candidate dropped all its requests, no shortfall can be
reported and the request returns 422 with the unservable explanation.
The scheduler cap equals the run's request count, which is a run bound rather
than a modeled production queue. Any latency target on a demand request is
rejected with 422. Beyond the compliant checks above, demand search and result
semantics — including the per-simulator compliance table — are documented once
in [Throughput demand sizing](../../docs/demand-sizing.md); do not restate them
here.

BLIS recommendation's candidate ceiling is the same
`AISIMULATORS_MAX_CANDIDATE_GPUS` service setting used by AISim, further
limited by one node for aggregate-only search or two nodes (one per P/D pool)
when a fabric is active. A total search budget bounds the individual simulations. The service
caps that budget at 60 seconds; the web
gateway may lower it further to leave room before its request deadline. The
response reports the configured, hardware, and effective ceilings plus the
actual candidate and evaluated GPU counts.

## Recommendation objectives

`POST /recommend` takes `objective` and `sla_mode`. The pair is validated
strictly; unsupported combinations return 422 rather than a silently relaxed
search.

| `objective` | `sla_mode` | Load input | Result |
|---|---|---|---|
| `min_gpus` (default) | `enforce` | exactly one of `target_request_rate` / `target_concurrency` | fewest GPUs that clears the latency SLA |
| `throughput_demand` | `none` | `target_request_rate` only | fewest GPUs among evaluated candidates that sustains the offered rate; no latency target |
| `concurrency_capacity` | `none` | `target_concurrency` only | fewest GPUs whose simulator capacity answer holds N sequences at the per-sequence context length; no latency target |
| `pareto` | `enforce` or `none` | none; the sweep drives load itself | every evaluated candidate plus a frontier view |

With `sla_mode=enforce`, send either `request_latency` or both `ttft` and
`tpot`. A demand request (`throughput_demand`) rejects `ttft`, `tpot`, and
`request_latency`; the service never accepts a bound the search does not apply.
`pareto` with `sla_mode=none` sweeps capacity without an SLA, while
`sla_mode=enforce` keeps only SLA-compliant candidates on the frontier.

### Latency-constrained min-GPU sizing

`objective=min_gpus` searches the fewest GPUs that clear the latency SLA. The
service owns the whole search window, so a request carries workload intent only.
It first resolves the model's **fit floor**: the smallest aggregated worker
shape whose KV capacity holds one full-context sequence, using the same runtime
envelope as the sweep (engine `max_num_tokens` / `max_num_seqs` defaults and
the backend's default memory fraction). Aggregated is a valid lower bound for
both deployment modes because a disaggregated deployment replicates the full
weights in each pool.

The first window is wide — `floor .. min(ceiling, max(16, floor × 2))` — so
both aggregated and disaggregated shapes have room and the SDK's
smallest-first ordering can find the true minimum. `mode=agg` limits that
search to aggregated candidates. Omit `mode`, or send `disagg`, to keep both
deployment modes. A Pareto sweep rejects `mode` and enumerates both. The ladder
reports the modes it covered in `sweep.modes_searched`, so a one-GPU window
shows `agg` alone even when the request kept the broader search. The ladder then:

- narrows to `floor .. candidate − 1` when a feasible candidate is above the
  floor;
- grows to `upper + 1 .. upper × 2` when a window cannot hold the model or no
  candidate clears the SLA;
- stops when the candidate is at the window floor, the effective ceiling is
  reached, or `MIN_GPUS_SEARCH_BUDGET_S` (default 70 seconds, including fit
  discovery and every backend-version attempt) is spent.

Each window draws its trial budget from that window's own upper bound
(`MIN_GPUS_MAX_TRIALS`, default 32, `MIN_GPUS_PARALLELISM`, default 4,
`MIN_GPUS_CANDIDATE_TIMEOUT_S`, default 30), and the same parallelism is passed
to the SDK so the budget and the config cannot disagree.

#### Closed-loop concurrency is sized, not assumed

A `min_gpus` request with `target_concurrency` asks for the fewest GPUs that
hold that many in-flight requests within the latency SLA. The trial must actually
fill every slot, so its request count scales with the target up to the cap
instead of stopping at a fixed ceiling:

`min(max(1, target_concurrency x CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT), CLOSED_LOOP_MAX_REQUESTS)`

`CLOSED_LOOP_REQUESTS_PER_LOAD_UNIT` defaults to 6 (waves per trial) and
`CLOSED_LOOP_MAX_REQUESTS` to 4096 (one trial's hard ceiling). A target above
that cap cannot be generated by one replay, so the service rejects it with 422
instead of reporting `met` for a concurrency it never exercised. The old fixed
ceiling of 32 requests meant a target above ~30 could never fill its slots, so
every larger target returned the same cluster. A longer replay costs wall-clock
time per candidate, so the window's trial budget is divided by how much longer
the replay got, down to a floor of eight trials (`_MIN_GPUS_MIN_TRIALS`) and
never above the budget the window started with. A spent budget stays visible in
`sweep.max_trials` and `sweep.evaluated`.

The answer reports a `concurrency_target` block:

- `requested` — the target the caller stated.
- `achieved` — mean in-flight requests the winning replay measured, from the
  replay's own concurrency field or Little's law
  (`request_throughput_rps x mean_e2e_latency_ms / 1000`). It is never filled
  from the request.
- `met` — `achieved` at or above `requested` minus a ramp/drain allowance
  (`ceil(target / (2 x waves))`), because a closed-loop run that fills every
  slot still averages slightly below the cap while the final wave drains.
  `null` when the simulator reported no measurement, which is "could not
  verify", not a shortfall. A replay that cannot generate `requested` requests
  never reports `met: true`; such a target is rejected before the search.

A measured candidate below that bound is not a valid minimum, so the ladder
grows past it. When no configuration qualifies and an evaluated candidate
measured a shortfall, the request returns 422 whose detail names the requested
concurrency and the best in-flight count. A search that produced no measurement
at all keeps the existing no-configuration or time-budget error. The service
does not return an undersized cluster with a warning.

BLIS sizes the same request with `blis run --concurrency <target>` and one full
wave (`--num-requests <target>`), so every virtual user is admitted at once; it
does not publish a separate measured in-flight count, so a BLIS answer omits
`concurrency_target`.

`AISIMULATORS_MAX_CANDIDATE_GPUS` (default 1024) is a soft ceiling. When the
fit floor is at or above it, the effective ceiling is `max(configured,
floor × 2)`, so a large model still has room to search. Discovery of the fit
floor is bounded separately by `FIT_DISCOVERY_BUDGET_S` (default 15 seconds).
If no shape fits within that budget, or the preflight estimate fails, the
failure is logged and the search starts from the wide fallback window
`1 .. min(ceiling, 16)` instead of returning an early error.

`sweep.budget_exhausted` is true only when the wall-clock budget stopped the
ladder. A spent trial budget is visible in `sweep.max_trials` and
`sweep.evaluated`; it does not mean the search was exhaustive.

The response reports the window actually searched as
`sweep.window_min_gpus` / `sweep.window_max_gpus`, plus
`sweep.configured_max_gpus` and `sweep.effective_max_gpus`.

### Throughput-demand sizing

The user-facing contract — what `met` means per simulator, how to read an unmet
or truncated result, and the search ladder — is in
[Throughput demand sizing](../../docs/demand-sizing.md). This section keeps the
service-internal details.

A demand result carries a `demand` block whose values come from the selected
candidate's replay report, not from the requested target:

- `met` — the selected candidate sustained `target_rps` within a 0.1% tolerance
  and completed every request the replay generated.
- `achieved_rps` — demand sizing estimate, normally
  `completed / (duration - mean_e2e)`. The correction can be biased by queueing.
- `best_observed_rps` — highest sizing estimate across evaluated candidates;
  the selected value when the target is unmet.
- `window_seconds` — window used by the sizing estimate.
- `replay_window_seconds` and `replay_completion_rps` — full measurement
  window through the final completion and completed requests per second in
  that window. Either field can be unavailable.
- `observed_concurrency` — mean in-flight count with `concurrency_basis`.
  BLIS supplies an engine measurement when available. Otherwise the estimate
  uses `replay_completion_rps × mean E2E latency` and is capped at the number
  of completed requests. If neither is available, the value is null.
- `decode_tokens_per_second_per_request` — decode speed based on the simulator's
  per-request measurements, independent of the replay window. It is null if
  unavailable and also exposed as the configuration's per-user throughput.
- `evaluated_configurations` — candidates with a usable rate measurement.

For an aggregate demand result, `configs[].bs` is the evaluated scheduler
sequence limit. The AISim serving config and memory estimate use that limit
when available. If the winning record does not report the limit, AISim omits
those details.

Selection is: among compliant candidates, fewest GPUs, then highest sustained
rate, then lowest E2E latency. When none comply, the highest sustained rate wins
(then fewest GPUs) and the response is still 200 with `met=false`. A request
that produces no feasible candidate with a rate measurement returns 422.

A record must also report `completed_requests` covering every request the
service offered. The service mirrors the pinned SDK's request count
(`max(1, round(requests_per_load_unit x rate))`); a record that completed fewer
is not a throughput measurement, so it can be neither the compliant winner nor
the best-observed fallback. `test_demand_offered_requests_matches_sdk` compares
the mirror against the installed SDK and skips when the wheel is absent. AISim
does not shed load — an undersized cluster completes every request and merely
takes longer — so this is an integrity guard, not a capacity test; the
drain-corrected rate carries the overload signal. The BLIS drop checks stay
BLIS-only.

AISim demand runs use `DEMAND_MAX_TRIALS` (default 16),
`DEMAND_PARALLELISM` (default 4), `DEMAND_CANDIDATE_TIMEOUT_S` (default 15) and
`DEMAND_REQUESTS_PER_LOAD_UNIT` (default 5). The SDK config uses open-loop
`constant_rate` traffic and stops after `requests_per_load_unit` units, so the
replay length grows with the requested rate. The trial budget is split across
the searched deployment modes; it is a total, not a per-mode count.

`min_gpus` is rejected without an SLA, so the SDK cannot order a demand search
smallest-first. The service therefore walks a contiguous GPU ladder whose upper
bound doubles — `(1, 8)`, `(9, 16)`, `(17, 32)`, … — starting from a
`DEMAND_WINDOW_START_GPUS` (default 8) first band and widening only until the
offered rate is met, the effective ceiling is reached, or the whole-search
budget `DEMAND_SEARCH_BUDGET_S` (default 50 seconds) is spent. Contiguous bands
mean no band re-samples a size an earlier band already ruled out. A band that
cannot hold the model is skipped. The request carries no GPU bounds: the
service owns the demand ladder as well. Each band draws its own trial budget,
and its per-candidate timeout is fitted to the time that remains, so the ladder
stays inside the gateway timeout.
`sweep.window_min_gpus` reports the ladder's floor (the first band's lower
bound), not the last band attempted; `sweep.window_max_gpus` reports the
furthest band attempted. `sweep.evaluated_gpus` reports the deduped sizes the
ledger actually measured, so a truncated search is visible as coverage rather
than implied by the window. `sweep.budget_exhausted` is true only when that
wall-clock budget stopped the ladder; trial spend remains visible in
`max_trials`/`evaluated`.

### Concurrency-capacity sizing

`objective=concurrency_capacity` answers a residency question: how few GPUs
hold `target_concurrency` sequences at the per-sequence context length with no
latency target. `target_concurrency` is a design input, not a derived demand; it
must be a positive whole number. `sla_mode` must be `none`, and `target_request_rate`,
`ttft`, `tpot`, and `request_latency` are rejected rather than reinterpreted.

The per-sequence context is the peak a resident sequence can occupy:
`max_seq_len` when supplied, otherwise `isl + osl`. A shared prefix does not
shorten that peak: holding one sequence still needs the full context. It does
change what an *additional* resident sequence needs. Each attention-DP rank
has its own KV budget and caches the shared prefix once for the sequences it
holds, so each rank holds one prefix plus whole suffixes and an additional
sequence costs only `context - prefix` tokens; a replica holds `attention_dp`
times that count. Credit is applied only when the prefix is shorter than the
peak context; with no prefix, or a prefix at least as long as the context, the
space an additional sequence needs is unchanged. The credit is reported as
`capacity.shared_prefix_tokens` so a client can show the assumption instead of
inferring it. `prefix` must not exceed `isl` or a supplied `max_seq_len`; the
service returns 422 rather than forwarding a prefix that cannot fit in the
input. The optional memory breakdown is a cold-request model: it charges every
sequence the full peak context and does not subtract the prefix credit, so the
capacity block, not the breakdown, carries the reuse assumption.

For **AISim**, selection enumerates the parallel search space (the same
backend filters, wideEP heuristic, and KV-feasibility rule as `min_gpus`) and
reads each shape's KV token capacity. A sequence cannot span ranks or replicas,
so aggregated shapes count whole per-rank sequences, multiply by attention DP
and the replica count, and add the fewest replicas that reach
`target_concurrency` (`ceil(target_concurrency / per_replica_sequences)`). The
fewest total GPUs is the minimum. Disaggregated pairs come from the SDK's P/D
enumeration; the decode pool must hold the resident sequences, while the
prefill pool only needs to hold one sequence transiently. Because each pool
replicates the full weights, a P/D deployment is only offered as a larger
comparison option, never as the minimum. This is deterministic and exhaustive,
not a sampled sweep: `sweep.algorithm` is `enumerate`, `budget_exhausted` is
false, and every enumerated shape counts as evaluated and feasible.

For **BLIS**, selection searches power-of-two tensor-parallel aggregate shapes
with data and pipeline parallelism fixed at 1, runs each once at concurrency 1,
and reads the engine's reported KV pool. It applies the same whole-sequence
rule described above; BLIS runs attention DP 1, so its per-replica pool is also
the per-rank pool. BLIS capacity also reports
`algorithm="enumerate"`, but its wall-clock search budget can stop the
enumeration: then `budget_exhausted=true` and `exhaustive=false`, and the
reported minimum is not confirmed. A shape run can also fail while budget
remains, which likewise reports `exhaustive=false`; clients must check
`capacity.exhaustive`, not only `budget_exhausted`, before treating the minimum
as confirmed.

The capacity evidence is always the selected simulator's own answer:

- **AISim** derives weights plus KV cache for each enumerated shape, then
  applies the replica math above. It also enumerates disaggregated pairs and
  returns `capacity_options`.
- **BLIS** runs each aggregate shape at concurrency 1 and reads the engine's
  reported KV pool
  (`engine.cluster.kv_capacity_tokens_per_replica`), then adds replicas of whole
  per-replica sequences until the target is held. It never re-derives KV bytes
  from weights.
  BLIS capacity is aggregate-only: it returns the primary `configs[0]` and
  `capacity`, but no `capacity_options`, and it rejects an explicit non-null
  `fabric`. It does not simulate the target concurrency, so its capacity result
  reports `performance_available=false` with a reason. BLIS also rejects
  `kv_transfer_bandwidth_gb_per_second`, because it models P/D transfer through
  the selected fabric rather than an explicit bandwidth.

`configs[0]` remains the single primary recommendation. For AISim,
`capacity_options` is a ranked comparison set: rank 1 is the same minimum, and
the initial selection adds up to three same-GPU ties, up to two larger
aggregated deployments, and up to two disaggregated representatives. Those are
selection quotas, not response caps: if slots remain, the service fills them
with further aggregate or disaggregated candidates ranked by the same order.
When `top_n` is omitted the service returns up to 8 options when disaggregated
candidates exist and 6 otherwise; an explicit `top_n` overrides the count. Each option carries
`option_id`, `rank`, `role` (`minimum`, `same_gpus`, `larger`, `disaggregated`,
or `shortfall`), `gpus_over_minimum`, a complete `config`, and its own
`capacity` block, so a client can promote any option without re-running the
search.

A capacity result carries a `capacity` block:

- `target_concurrency` — sequences requested.
- `context_per_sequence_tokens` — `max_seq_len` or `isl + osl`. This bound
  applies to aggregated and disaggregated options; per-pool sequence-length
  overrides do not change the residency estimate.
- `shared_prefix_tokens` — prefix tokens each attention-DP rank caches. Zero
  when no prefix was requested, or when the prefix is not shorter than the peak
  context.
- `capacity_tokens` — `per_rank_tokens × attention_dp × replicas`; the
  aggregate pool. Unused tokens in one rank or replica cannot serve another.
- `capacity_sequences` — whole sequences per rank multiplied by attention DP
  and the replica count. Sequences cannot span ranks or replica engines, so this
  is not the pooled token total divided by the context length. A shared prefix
  is stored once on each rank, so each extra sequence is charged
  `context_per_sequence_tokens - shared_prefix_tokens`.
- `fits` — `capacity_sequences >= target_concurrency`.
- `shortfall_sequences` / `shortfall_tokens` — missing sequences and the KV
  tokens for those sequences when `fits` is false. With a shared prefix the
  token shortfall is measured in suffix tokens.
- `minimum_gpus` — fewest GPUs in the requested window that hold one sequence.
- `per_rank_tokens`, `replicas`, `attention_dp` — resolved capacity inputs. For
  a disaggregated option these describe the decode pool, which holds resident
  sequences. BLIS is aggregate-only, and with attention DP 1 its per-replica
  pool is also the per-rank figure.
- `mode` — `agg` or `disagg`.
- `prefill_replicas`, `decode_replicas`, `prefill_gpus`, `decode_gpus` —
  per-pool detail for a disaggregated option; null for agg.
- `evaluated_shapes`, `feasible_shapes`, `exhaustive`.
- `performance_available`, `performance_unavailable_reason` — whether an
  informational simulation produced timing data.
- `simulator` — the simulator that produced this capacity result.

For AISim, each option is simulated at the requested concurrency.
Simulations share one wall-clock budget and run at most two at a time, with the
primary simulated first, then disaggregated representatives, then the remaining
alternatives. That simulation never gates `fits`: when timing data cannot cover
an option, the option stays in the comparison set with `performance_available`
false, `performance_unavailable_reason` explaining why, and a warning on its
config. No performance value is invented. BLIS capacity sizing does not run the
target concurrency at all, so it always reports `performance_available=false`.

When the target does not fit inside the GPU window, the response is still 200:
the service reports the best achievable deployment inside the window plus the
sequence and token shortfall, so a client can show how far the budget is from
the request. When no aggregated shape can be scheduled in the window at all
(for example, a service candidate ceiling that no worker shape plus replicas
can reach), the service returns 422 naming the window. It never claims
that one GPU is always feasible and never silently substitutes another
simulator.

### Pareto frontier provenance and availability

Both simulators report `objective=pareto` in `/backends`. AISim samples the
frontier. BLIS plans which topology and closed-loop concurrency combinations
to run, runs them through BLIS, and computes the measured non-dominated set over
throughput per user and throughput per GPU from those Results. That measured
frontier is authoritative, and the response records `simulator="blis"` and
`sweep.algorithm="screened_enumeration"`. Neither simulator ever falls back to the other,
because a frontier computed by another simulator would be misattributed.

BLIS additionally carries its fitted decision stage over the same Results. When
`/backends` reports `decision_front=true`, a Pareto response may include
`front`: per-point membership and an uncalibrated `front_score` for each
predicted front (XI, XT, IT, XIT), plus the artifact's certification coverage.
The prediction is rendered beside the measured frontier and never replaces it.
`blis front` reads existing Results rather than running or measuring
candidates; a model or chip outside the artifact's case context, or a figure
the stage cannot fill, makes the whole report unavailable. The service then
returns `front.available=false` with a `reason_code` and a one-sentence
`reason` rather than a substituted or fabricated prediction. A point the
simulator did not simulate can still be placed by the artifact's fallback and is
marked `estimated`.

`front.reason_code` is a closed set, and `reason` is plain language for it with
no command-line flags (the command's own diagnostic is logged, never returned):

| `reason_code` | Meaning |
|---|---|
| `case_not_covered` | The artifact holds no figures for this model or this chip. The service does not supply them: the stage was fitted on those figures, so any value given for a model it never saw would be an invented extrapolation. |
| `no_candidates` | The sweep produced no Result to predict from. |
| `out_of_budget` | No time remained in the sweep's budget for the prediction. |
| `timeout` | The prediction ran past its time limit. |
| `failed` | The prediction could not be produced or read. |

`reason_code` is null when the report is available, and a client that receives
a code it does not know treats it as `failed`. The decision-stage artifact in the
pinned BLIS build (commit `93da4b49`, `substrate/decision/artifact/artifact.json`)
covers these catalog model names, on the chips `b200`, `b300`, `gb200`
(`gb200-nvl72`), `gb300`, `h100`, and `h200`:

| Family | Model names |
|---|---|
| DeepSeek-R1 | `deepseek-r1-0528`, `deepseek-r1-0528-fp4-v2`, `deepseek-r1-0528-nvfp4-v2` |
| DeepSeek-V4-Pro | `deepseek-v4-pro`, `deepseek-v4-pro-0813`, `deepseek-v4-pro-nvfp4` |
| DeepSeek-V4.1-Flash | `deepseek-v4.1-flash` |
| GLM-5 | `glm-5`, `glm-5-nvfp4` |
| GLM-5.1 | `glm-5.1-fp8`, `glm-5.1-nvfp4` |
| GLM-5.2 | `glm-5.2`, `glm-5.2-fp8`, `glm-5.2-nvfp4`, `glm-5.2-nvfp4-fp8` |
| GLM-5.3 | `glm-5.3`, `glm-5.3-mxfp4`, `glm-5.3-nvfp4` |
| GLM-5.3-Flash | `glm-5.3-flash`, `glm-5.3-flash-nvfp4` |
| gpt-oss-120b | `gpt-oss-120b` |
| Kimi-K2.5 | `kimi-k2.5`, `kimi-k2.5-nvfp4` |
| Kimi-K3 | `kimi-k3`, `kimi-k3-dspark` |
| Kimi-K3.1 | `kimi-k3.1`, `kimi-k3.1-dspark` |
| MiniMax-M2.5 | `minimax-m2.5`, `minimax-m2.5-nvfp4` |
| MiniMax-M3 | `minimax-m3`, `minimax-m3-eagle3`, `minimax-m3-eagle3-gqa`, `minimax-m3-mxfp8`, `minimax-m3-nvfp4` |
| MiniMax-M3.1-Flash | `minimax-m3.1-flash`, `minimax-m3.1-flash-dspark` |
| Muse Spark | `muse-spark-open-816b-a42b`, `muse-spark-open-816b-a42b-nvfp4`, `muse-spark-open-dflash2`, `muse-spark-open-dspark` |
| Qwen3.5-397B | `qwen3.5-397b-a17b`, `qwen3.5-397b-a17b-fp8`, `qwen3.5-397b-a17b-nvfp4`, `qwen3.5-397b-a17b-nvfp4-v2` |

Every other model (Llama, Gemma, Qwen3-32B, and so on) and every other chip
reports `case_not_covered`. A covered case can still be `extrapolated`: the
artifact's certification coverage for it is then low, and a client must say so.
Regenerate the table from the artifact's `case_context.models[*].names` when the
pinned BLIS commit changes.

The decision-stage artifact records the configuration dimensions its training
varied.
`blis front` therefore classifies each dimension along which a case's points
differ: (a) varied in training, (b) not varied but carried by the simulator's
upstream router or scheduler model, or (c) neither, which marks the verdicts
that rest on it `extrapolated`. The report names the differing dimensions and
sets `extrapolated` when one is class (c); a case whose every difference is
class (a) is reported as before. The service forwards `extrapolated` and the
dimension names/classes so a client can say which prediction rests on untrained
axes. When every non-load difference is class (b), the report's `fronts` are the
simulator's own prediction and `front_basis` says `simulator`.

A sweep searches both aggregated and disaggregated deployments whenever the GPU
window can hold more than one GPU. Both modes contribute candidates and frontier
points when they are feasible; a workload may have no feasible disaggregated
point, and that absence is reported rather than filled in. BLIS includes P/D
topologies only when the request names a supported `fabric`; the web client
sends the simulator's announced default fabric.

When the caller sends a Pareto request, AISim resolves a model-aware
window before sampling. The floor is the smallest aggregated worker shape that
holds one full-context sequence (from the KV-feasibility enumeration), and the
ceiling is `max(configured ceiling, floor × 2)`. The first window ends at
`max(16, floor × 2)`, capped by that ceiling, so the sweep is not spent below
the model's size. Aggregated is a valid floor for both modes because a
disaggregated deployment replicates the full weights in both pools. The
resolved bounds are reported as `sweep.window_min_gpus` /
`sweep.window_max_gpus`, along with `sweep.configured_max_gpus` and
`sweep.effective_max_gpus`. The request has no window fields to override this.

Fit-floor discovery is bounded by `FIT_DISCOVERY_BUDGET_S` (default 15
seconds). If no aggregated shape fits inside that budget, or the preflight
estimate fails, the service logs the failure and uses the wide
`1 .. min(ceiling, 16)` fallback window rather than returning an early error.
BLIS uses the service candidate ceiling, further limited by its hardware
maximum; it does not resolve a model-aware fit floor.

For a Pareto result:

- `candidates` contains every evaluated candidate, including infeasible,
  unsupported, timed-out, failed, and resource-limited records. AISim's raw
  fields such as `topology`, `metrics`, and `objectives` are copied verbatim;
  the service does not synthesize topology, transfer, or performance values.
  BLIS candidates carry the service-built topology and the metrics BLIS
  measured. Service-derived fields are added alongside them: `mode`,
  `provenance_sources`, and `transfer_delay_modeled` are computed (or combined
  from request and candidate data) by the service, not passed through from the
  simulator.
- `views.pareto_front` and `views.top_n` are simulator-computed candidate-ID
  lists; BLIS's are computed by the service from its measured runs.
  `pareto_front` is authoritative for the simulator's own objectives
  (throughput per user vs throughput per GPU). Clients may recompute dominance
  only for a different axis or orientation, and must say so in the UI.
- `front` is the optional decision-stage prediction over the same Results
  (`available`, `reason_code`, `reason`, `points`, `certification`, `artifact`, `extrapolated`,
  `dimensions`, `front_basis`). Its `front_score` ranks points within one report
  and is not a probability. Read `basis` on each point before presenting a
  placement: `estimated` means the artifact's fallback answered because the
  simulator did not. Read `extrapolated` and `dimensions` before presenting a
  placement as trained: a class (c) dimension was not varied in training and the
  simulator does not model it with upstream code, so the verdicts that rest on
  it are extrapolated. `front_basis=simulator` means `fronts` is the simulator's
  own prediction, not the fitted stage's. An unavailable report is complete as
  sent: do not fill its points or scores locally.
- `transfer_delay_modeled` is true only when a P/D transfer delay was actually
  modeled for that candidate. Under AISim, omitting
  `kv_transfer_bandwidth_gb_per_second` means no modeled transfer delay; it does
  not imply a fabric default. BLIS models transfer through the named `fabric`
  and rejects an explicit bandwidth.
- `sweep` reports the algorithm, seed, trial budget, evaluated/feasible/timed-out
  counts, and the GPU window. `sweep.budget_exhausted=true` means a wall-clock
  search time budget stopped the run: BLIS's Pareto enumeration or an
  AISim window ladder. Trial spend is reported separately by
  `max_trials`/`evaluated`; for a sampled sweep, `evaluated >= max_trials`
  means the trial budget was spent. Exhaustion never means the search was
  exhaustive. `BLIS_PARETO_CONCURRENCY_LEVELS` overrides the
  closed-loop load grid.
- A BLIS Pareto sweep plans which points of its topology-by-load grid to run
  and reports `sweep.algorithm="screened_enumeration"`. `max_trials` is the full
  grid and `evaluated` what ran. The rest are accounted for by `skipped_exact`
  (points that cannot change the frontier: a pool with more workers than
  requests in flight, or a load above one that clearly missed a latency bound),
  `skipped_screened` (points of topologies another topology beat at every
  anchor load, which is a heuristic) and `skipped_unrun` (the run cap or the
  time budget stopped the plan); `anchor_concurrency` names the anchor loads and
  `parallelism` how many simulator processes ran at once. The sizing goals'
  own BLIS searches are unchanged and still report `enumerate`. See
  [docs/pareto-validation.md](../../docs/pareto-validation.md#blis-sweeps) for
  the rules and how they were validated.

A BLIS sweep is deterministic: parallelism comes from configuration (the
setting, lowered to the container's CPU quota and to what half its memory limit
holds), never from the machine's load or core count, and the ledger comes back
in the grid's order. It takes `BLIS_PARETO_BUDGET_SECONDS` (default 30; the
request's `search_budget_seconds` and 60 are also ceilings),
`BLIS_PARETO_PARALLELISM` (default 8), `BLIS_PARETO_MAX_RUNS` (default 400),
`BLIS_PARETO_SCREENING` (`on`, or `off` to stop screening topologies out; the run
cap and time budget still apply, so raise both to run every point that can be busy) and
`BLIS_PARETO_SCREEN_TOLERANCE` (default 0.10). A plan is about 250 simulator
runs, roughly fifty CPU-seconds, so a container limited to one CPU cannot finish
one in the default budget: it returns the anchor loads only, with
`budget_exhausted=true` and the points it did not reach in `skipped_unrun`. Give
the pod at least two CPUs, or raise the budget.

Pareto sweeps use `PARETO_MAX_TRIALS` (default 30 when the request enforces a
latency bound, about 24 seconds; 40 when it does not, about 30 seconds, in waves of
eight trials), `PARETO_PARALLELISM`
(default 8), `PARETO_CANDIDATE_TIMEOUT_S` (default 8), and
`PARETO_MAX_CONCURRENCY` (default 2 concurrent sweeps per worker, returning 429
when exceeded). `PARETO_ALGORITHM` selects `random` (default) or `bayesian`; the
Bayesian sampler enables JAX x64 process-wide and is not the default.
`SWEEP_SEED` defaults to 42. A one-GPU total window runs one aggregate trial,
since it cannot contain a P/D deployment.

On the AISim path a sweep's host-memory budget comes from the container, not the
node: the pinned aisim SDK clamps the host it discovers to the cgroup
`memory.max`, then admits workers only while memory remains (`min(requested
parallelism, CPUs, free memory / per-worker peak)`). So `PARETO_PARALLELISM` is
a ceiling, and an AISim pod limited to `2Gi` answers 200 with
`sweep.evaluated=0` and every candidate `resource_limited` rather than raising —
give the pod the memory the sweeps need, or expect them to be marked
resource-limited. BLIS sweeps run their own grid inside the pinned runtime and
report `feasible`, `infeasible` or `timed_out` per candidate; the container's
memory limit does not turn a BLIS candidate into `resource_limited`.

The image sets `BLIS_VERSION` and `BLIS_COMMIT` from the release image it copies.
`BLIS_VERSION` is the release without the leading `v`, and is what
`/simulators`, `/backends`, and prediction provenance report as
`version`/`simulator_version` (with the leading `v`). The release image is built
without VCS stamping, so its binary names no release; the build proves the
binary runs and its reports parse, and `scripts/smoke_blis_pin.py` proves the
image's OCI `version`/`revision` labels against the pin. `BLIS_COMMIT` is the
commit the release tag points at, reported as `revision` in `/simulators`; the
binary embeds no revision, so the image states it. BLIS reads its embedded
catalog and coefficient registry, so only its binary path is required:

```bash
blis run --scenarios "$BLIS_SCENARIOS" --scenario generated-scenario.yaml \
  --rate 10 --num-requests 100
```

To move to a new BLIS release, bump `BLIS_IMAGE` to the new tag,
`BLIS_IMAGE_DIGEST` to its multi-arch index digest, `BLIS_VERSION` to the release
without the leading `v`, and `BLIS_COMMIT` to the commit the tag points at, plus
`DEFAULT_BLIS_RELEASE` / `DEFAULT_BLIS_VERSION` / `DEFAULT_BLIS_COMMIT` in
`tools/api_service/blis/runtime.py` together. The engine release the build models
is reported by the binary, so no code names it. `BLIS_COMMIT` may be omitted only
for the default build, whose commit the service resolves; another build without
it reports no revision. See
[docs/RELEASE_PROCESS.md](../../docs/RELEASE_PROCESS.md#bumping-blis).


The `aisim` SDK wheel is pinned in `pyproject.toml` by exact fork-release
download URL (the `aisim @ …` entry), so the image always installs that exact
artifact — no build args. The reported `revision` comes from the release tag
suffix (`deploy-api-v<version>+<sha>`) recorded in the wheel's
`direct_url.json`. To move to a newer SDK build, update that URL and regenerate
`uv.lock`; see
[docs/RELEASE_PROCESS.md](../../docs/RELEASE_PROCESS.md#bumping-the-simulation-sdk).

## Local development

The `aisim` wheels are published for `linux/amd64` and `linux/arm64`, so this
works on either Linux host; the `platform_system` / `platform_machine` markers
in `pyproject.toml` select the matching wheel:

```bash
cd services/aisimulators
uv venv && uv pip install -e . --group dev
uv run pytest          # tests mock the SDK; no perf DB required
uv run ruff check .
uvicorn tools.api_service.app:app --reload --port 7860
```

On other platforms (e.g. macOS) neither marker matches, so the dependency is
skipped; musl-based Linux (e.g. Alpine) matches the marker but cannot install a
`manylinux` wheel. Both cases use the container instead.
