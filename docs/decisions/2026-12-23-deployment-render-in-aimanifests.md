# ADR: Render deployment artifacts in aimanifests, not AISimulators

**Date**: 2026-12-23
**Status**: Accepted

## Context

[2026-11-25 deployment artifacts](2026-11-25-deployment-artifacts.md) decided that
the service renders a deployment from an already-evaluated `engine` section and
that the browser never assembles manifests. It placed the two endpoints in
AISimulators and said no new service was needed. That was right when the
renderer was the only source of a deployable manifest.

[One service for manifests to review](2026-12-22-aimanifests-service.md) now adds a
second source, tested recipes, and one review screen for both. Deployment is also
becoming central to the product rather than an experiment. Keeping the renderer
in the simulator service has costs:

- The deployment package is about 3,400 lines in seven files, with its own tests,
  a smoke gate and two routes, in a service whose API code is already about
  17,000 lines of Python. A change to a deployment target rebuilds and
  restarts the simulator image, which carries the simulator runtimes.
- The package depends on the rest of the service in one place, the engine models
  (`EngineSection`), and otherwise only on the aisim SDK, whose generator and
  model-facts functions it calls, and on `kustomize`. It is already close to a
  separate unit.
- Deployment is a domain concept, not a simulator one. The engine section it
  renders is the same object other tools can consume, whichever simulator
  evaluated it.

## Decision

**The renderer moves into `services/aimanifests` as its `render` capability.**
It keeps the routes and the contract it has today: `GET /deploy/targets` and
`POST /deploy`, with the same request and the same artifact. Moving comes first,
and renaming to domain paths is a later, separate change.

**The engine contract moves to the shared package first.** `EngineSection` and its
parts become part of the shared `configiq` package. AISimulators re-exports them,
so its own use is unchanged, and a contract test keeps both services on the same
schema. After that, nothing in the deployment code imports from the simulator
service, and a test keeps it that way.

**Callers switch in the same change.** The site's `/api/deploy` and
`/api/deploy/targets` proxies and the MCP gateway read `AIMANIFESTS_GATEWAY_URL`.
When it is unset they return an explicit not-configured error. They never fall
back to AISimulators. The MCP tool names and their contracts do not change.
AISimulators drops its `deploy/` package and routes in the same release.

**There is no deprecation window.** The deployment control has been behind an
experimental setting, which carried the expectation that the surface could move.
During the change one comparison runs the same fixtures through both
implementations and checks that the artifacts match, and then the old one is
deleted.

**Direct callers are told how to move.** The site's own `/api/deploy` routes and
the MCP tool names do not change, so their users see nothing. A client that calls
AISimulators' `/deploy` directly must call the render service instead. It is the
same request and the same response. The REST documentation and its examples move
in the same change, with the new base URL and the prerequisites, the service
README replaces the old section with a pointer, and the release notes say so.

**The three Python services pin the same aisim wheels.** A CI check asserts the
wheel URLs are identical in each `pyproject.toml`, replacing the manual rule in the
release process.

**The site chart renders the service** with its `render` and `catalog`
capabilities, with the fleet updater's image digests and the air-gapped mirroring
notes covering it. `/api/capabilities` reports a `deploy` capability derived from
whether the render service is configured, so the control is hidden, not disabled,
when it is not.

