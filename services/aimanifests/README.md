# aimanifests

A read-only API that matches published deployment recipes to the hardware an
operator has approved, and returns the manifest to review. It **has no write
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
| `catalog` | The published catalog | None yet. Reported unavailable with a reason; browsing the catalog without a cluster comes later |
| `match` | A catalog and a hardware snapshot | `GET /recipes/options`, `POST /recipes/match` |
| `liveReview` | `match`, plus a reviewer account that can read the shared inventory | `POST /recipes/review` |

`GET /health` always answers, whatever the capabilities are. An instance with a
missing or unusable input stays up and says why, so a misconfiguration is visible
in `/capabilities` and not a crash loop.

### The review object

`POST /recipes/review` returns one object, whatever produced the manifest:

| Field | Meaning |
| --- | --- |
| `source` | Where the manifest came from. `recipe` today |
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

### What is deployable

A recipe is `deployable` only when it is suggested for the hardware class, targets
a release in `deployableTargets`, has a manifest that verifies against its
recorded digest, and live review is on. `deployableTargets` is reported by
`/capabilities`: the pinned adapter renders for those releases only, so a recipe
for any other release can be browsed and downloaded as published but is never
offered for review. A manifest that names a private pre-release image placeholder
is neither shown nor deployable.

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
| `PORT`, `BIND` | `8080`, `0.0.0.0` | Where it listens |

The service never takes a catalog or a snapshot from a request. Request bodies are
limited to 32 KiB and every response is `Cache-Control: no-store`.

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
