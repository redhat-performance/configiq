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
it does today. The service reports each thing it can do as a capability that is
available or unavailable, with a reason:

- `catalog` browses published recipes and serves their verified source
  manifests. It needs no cluster and can run on a public site.
- `match` adapts a recipe to a cluster's approved hardware and reviews the
  result. It is cluster-local (see below), and `liveReview` is a further
  capability inside it.
- `render` turns an evaluated configuration into a deployment artifact. It
  existed in AISimulators and moved here under a separate decision
  ([the deployment renderer](2026-12-23-deployment-render-in-aimanifests.md)).

The service started with `catalog` and `match`, and gained `render` when the
renderer moved.

**Both sources return one review object** (see the appendix), so the site has one
review screen. It carries the exact manifest, its digest, the checks and
assumptions the user must see, and the provenance of its inputs. The service
reports each fact it knows and states what it does not; it never fills a gap with
a default.

**Matching is cluster-local and gated by Kubernetes RBAC.** A `match` instance is
reached only through the dashboard's service proxy as the signed-in user, never
through the site's Route, which is anonymous. It holds a service-account token
only when live review is enabled, and that account is read-only. A `catalog`
instance holds no cluster inputs and no token. It serves only published content,
so it may sit behind the site like the other services.

**RBAC on the proxy is not enough on its own.** A pod can call a cluster-internal
Service directly, and that call skips the proxy and its authorization check.
The chart therefore renders a NetworkPolicy that admits only the API server's
proxy traffic and the readiness probe. A NetworkPolicy is enforced by the
cluster's network plugin, so the service is also built to be safe when it is
not. It is read-only and does not authenticate callers, so what it returns is the
same for every caller and is limited to three kinds of data: approved, sanitized
hardware classes, published recipes, and the names of the projects the operator
configured it for. A direct caller can read those and can change nothing. The
project names come from the operator's configuration, not from a token. The page
offers only the projects the signed-in user may create in, by intersecting that
list with the plugin's own `projects` operation, which runs as the user.

**The site owns the experience; the plugin relays.** The site sends recipe
requests as new, additive messages. The plugin validates them and forwards each
through the dashboard's proxy as the user. Availability is announced in a
separate message after the capability reply. The capability reply itself is not
widened, because sites already deployed validate it strictly, and the iframe
carries no credential.

**Deploy is unchanged.** The manifest goes through the existing `review` and
`submit` operations, which dry-run and create as the signed-in user and accept
only a review the dashboard already validated.

**The catalog is baked into the image at build time.** The build downloads the
catalog that Inference Playbooks publishes, with its build provenance, and fails
if the download is unreachable, is not the expected schema version, comes from a
dirty build, or has no entries. There is no fallback to an older copy. The image
records the source revision, and `GET /capabilities` reports it. Air-gapped
installs need nothing beyond the image. The build passes the published revision
as a build argument so a cached layer is refreshed when Playbooks changes. An
operator may instead supply a catalog in a ConfigMap. The service never accepts a
catalog from the browser. Whether this content later moves into this repository
is a separate decision, and the fetch step is the only part that would change.

**The hardware snapshot is supplied by the operator.** Only `match` needs it. The
catalog's license notice ships with the image. See the next section for where it
comes from.

**ConfigIQ does not scan clusters.** `match` consumes hardware information that
another component produces. Today that is the inference hardware adapter: its
capability export, mounted as a ConfigMap, for offline matching, and its shared
inventory for live review. The service delegates matching and the adaptation of a
manifest to that adapter and adds no discovery of its own. Three consequences
shape the design.

- **Structural, not live.** The adapter describes approved capacity: node types,
  GPUs per node, form factor and placement. It deliberately does not report which
  GPUs are free now. The page says "approved hardware", never "available", and
  nothing here depends on live availability.
- **The adapter's format is a prerelease.** Its snapshot is `v1alpha1` and may
  change. The service pins one exact adapter release, reports that release and the
  snapshot's version in `GET /capabilities`, and refuses a snapshot it does not
  understand with an explicit error. It does not guess. Tests run against a
  committed snapshot fixture, and the image build checks that the pinned adapter
  loads the catalog it fetched. Moving to a newer adapter is a deliberate change.
- **One seam.** Every adapter type stays inside one module of the service. The
  API and the page speak ConfigIQ's vocabulary (hardware, project, placement
  constraints) and carry opaque revisions, and a test fails if adapter imports
  appear elsewhere. Another producer of hardware information, such as a different
  scanner, could be supported by changing that module, or by producing the same
  snapshot. Which producer is canonical is not decided here.

**Live review needs a read-only account, and the operator grants it.** The account
reads the shared inventory the adapter publishes and the platform's version, as
the adapter documents for its reviewers. The chart creates none of these grants.
The offline snapshot path needs no cluster access at all.

**The adapter is a pinned wheel and the image is ours.** The service depends on a
specific adapter release, locked in `uv.lock`. CI lints and tests the service,
and the build workflow publishes and smoke-tests the image, like the other
services.

**The service reports what it can deploy.** The platform versions a recipe may be
deployed to come from `GET /capabilities`. Neither the site nor the plugin
hard-codes one.

**The page adapts to what the deployment can do, never to where it is.** The
controls follow capabilities, and a control that cannot act is absent, not
disabled. This is the rule the existing Deploy control already follows.

