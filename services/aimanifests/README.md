# aimanifests

A read-only API that matches published deployment recipes to the hardware an
operator has approved, renders deployment artifacts from evaluated engine
sections, and returns the manifest to review. It **has no write
access to any cluster**: it renders, and the dashboard applies a reviewed
manifest as the signed-in user.

The design and the reasons for it are in
[ADR: the aimanifests service](../../docs/decisions/2026-12-22-aimanifests-service.md).
The full contract is [`docs/api/openapi.json`](docs/api/openapi.json), generated
from the app and checked against it by a test.

## What it does

Each thing the service can do is a **capability**, reported by `GET /capabilities`
as available, or unavailable with a reason. A route for an unavailable capability
is not registered, so a client reads the capabilities first instead of trying and
failing. Nothing is faked to make an unavailable capability look present.

| Capability | Needs | Routes |
| --- | --- | --- |
| `catalog` | The published catalog. Needs no cluster, snapshot or token | `GET /recipes/catalog`, `GET /recipes/manifest`. See [Browsing the catalog](#browsing-the-catalog) |
| `match` | A catalog and a hardware snapshot | `GET /recipes/options`, `POST /recipes/match` |
| `liveReview` | `match`, plus a reviewer account that can read the shared inventory | `POST /recipes/review` |
| `render` | The aisim SDK, and at least one deployment target. Needs no catalog or snapshot | `GET /deploy/targets`, `POST /deploy`. See [Deployment artifacts](#deployment-artifacts) |

`GET /health` always answers, whatever the capabilities are. An instance with a
missing or unusable input stays up and says why, so a misconfiguration is visible
in `/capabilities` and not a crash loop.

### Browsing the catalog

The `catalog` capability is what a public site uses, because it needs nothing from a
cluster. It describes a recipe as published, with its evidence, and makes **no
compatibility claim**: there is no hardware to be compatible with, so nothing is
suggested, no decision is given and nothing is offered as deployable. A card for a
recipe says the same thing here as it does when matching, because both are built by
the same code (`tools/api_service/catalog.py`), and a test holds the fields they
share identical.

`GET /recipes/catalog` returns the models that have a recipe, and the accelerator
models (`gpus`) and platform releases (`platforms`, as `stack version`) the catalog
holds, so a reader can always switch to another. Narrow it with `gpu` and `platform`.
Name a `model` to get its `recipes` as well; without one, `recipes` is null rather
than an empty list, so "not asked" is not read as "none". A filter that matches
nothing is an empty answer. An unknown model is `invalid_request`.

| Field of a recipe | Says |
| --- | --- |
| `recipe`, `model`, `checkpoint`, `platform`, `gpu`, `precision`, `maturity`, `scope` | What it is and what it was written for |
| `configuration`, `servingArgs`, `notes` | The published serving configuration, as text |
| `benchmarks` | The runs published for it, each with what qualifies its numbers |
| `manifest` | `{available, reason}`: whether a verified manifest can be downloaded, and why not |

`GET /recipes/manifest?entryId=` returns that manifest as `application/yaml`, as an
attachment. It is the manifest as published, whose digest the catalog records. It is
not adapted to any hardware, and it is never served unverified: one that fails its
digest, one for a stack that publishes none, and one whose image is a private
pre-release placeholder are all refused with `manifest_unavailable`. There is no
`older` or `newer` filter, because those are relative to a cluster's release and
this has no cluster: filter by `platform` instead.

### The review object

`POST /recipes/review` returns one object, whatever produced the manifest:

| Field | Meaning |
| --- | --- |
| `source` | Where the manifest came from: `recipe` from `POST /recipes/review`, `evaluated` from `POST /deploy` |
| `manifest`, `yaml` | The manifest to apply, as the adapter produced it, and its text |
| `digest` | Of the manifest |
| `facts` | What a reviewer must see: the hardware, where the weights come from, secrets the namespace must hold, whether the image is pinned or chosen by the controller, the startup budget, the recipe's maturity and its evidence. Each is read off the manifest, the match or the catalog entry. When the source does not say, the fact says so. `severity` is `attention` when the reviewer has to do or check something |
| `checks` | What the service verified, each `passed` or `skipped`: the artifact digest, the adapter's own digests, the hardware approval, the placement constraints, any edits |
| `warnings`, `changes` | What the adapter flagged, and what differs from the recipe |
| `provenance` | The catalog revision and digest, the snapshot revision and capture time, the adapter release and the approval that was evaluated |
| `reviewDigest` | Over everything the reviewer is shown |

`reviewDigest` is how a change is caught when the YAML did not change. Send the
digest the reviewer saw as `expectedReviewDigest`; if a warning, a check or the
hardware approval changed since, the request fails with `review_changed`.

A reviewer may edit four fields and nothing else: the deployment name, the model
URI, the display name and the description. The edit is applied to the adapter's
manifest and reported in `changes`; the rest of the manifest is untouched.

### Errors

Every refusal carries a stable `code`. Clients act on the code and show the message.

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid_request` | 422 | The request is malformed, names unknown hardware, or has invalid placement |
| `invalid_deployment_fields` | 422 | An edit is not allowed or not valid |
| `snapshot_changed` | 409 | The `revision` sent is not the one this instance now serves. Reload and select again |
| `review_changed` | 409 | The review differs from the one the reviewer saw, or the approval changed while rendering |
| `project_mismatch` | 409 | A named project is not one this instance was configured for. A blank project is not a mismatch: it matches without a deployment target, offers nothing as deployable and cannot be reviewed |
| `not_deployable` | 409 | The recipe cannot be deployed to that project on that hardware |
| `blocked` | 409 | Live review refused it. `details.reasons` lists why |
| `live_review_unavailable` | 409 | The shared inventory could not be read, or the approval changed |
| `manifest_unavailable` | 409 | A recipe's source manifest is withheld: its image is a private pre-release placeholder, or it could not be verified against the digest the catalog records. The message says which |

### What is deployable

A recipe is `deployable` only when it is suggested for the hardware class, targets
a release in `deployableTargets`, has a manifest that verifies against its
recorded digest, and live review is on. `deployableTargets` is reported by
`/capabilities`: the pinned adapter renders for those releases only, so a recipe
for any other release can be browsed and downloaded as published but is never
offered for review. A manifest that names a private pre-release image placeholder
is neither shown nor deployable.

## Deployment artifacts

The `render` capability: `GET /deploy/targets` lists the targets this service can
render; `POST /deploy` renders one. The request carries an `engine` section from
`include=engine` of any simulator's answer and nothing else that changes sizing:
the artifact is a deployment of the evaluated configuration, not a starting point
for a new one. Nothing is sized here, and this service holds no simulator.

The routes moved here from the AISimulators service with their request and
artifact unchanged, and the response gained [`review`](#the-review). What else
differs is in [Migrating from AISimulators](#migrating-from-aisimulators).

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
export LLM_D_VENDOR_DIR=/tmp/llm-d-vendor
scripts/fetch-llm-d-vendor.sh          # vendors <dir>/378b42d1.../guides/...
export KUSTOMIZE_BIN=/usr/local/bin/kustomize   # optional
```

`KUSTOMIZE_BIN` pins the binary when several are on `PATH`;
otherwise the service prefers `kustomize` and falls back to `kubectl kustomize`.
Without either, an llm-d render answers 503 rather than shipping unbuilt
manifests. The image vendors the tree at `/opt/llm-d` and installs kustomize
`5.7.1`; CI does the same before running the tests.

`scripts/smoke_deploy_gate.py` renders both layouts with the pair the gate
really uses, through the service's own command builder. The image build runs it,
because `/health` answers whether or not the gate can build the vendored tree, so
a missing vendor path or an unusable kustomize would otherwise reach a deployment
host unnoticed. `scripts/smoke_render.py` goes further against a running service:
it posts one evaluated section per target
(`tests/fixtures/deploy-requests/`) and checks the answers, and CI runs it against
the image.

### The review

When the target renders a single Kubernetes object (`llminferenceservice` today),
the response carries `review`, the same object `POST /recipes/review` returns,
with `source: "evaluated"`, so one screen can show either. `manifest` is the
object to apply and is identical to the response's `manifest`. `yaml` is the
`manifest.yaml` file in `files`, byte for byte, so what a reviewer reads is what a
download contains. `digest` is over the manifest and `reviewDigest` is over the
manifest, `facts`, `checks`, `warnings` and `changes`, so a fact that changes
without the object changing still changes the digest.

`facts` are read off the request and the rendered object, never defaulted:

| Fact | Says | `attention` when |
| --- | --- | --- |
| `topology` | Replicas and tensor parallelism per role | never |
| `image` | The platform default, or the caller's image | always: the release is not checked against the evaluated one |
| `evaluated-release` | The engine release the run evaluated | never |
| `model-source` | The model uri and whether it is mounted or copied | it is copied, so it must be reachable from the cluster |
| `startup` | The startup budget and how it was derived | none can be derived |
| `placement` | The node selector, CPU and host memory the caller stated | none was stated, so the platform decides |
| `workload` | The input and output tokens, and concurrency, the limits were evaluated for | never |

`changes` is empty, because nothing was adapted from a published recipe.
`provenance` names the renderer, the target, the artifact schema and the target's
pins. A target that renders files rather than one object (`llm-d`, `dynamo-dgd`)
has no object to review, and `review` is `null`.

Whether these facts cover everything a reviewer must see is checked when the
review screen for recipes and evaluated results is unified.

### Migrating from AISimulators

A client that posted to the simulator service's `/deploy` or `/deploy/targets`
posts to this service instead. The paths, the request, the artifact, `format=zip`
and the `{"detail": ...}` error bodies are the same. What changes:

| | AISimulators | aimanifests |
| --- | --- | --- |
| Base URL | `AISIMULATORS_GATEWAY_URL` | `AIMANIFESTS_GATEWAY_URL`, which has no default |
| Not deployed | The route existed | `GET /capabilities` reports `render` unavailable with a reason, and the routes answer 404 |
| Larger bodies | No limit of its own | 1 MiB on `/deploy`. A larger one answers 413 with `{"code": "invalid_request"}` |
| The response | The artifact | The artifact, plus `review` |
| Environment | `AISIMULATORS_LLM_D_VENDOR_DIR`, `AISIMULATORS_KUSTOMIZE_BIN` | `LLM_D_VENDOR_DIR`, `KUSTOMIZE_BIN` |

There is no fallback in either direction: the simulator service no longer has the
routes, and a client without a configured render service gets an explicit
not-configured error from ConfigIQ's own callers (the site's `/api/deploy` and the
MCP gateway's `deploy` and `deploy_targets` tools answer 503 naming
`AIMANIFESTS_GATEWAY_URL`). A hosted user who called
`https://aisimulators.configiq.dev/deploy` directly calls the site's
`/api/deploy` on the same environment, or the MCP tool, which are unchanged.

## Configuration

Every input is optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CATALOG_PATH` | `/opt/catalog/catalog.json.gz` | The recipe catalog. The image carries one |
| `HARDWARE_SNAPSHOT_PATH` | unset | The approved-hardware export. Unset turns `match` off |
| `INVENTORY_NAMESPACE` | unset | Where the shared inventory lives. With the next two, turns `liveReview` on |
| `TARGET_PROJECT` | unset | The default project, and the one live review is fixed to |
| `KUBECONFIG` | unset | How to read the inventory. A read-only account's |
| `ADDITIONAL_PROJECTS` | unset | A JSON list of further projects this instance may review for |
| `LLM_D_VENDOR_DIR` | `/opt/llm-d` in the image | The vendored llm-d tree the `llm-d` target renders over. Unset outside the image means `vendor/llm-d` beside the service |
| `KUSTOMIZE_BIN` | first `kustomize`, then `kubectl kustomize` | The binary the render gate builds overlays with |
| `AISIM_DATA_CACHE`, `AISIM_DATA_OFFLINE` | `/opt/aisim/data`, `1` in the image | Where the SDK reads model configs. The image fetched them when it was built and runs offline |
| `PORT`, `BIND` | `8080`, `0.0.0.0` | Where it listens |

The service never takes a catalog or a snapshot from a request. Request bodies are
limited to 32 KiB, except `POST /deploy` at 1 MiB because it can carry a model's
config, and every response is `Cache-Control: no-store`.

## Inputs

**The catalog** is what Inference Playbooks publishes. It is fetched when the
image is built and baked in, so a running image needs nothing from the network and
works air-gapped. `python -m tools.fetch_catalog` refuses a catalog unless its hash
matches its provenance file, both name one clean source revision, it is the schema
this service reads, and every manifest and hardware profile matches its recorded
digest. A build with a rejected catalog fails, with no fallback to an older copy.
`/capabilities` reports the revision, so two images built from one commit can be
told apart. An operator may supply a catalog of their own (a ConfigMap in the
plugin chart) in place of the one in the image.

**The hardware snapshot** is the export that the
[inference hardware adapter](https://github.com/openshift-psap/inference-hardware-adapter)
produces for offline matching. ConfigIQ does not scan clusters or read raw node
inventory. The adapter is a prerelease and its snapshot format is `v1alpha1`, so
the service pins one release and refuses a snapshot it does not read.

### The adapter seam

The adapter does the matching and the adaptation of a manifest to approved
hardware. It is imported in exactly one module, `tools/api_service/hardware.py`;
a test fails if an import appears anywhere else. Everything else speaks ConfigIQ's
vocabulary and carries the adapter's digests as opaque revisions, so a different
source of hardware information changes that module only.

The adapter is pinned in `pyproject.toml` to one release asset with its hash.
**To move to a newer release**, change the pin, update `DEPLOYABLE_TARGETS` in
`hardware.py` to the releases that adapter renders, and run the tests. The golden
snapshot in `tests/fixtures/hardware-snapshot.yaml` fails first if the snapshot
format changed. Regenerate it only as part of that deliberate move.

## Running

```bash
uv sync --extra dev --extra otel
uv run python -m tools.api_service.app        # needs a catalog at CATALOG_PATH
uv run pytest
uv run ruff check .
```

Check a real catalog and snapshot together, without a cluster:

```bash
uv run python -m tools.check_catalog catalog.json.gz capabilities.yaml PROJECT
```

It examines every hardware class and every model with older and newer releases
included, and checks that an instance without live review never offers a
deployment, that a recipe which cannot be deployed never reaches the renderer, and
that a blocked live review never returns a manifest. Run it whenever the catalog
or the adapter pin changes.

### Container

The build context is the repository root, so the image can include the shared
`configiq` package:

```bash
podman build -f services/aimanifests/Containerfile \
  --build-arg CATALOG_REVISION="$(curl -s https://openshift-psap.github.io/inference-playbooks/build-provenance.json \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["build"]["source_sha"])')" \
  -t aimanifests .
```

`CATALOG_REVISION` pins the fetch to that revision and fails if the published one
has moved. It also changes the layer's inputs, so a cached build does not keep an
old catalog. CI passes it on every build. The image runs as a non-root user and
serves on port 8080.

The image also carries what the `render` capability needs, all fixed at build
time so a running container never reaches the network for it: the aisim SDK from
the wheels pinned in `pyproject.toml` (the same wheels as the other services, which
`services/scripts/check-aisim-pins.py` checks), a pinned `kustomize`, the pinned
llm-d tree, and the Hugging Face model configs the SDK reads, fetched once with
`aisim data fetch`. Gated repositories are skipped without a token, so a model
that needs one is rendered only when the request carries its config
(`model_config_data`). The build runs the render gate over both llm-d layouts, so
a missing tree or an unusable `kustomize` stops it. Fetching the configs is the
slowest layer of the build and is cached by the layer.

The image also carries a pinned `oc`, with its checksum per architecture. The
adapter reads the shared inventory by running `oc get --raw`, so without it every
live review would refuse while `/capabilities` still said live review was
available. The build runs `oc version --client`, and CI starts the image as the
chart does and reads a stand-in API with it. Move the pin by changing
`OC_VERSION` and both checksums in the Containerfile.

The service is deployed by the [plugin chart](../../plugin/chart/README.md#recipes).
It is cluster-local and is reached through the dashboard's service proxy as the
signed-in user, never through the site's Route.

## Security model

- **No write access.** It renders manifests and never creates anything. The chart
  creates no RBAC.
- **A token only for live review**, and then it is a dedicated read-only account's.
  Without live review the pod holds no token.
- **It does not authenticate callers.** Calling the Service directly skips the
  dashboard proxy and its authorization check, so the chart renders a NetworkPolicy
  limiting ingress to the API server's proxy traffic and probes. Where a network
  plugin does not enforce it, the service is still safe by construction: what it
  returns is the same for every caller and is limited to approved, sanitized
  hardware classes, published recipes and the project names the operator
  configured. A direct caller can read those and can change nothing.
- **The browser never supplies an artifact or a binding.** A selection names a
  recipe the service already holds; the manifest comes from the verified catalog
  entry, and the adapter checks it against the approved hardware.
