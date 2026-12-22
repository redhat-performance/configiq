# ADR: One service for manifests to review, starting with recipes

**Date**: 2026-12-22
**Status**: Proposed

## Context

A configuration the simulator evaluated becomes a deployable manifest through
AISimulators ([2026-11-25 deployment artifacts](2026-11-25-deployment-artifacts.md)).
A second source is arriving: tested recipes from
[Inference Playbooks](https://github.com/openshift-psap/inference-playbooks),
adapted to a cluster's approved hardware by the
[inference hardware adapter](https://github.com/openshift-psap/inference-hardware-adapter).
The intended experience is one size-and-deploy flow in which a recipe and an
evaluated configuration both end at the same review step.

An implementation draft of the recipes path put a Python service in the plugin
chart's `files/` directory, run from a ConfigMap on the adapter's image, and the
browsing UI in the plugin bundle. That departs from how the repository is built:

- Every other backend lives under `services/`, with its own image, tests and
  README, and CI lints and tests it.
- The plugin is a static, tokenless bundle that holds no authority.
- The site owns sizing, its deep-link contracts and the simulator data a recipe
  has to be compared with.

## Decision

**A new service, `services/aimanifests`, renders manifests for review and has no
write access to any cluster.** It does not apply, change or delete cluster
resources. The dashboard applies a reviewed manifest as the signed-in user, as
it does today. The service starts with a recipes module. Whether the
evaluated-configuration renderer moves into it is a separate decision.

**Both sources return one review object** (see the appendix), so the site has one
review screen. It carries the exact manifest, its digest, the checks and
assumptions the user must see, and the provenance of its inputs. The service
reports each fact it knows and states what it does not; it never fills a gap with
a default.

**It is cluster-local and gated by Kubernetes RBAC.** It is reached only through
the dashboard's service proxy as the signed-in user, never through the site's
Route, which is anonymous. It holds a service-account token only when live
review is enabled, and that account is read-only.

**RBAC on the proxy is not enough on its own.** A pod can call a cluster-internal
Service directly, and that call skips the proxy and its authorization check.
The chart therefore renders a NetworkPolicy that admits only the API server's
proxy traffic and the readiness probe. A NetworkPolicy is enforced by the
cluster's network plugin, so the service is also built to be safe when it is
not: it is read-only, and it exposes only approved, sanitized hardware classes
and published recipes, which a signed-in dashboard user can already browse. A
direct caller learns nothing a user could not, and can change nothing.

**The site owns the experience; the plugin relays.** The site sends recipe
requests as new, additive messages. The plugin validates them and forwards each
through the dashboard's proxy as the user. Availability is announced in a
separate message after the capability reply. The capability reply itself is not
widened, because sites already deployed validate it strictly, and the iframe
carries no credential.

**Deploy is unchanged.** The manifest goes through the existing `review` and
`submit` operations, which dry-run and create as the signed-in user and accept
only a review the dashboard already validated.

**Inputs are supplied by the operator and checked by the service:** a Playbooks
catalog and a snapshot of approved hardware. The service never accepts a catalog
from the browser.

**The adapter is a pinned wheel and the image is ours.** The service depends on a
specific adapter release, locked in `uv.lock`. CI lints and tests the service,
and the build workflow publishes and smoke-tests the image, like the other
services.

**The service reports what it can deploy.** The platform versions a recipe may be
deployed to come from `GET /capabilities`. Neither the site nor the plugin
hard-codes one.

## Consequences

- The draft's native plugin UI is not merged. It is a reference for behaviour
  (version policy, edit rules, benchmark presentation) when the recipes
  experience is built in the site.
- A new image and CI job need a required-check entry, a fleet entry and
  air-gapped mirroring notes. Required checks are a repository setting that an
  administrator updates.
- The plugin chart renders only what the service needs: a Deployment and a
  Service that reference our image, scheduling and pull-secret values, a
  NetworkPolicy limiting ingress, and an optional reviewer account name. It
  creates no RBAC. A chart check asserts that no write permission is rendered and
  that the NetworkPolicy is present.
- Moving the renderer into this service, which would also give other tools a
  stable boundary for deployment output, is deferred to its own ADR.

## Not decided here

- Final route, message and field names. The appendix is a sketch for review.
- Whether recipe edits and reviews need durable receipts beyond the existing
  single-use review.
- The site UI. It is designed with the rest of the flow.

## Appendix: API sketch

This is a proposal. The service README and OpenAPI become the source of truth
when the service lands.

### Service

| Method and path | Purpose |
|---|---|
| `GET /capabilities` | Service and adapter versions, the provenance of the inputs, `recipes` and `liveReview` each as `{available, reason}`, and the platform versions a recipe may be deployed to. |
| `GET /recipes/options` | Approved hardware classes, permitted projects and model cards, for the platform versions the caller chose to include, and the current `revision`. |
| `POST /recipes/match` | Recipes for a model, hardware class and project. Each result states a decision, reasons, benchmark evidence and whether it can be deployed. |
| `POST /recipes/review` | The review object below, or an explicit error. Accepts bounded edits: name, model URI and display text. They are applied by the service so the manifest stays service-rendered. Takes the `revision` it was made against and, optionally, the `expectedReviewDigest` of a review already shown (see [detecting a stale review](#detecting-a-stale-review)). |

All routes are read-only toward the cluster. A route for a disabled capability is
not registered.

### Review object

| Field | Meaning |
|---|---|
| `source` | Where the manifest came from. `recipe` for this service. |
| `manifest` | The exact object to review. Clients apply this value and never parse the YAML back into an object. |
| `yaml` | The display form of that same object. |
| `digest` | A hash of the canonical manifest. It identifies the object and ties a created resource back to its review. |
| `reviewDigest` | A hash of everything the user is shown: the manifest, `facts`, `checks`, `warnings` and `changes`. It excludes provenance timestamps. |
| `facts` | What the user must see before confirming: a label, a value, a severity and an explanation. |
| `checks` | Each check the service ran: an id, `passed`, `skipped` or `failed`, and a detail. |
| `warnings` | Any remaining notices. |
| `changes` | How the manifest differs from the recipe as published, and from any edits. |
| `provenance` | The catalog revision, the hardware snapshot revision and capture time, and the adapter version. |

This extends the shape the deployment artifact already has: checks, warnings and
a single manifest. It still has to be checked that `facts` covers every
assumption a review must show.

### Errors

Every error the service returns carries a code and a message. Codes include
`snapshot_changed`, `project_mismatch`, `not_deployable`, `review_changed` and
`blocked`. The plugin's own refusals in `recipes:response` are coded the same way
(for example `unauthorized`, `unavailable` and `invalid_request`), so a client
never has to guess from message text for anything in the recipes flow.

The existing deployment operations are unchanged and keep their plain error
strings, such as an expired or already-submitted review. The site treats any
refusal of `submit` as "review again" and does not interpret the text.

### Detecting a stale review

The deployment operations do not know about the hardware snapshot: `submit`
checks only that the stored review is unexpired and unconsumed, and that the
user may create the object. Staleness is therefore checked in the recipes flow,
before `submit`.

- A recipes request carries the `revision` it was made against, which names the
  catalog, the hardware snapshot and the project. A `review` request can also
  carry the `expectedReviewDigest` of the review the user was shown.
- The service answers `snapshot_changed` when the revision no longer matches the
  current catalog and snapshot, and `review_changed` when the revision matches
  but the review's content differs from `expectedReviewDigest`. That digest covers
  the facts, checks, warnings and changes as well as the manifest, so a new
  warning from an adapter update is caught even if the rendered object is
  identical.
- When the user confirms, and before it sends `submit`, the site repeats
  `recipes/review` with the same selection, edits, `revision` and
  `expectedReviewDigest`. It proceeds to `submit` only if that succeeds.
- On `review_changed` the revision still matches. The site calls `recipes/review`
  again without `expectedReviewDigest` to get the current review, shows it, and
  requires the user to confirm again.
- On `snapshot_changed` the site loads `recipes/options` to get the current
  `revision`, repeats `recipes/match` for the same model, hardware class and
  project, and reviews the same recipe if it is still listed and deployable. If
  it is not, or the class or project is gone, or the service answers
  `not_deployable`, the site returns the user to selection. It shows the
  service's reasons when it returned any. When the recipe is simply absent there
  are none, so the site says that the selection is no longer offered for this
  hardware and project, and offers to choose another recipe or to size the model.
  It never substitutes another recipe, class or project on its own.
- A deployment `reviewId` belongs to one manifest. Whenever the manifest the user
  is asked to confirm changes, the site calls the deployment `review` operation
  for that manifest and discards the earlier `reviewId`. It sends `submit` only
  with the `reviewId` returned for the manifest the user confirmed. Single-use
  consumption stays with `submit`.
- A `reviewId` that is discarded without a `submit` stays in the plugin until it
  expires after five minutes, and the plugin holds at most 20 pending reviews. A
  recovery needs the catalog or hardware to change during that window, so reaching
  the limit is unlikely. If it happens, the site shows the plugin's existing
  message and the user retries after the older reviews expire. An explicit
  discard action on the deployment operations would remove the wait, and is a
  later change to those operations, not part of this decision.
- A small window remains between that check and the create. A guard carried by
  the deployment operation itself would close it, and is a later change to that
  operation, not part of this decision.

### Messages between the site and the plugin

All are additive, validated by `shared/embed-protocol/` on both sides, and sent
only after the origin is pinned.

- `recipes:request` goes from the site to the plugin. It names one operation from
  a fixed list (`options`, `match` or `review`), carries a bounded body and a
  request ID. `recipes:response` returns it with the same ID.
- A separate availability message follows the capability reply, as
  `navigation:offer` and `plugin:identity` do. A site that predates it, or a
  plugin that never sends it, shows no recipes controls.
- The plugin forwards only an allow-listed operation to the service named in its
  own configuration (`site.json`). The iframe never learns the namespace or
  Service name, and cannot ask for another path.
- Authorization is rechecked as the user when a manifest is reviewed and again
  when it is created, as the deployment operations already do. Whether a review
  is still current is a separate check, described above.