**The evaluated path returns the same review object.** `POST /deploy` keeps its
request and its artifact. The service adds one field to the response, `review`,
which holds the review object defined in
[the service ADR](2026-12-22-aimanifests-service.md#review-object). Existing
clients ignore it. It is built from the artifact as follows:

- `manifest`, `checks` and `warnings` are the artifact's own.
- `digest` is the hash of the canonical manifest, and `reviewDigest` is the hash
  of the manifest with the facts, checks, warnings and changes.
- `facts` are the assumptions the artifact already records: the pinned or
  platform-default image, the model source and how it is acquired, the startup
  budget, the context length, and whether the engine version matches the one
  evaluated.

Whether those facts cover everything a review must show is checked when the
review screen is unified, which is the trigger for filling any gap. The field is
added in the same change that moves the renderer, so the move needs no second
contract change.

**What stays from the earlier decision:** the service renders only limits the
simulator evaluated, a target that would have to render a `not-modeled` limit
refuses, the bundle is pinned and render-checked, and the browser assembles
nothing.

## Consequences

- A third service pins the SDK wheels, so the identical-pins check becomes
  important. The image carries the SDK and `kustomize` but not the simulator
  runtimes. Image size and build time have not been measured.
- The move touches the site proxies, the MCP gateway, the site chart, the fleet
  updater, the air-gapped notes, the service READMEs and the OpenAPI documents. The
  earlier decision is amended by this one on acceptance.
- The chart does not order the site after its services: the site's pods start
  whenever they are scheduled, as they do for sizing and pricing, and a request
  made before the render service is ready fails with the explicit
  `AIMANIFESTS_UNAVAILABLE` error. A rolling update can also leave an old site pod
  calling AISimulators' removed `/deploy` route for the time the pods take to
  roll. Downloading is not a critical path, so this is accepted: the request fails
  with the page's existing explicit error and works on retry once the pods are
  ready. The install documentation says that a render request may fail while an
  upgrade completes.
- The experimental setting is removed as part of the control's change, described in
  the service ADR.
- The hosted sites are not Kubernetes installs. They run each image as a Podman
  quadlet from the deployment repository (`configiq-deploy`), so the move is
  also a change there: an `aimanifests` quadlet beside `aicostings`, the new
  gateway URL in the site's and the MCP gateway's quadlets, and the service in
  the deploy script's unit lists and its CI. The service is reached over the
  host's container network like the others, so no hostname, certificate or
  domain change is needed. **The host changes first.** A site release that
  requires the URL must not reach a host that has no service to call, because
  the host follows the release tag on its own. See
  [the roadmap](../community-plugin/README.md).

## Not decided here

- Renaming the routes to domain names.
- Whether other tools call the render service directly.
- Where the render service runs when a site is hosted outside the cluster. The
  capability model lets each deployment say what it has.

## What the move found

Recorded when the renderer moved, so the decision's numbers are measured.

- **Parity.** The deployment tests of both services were run with every request
  and response recorded, the old implementation at the commit before the move and
  the new one after it. All 65 requests matched: 38 artifacts, 1 archive and 26
  refusals, byte for byte, apart from the `review` field and one sentence in
  `PROVENANCE.md` that names the rendering service. The old implementation was then
  deleted.
- **Image.** About 2.2 GB on arm64. The SDK and what it installs are 840 MB of
  that, the model configs 52 MB, and the pinned llm-d tree and kustomize a few
  tens of MB. A build takes several minutes, almost all of it fetching the model
  configs, and that layer is cached. The service holds about 90 MiB idle and
  peaked at 124 MiB while rendering all three targets.
- **Engine contract and model facts.** The model-facts classifier also moved to
  the shared package (`configiq.model_facts`), because the simulator reports the
  same facts with `include=model_info` and the two must classify a model
  identically. Neither service imports the other, and a test keeps it so.
- **Names.** The two environment variables the renderer read are now
  `LLM_D_VENDOR_DIR` and `KUSTOMIZE_BIN`, matching the service's other unprefixed
  variables. The site's error codes for this path are `AIMANIFESTS_*`, because
  `AISIM_*` named a different service.
- **Errors.** The routes keep FastAPI's `{"detail": ...}` bodies, including for a
  malformed request, so a caller that moved changes only the base URL. The
  service's other routes keep their coded errors. A request to `/deploy` may be
  1 MiB, because it can carry a model's config; elsewhere the limit is 32 KiB.
- **Capability.** `render` is available when the SDK is installed and at least one
  target can render. A target that lacks its inputs is reported unavailable by
  `GET /deploy/targets`, as before. The routes are not registered when `render` is
  off.
- **The review.** `review` is built from the request and the rendered object. It
  uses the recipe review's fields, with `source: "evaluated"` and a provenance
  that names the renderer, the target, the artifact schema and the pins, because
  no catalog or snapshot is involved. `yaml` is the downloaded `manifest.yaml`
  byte for byte, so Download and Deploy show the same text. A target that renders
  files rather than one object has `review: null`. Whether the facts cover
  everything a review must show is still checked when the review screen is
  unified.
- **Callers.** The site's proxies and the `deploy` capability read
  `AIMANIFESTS_GATEWAY_URL`. The MCP gateway has no default for it and answers
  both deployment tools with a 503 naming the variable. Neither asks the
  simulator service.