| Where | Offered |
|---|---|
| Public site, `catalog` available | Browse recipes, filtered by the catalog's GPU models and platform versions. View a recipe's manifest. **Download**. A link into sizing. No compatibility verdicts, projects or deploy, because there is no hardware snapshot and no cluster. |
| Dashboard, `match` available | Approved hardware classes and a project. Compatibility decisions and reasons. Review of the adapted manifest. **Deploy**, with **Download files** in its dialog. |
| Dashboard, `match` unavailable | The same as the public site, from `catalog`. |

**One vocabulary across pages.** A framed page shows **Deploy**. A standalone page
shows **Download**, whose accessible name and tooltip say "Download manifest for
…". Recipes and sizing results use the same controls and the same dialog family,
the same disabled reasons and the same sentence case. There is no experimental
setting: availability is a capability, not a preference.

**After a create there is nothing new to show.** The framed dialog keeps its
receipt and its status refresh. No message is added to open the console's own
deployment page, and a public page never mentions a create.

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
- The experimental **Deployment artifacts** setting is removed. A `deploy`
  capability in `/api/capabilities` takes over its job, so the control is hidden
  when the deployment has no render service. A saved value from the old setting is
  ignored, and a deployed `embeddedDefaults.deploymentEnabled` is harmless because
  unknown keys are already ignored.
- The build needs network access to the published catalog, and two builds of the
  same commit can carry different catalogs. The recorded revision identifies which
  one a running service has. Tests use synthetic fixtures, so they stay hermetic.
- The renderer's move into this service is decided separately.

## Alternatives considered

- **A dashboard-side cluster API that carries the caller's credential and keeps
  durable receipts.** It was proposed in the roadmap draft. It doubles the trust
  surface, leaves open how the caller's identity reaches the service, and moves
  the hardest security work first. A read-only service behind the proxy and RBAC,
  with writes left on the user's own session, meets the need. It is worth
  revisiting only for a concrete requirement the simpler design cannot meet.
- **Reading Node labels and `HardwareProfile` objects as the user through the
  proxy.** Not chosen for matching: a recipe's fit depends on network bindings,
  form factor, placement and administrator approval, which labels do not carry.
  The labels may later supply "what exists" facts and are compatible with this
  decision.
- **A scanner of our own.** Rejected. Discovery is already being built in more than
  one place, and reconciling them is not ConfigIQ's job.
- **Matching against live availability.** Rejected. Free GPUs are transient, and a
  match has to be about what a cluster can structurally host.

## Not decided here

- Final route, message and field names. The appendix is a sketch for review.
- Whether recipe edits and reviews need durable receipts beyond the existing
  single-use review.
- The site UI. It is designed with the rest of the flow.
- Whether the catalog content moves into this repository permanently.
- Which producer of hardware information is canonical in the long run, and how
  the sizing pages later use the same facts, such as mapping a product to a
  simulator system.

## Appendix: API sketch

This is a proposal. The service README and OpenAPI become the source of truth
when the service lands.

### Service

| Method and path | Purpose |
|---|---|
| `GET /capabilities` | Service and adapter versions, the provenance of the inputs, `catalog`, `match`, `liveReview` and `render` each as `{available, reason}`, and the platform versions a recipe may be deployed to. |
| `GET /recipes/catalog` | Published models and recipes, filtered by model, GPU model, platform and whether older or newer versions are included. Each carries its maturity, scope, evidence and source link, with no compatibility verdict. |
| `GET /recipes/manifest` | The verified source manifest of one recipe as YAML, for download. Refused when its image is a private placeholder. |
| `GET /recipes/options` | Approved hardware classes, the projects the operator configured, and model cards, for the platform versions the caller chose to include, and the current `revision`. The project list is the same for every caller. The plugin's `projects` operation narrows it to the projects the user may create in. |
| `POST /recipes/match` | Recipes for a model, hardware class and project. Each result states a decision, reasons, benchmark evidence and whether it can be deployed. |
| `POST /recipes/review` | The review object below, or an explicit error. Accepts bounded edits: name, model URI and display text. They are applied by the service so the manifest stays service-rendered. Takes the `revision` it was made against and, optionally, the `expectedReviewDigest` of a review already shown (see [detecting a stale review](#detecting-a-stale-review)). |

All routes are read-only toward the cluster. A route for an unavailable
capability is not registered. A manifest whose image is a private placeholder is
never offered as deployable or downloadable, and the service says why.

### Review object

| Field | Meaning |
|---|---|
| `source` | Where the manifest came from: `recipe` or `evaluated`. |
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

### What the catalog routes turned out to be

Recorded when `catalog` was built, because it differs from the proposal above in
three ways.

- **No older or newer filter.** Those are relative to the release a cluster runs,
  and a catalog reader has no cluster. `GET /recipes/catalog` narrows by `gpu` and
  `platform` (`stack version`) instead, and always returns every GPU model and
  platform release so a reader can switch. A recipe is never marked newer or older.
- **One route for both the list and a model's recipes.** Naming a `model` adds its
  `recipes`; without one `recipes` is null, so "not asked" is not read as "none".
  The recipes carry no manifest text, only whether one can be downloaded and why
  not, so a model with many recipes is not a large answer. The manifest is read
  from `GET /recipes/manifest`, which is also the download.
- **A manifest is served only as verified.** One that fails its recorded digest,
  one for a stack that publishes none, and one with a private pre-release
  placeholder image are refused with `manifest_unavailable`, and the listing says
  the same reason beforehand, so no control is shown that cannot work.

A recipe is described by the same code on both paths, and a test holds the fields
they share identical, so a card on a public site and one in a cluster cannot drift.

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
