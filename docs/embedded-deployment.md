# Embedded deployment

> **Status.** The deployment renderer lives in AISimulators as the
> `llminferenceservice` target: `POST /deploy` returns the object it creates in
> `manifest`, and `services/aisimulators/README.md` is the contract for it. The
> dashboard applies that object as it received it; it renders nothing and maps
> no limits.

Supported layouts are the ones the renderer can express: aggregated
tensor/pipeline/data parallelism and disaggregated prefill/decode, with expert
parallelism only where the evaluated limits describe it. Anything else is
refused with a reason rather than mapped. Layout decisions, version-scoped
compatibility metadata and the catalog request amplification problem are
tracked as [issue 389](https://github.com/redhat-performance/configiq/issues/389)
and [issue 388](https://github.com/redhat-performance/configiq/issues/388).

One ConfigIQ UI codebase serves the public website and every dashboard that
embeds it. Whether a dashboard is attached is runtime configuration and a
browser handshake, not iframe detection, a hostname heuristic, a query
parameter, or a localStorage setting.

## Runtime configuration

```text
CONFIGIQ_EMBED_ORIGINS=https://dashboard.apps.example.com
```

A comma-separated allow-list of exact HTTPS origins: no path, credentials,
query or trailing slash. Each entry is validated; a malformed entry is a
configuration error, not a value to normalise away, because the browser compares
origins byte for byte when it decides who may drive deployment. Up to 16
origins, no duplicates. Unset or empty means standalone, the default.

One deployment can serve several dashboards. There is no separate mode
variable: a non-empty allow-list is what makes this deployment embedded, and an
empty one is what keeps its deployment controls absent.

These are server runtime variables, not `NEXT_PUBLIC_*` build variables.
`/api/integration` is dynamic and non-cacheable, and returns the same shape the
browser validates:

```json
{ "mode": "embedded", "dashboardOrigins": ["https://dashboard.apps.example.com"] }
```

Invalid configuration makes the route return 503 without echoing the value, and
leaves cluster controls absent. It does not prevent sizing.

## Capability handshake

The root layout supplies `EmbedProvider`. In standalone mode it never loads the
bridge or contacts a parent adapter. When an allow-list is configured and the
page is inside an iframe, it loads the bridge and sends a nonce-correlated
capability request to every allowed origin. The browser delivers a message only
to the window whose origin matches the target, so the page learns which listed
dashboard framed it from the reply instead of from a referrer or a query
parameter. The first valid reply pins that origin; a page already pinned will
not be driven by a second listed dashboard.

The child accepts only a versioned response with the current request ID, from
its parent window at a listed origin. The parent helper in
`plugin/src/adapter.ts` likewise accepts only the configured iframe at its exact
ConfigIQ origin. Both schemas reject extra fields. Neither messages nor public
configuration carry tokens, passwords, kubeconfigs or service credentials.

Capabilities refresh every 15 seconds. Failure to answer within 5 seconds
removes deployment controls; replayed and late answers are ignored. Cleanup
removes timers/listeners. Direct top-level visits never enable integration.

The console also advertises the site paths it has a navigable entry for, which
is what lets a link inside the page move the console instead of the frame. That
list travels in a `navigation:offer` message sent after the reply, not inside
it: the capability reply keeps the exact shape every deployed site validates
strictly, so a console never breaks an older page's handshake to gain
navigation. A page that predates the message ignores it, and the site keeps
every link inside the frame until an offer arrives. See
[Navigation and chrome](#navigation-and-chrome).

`attachConfigiqAdapter` is the parent-side entry point.
`createDeploymentOperations` discovers v1alpha2 support and projects where the
current user has create/get permissions. An access-review failure returns false.
The helper does not import React. The plugin imports this implementation
directly, avoiding a separately maintained copy.

## Navigation and chrome

The console owns the navigation. `plugin/src/tools.ts` is one row per page — a
label and the site path — and `extensions.ts` derives both the navigation entry
and the route from it under a `ConfigIQ` section nested inside
`Community plugins`. The page the plugin renders is the frame and nothing else:
no title, no buttons, no explanation, because the console already supplies
those and a second header only makes the plugin look bolted on.

A framed page hides its own masthead and sidebar before the first paint: the
root layout sets `data-framed` on `<html>` when `window.top !== window.self`,
so the frame never shows a navigation that is about to be replaced. The chrome
comes back when the console turns out to have nothing to replace it with —
`FramedNavigation` sets `data-standalone-chrome` after the dashboard answers
without offering any path, and clears it again if an offer arrives later. A
bundle that predates per-tool routes therefore still gets the site's own
navigation, because framing alone must not take away the only way to reach
another page. Both attributes are **presentation only**: they grant no
capability, and deployment controls still require the pinned handshake below.
Framing without a handshake shows the site's chrome again once the framer
question is settled — a reply that offers nothing, a handshake that goes
unanswered, or a deployment that is not configured for embedding at all — and
offers no cluster controls, which is the same authority that page had before.

A cross-tool link inside the page is the console's navigation when the console
has an entry for it. The site intercepts a same-origin anchor click whose
resolved path is in the advertised list (no query, no fragment, no modifier
keys) and posts `navigate:request` with that path; the adapter accepts it only
from its own frame at the pinned origin for a path it advertised, and moves the
console route. A link to the entry the frame is already under (a documentation
subpage linking back to `/docs`) is left to the frame, because moving the
console to the route it already shows would do nothing. Anything else — a
documentation subpage, an in-page anchor, a link carrying state in a query —
keeps navigating inside the frame, so the console URL stays on the entry and the
page remains reachable. The message
carries a path rather than a URL: both sides parse `sitePathSchema`, which
refuses a scheme, host, query, fragment, backslash or traversal.

The rationale, including why the site is not served a wildcard route and why
framing detection is allowed to decide presentation but not authority, is in
[`docs/decisions/2026-12-15-plugin-native-navigation.md`](decisions/2026-12-15-plugin-native-navigation.md).

## Defaults for plugin pages

A deployment can give its framed pages different starting assumptions from the
same site visited directly. `public/config.json` carries an `embeddedDefaults`
block:

```json
"embeddedDefaults": {
  "simulator": "blis",
  "deploymentEnabled": true,
  "deploymentTarget": "llminferenceservice"
}
```

`SettingsProvider` reads the block only when the document is framed, and only
for values the reader has never saved. A saved preference always wins. The
configured simulator applies only when `GET /simulators` lists that id, and a
configured deployment target is used only while the target catalog offers it
and marks it available; otherwise the catalog's own default applies, so a page
never starts on a value it cannot select or that the service would refuse. The
site does not write a profile value to storage, so visiting it directly
afterwards still starts from the site's own defaults.

The block is initial input, not authority. The deployment-artifact switch is a
preference; the control that reaches a cluster still renders nothing without
the pinned capability handshake below, whatever this block says.

## Rendering rule

A deployment control renders **null**, not a disabled placeholder, unless a
validated adapter connection advertises deployment capability:
`useEmbed().canDeploy` is false outside the provider and until the first
validated reply, so a page without a pinned dashboard cannot offer the operation
at all. `ClusterDeployButton` applies that gate itself. Existing "Deploy
artifact" export remains a separate standalone feature and retains its existing
Settings toggle.

This is a presentation/capability gate, not an authorization boundary. Cluster
operations use the current dashboard user's `/api/k8s` proxy. Permission checks
are repeated at review, submit and status retrieval; Kubernetes performs final
authorization and admission.

## Deployment flow

Recommend sizing and Predict performance show one **Deploy** control in the
result header, and Saved results repeat it per row. Framed by a dashboard,
Deploy opens the dialog below and creates the serving resource over the
dashboard's proxy; the capability reply is what allows it, independently of the
experimental Deployment artifacts setting. A standalone page has no cluster to
create into, so the same position offers **Deploy artifact** when that setting
is on, which downloads the bundle; the dialog's **Download files** action
produces the same bundle for a framed reader who would rather apply it
themselves. The two controls never render together.

1. Opening the dialog automatically loads the projects you are permitted to deploy
   to, showing a loading state while the check runs; select a project once the
   list resolves. There is no manual load button.
2. State what the service cannot derive: a required model location, optionally a
   new resource name, an image you have verified, and any node labels, CPU cores
   and host memory each replica needs. These are deployment assumptions, not
   estimates. The dialog chooses no model-source scheme of its own: the target
   lists the schemes it accepts and whether each is mounted or copied, and the
   location is required so no source is assumed on your behalf. Leave an
   optional field empty and the platform's serving template decides it.
3. Review: the dialog asks the deployment service to render the object from the
   evaluated limits and the assumptions above. The service returns the object
   with its checks and warnings; the parent then validates that object and
   submits it with `dryRun=All&fieldValidation=Strict`. It returns the object,
   warnings and a five-minute, single-use review ID.
4. Explicitly acknowledge the manifest and click **Create deployment**. The
   parent rechecks permissions and POSTs the exact reviewed manifest. It never
   patches an existing resource or automatically retries a create.
5. Creation returns a resource UID, not a Ready claim. Status refresh retrieves
   conditions and rejects a replacement resource with a different UID.

Both directions validate origin, window, schema, version and correlation ID.
Deployment messages carry the object to review or review/status results, never
dashboard credentials or an unvalidated manifest. A timeout after submit is
ambiguous: check the named project resource before opening another review.

What can be rendered is bounded by the target the service advertises, not by
this page. `GET /deploy/targets` lists each target's modes, engine releases,
model-source schemes and required APIs, and the renderer either produces an
object or answers with an explicit refusal. Aggregated and disaggregated layouts
are both rendered from the evaluated result; a limit the target cannot reproduce
is refused rather than defaulted, and a target that renders files rather than a
serving resource says so in the dialog instead of creating something else.

Expert-parallel layouts the evaluated answer cannot express are refused by the
renderer with a reason. The browser does not map expert fields or decide whether
a model is dense: that judgement belongs to the evaluated limits and to the
object the service renders from them.

This makes the AISimulators deployment service a dependency of every deployment:
the object is rendered there, not in the browser. This repository does not ship
that service; point `AISIMULATORS_GATEWAY_URL` at a deployment of it. A service
that predates the `llminferenceservice` target refuses the request explicitly,
and the dialog reports that refusal instead of offering a different target.

The dashboard deployment asks the service for the model's architecture facts
beside an evaluated answer, and a saved comparison records them, but no review
reads them: an API image that serves no `model_info` section cannot block a
deployment.

No model credentials, external route, or additional RBAC are created. Image
version compatibility and node labels are explicit review assumptions;
admission does not prove them or guarantee scheduling. Hardware profile, DRA
and multi-node mappings require later implementations.

## Plugin layout

| Path | Runs where | Contents |
| --- | --- | --- |
| `shared/embed-protocol/` | both sides | Channel name, message schemas, rendered-manifest and operation schemas, origin rule, embed configuration schema |
| `lib/embed/` | site, in the browser | Runtime configuration reader, capability bridge, integration tests |
| `plugin/` | dashboard | Module Federation remote `configiq`: `src/tools.ts` lists the tools, `extensions.ts` registers the app area, the nested navigation section, one entry per tool and its route; `ConfigIQPage` frames the site at the mounted entry and mounts the adapter |
| `plugin/src/` | dashboard | Parent-side adapter and `/api/k8s` operations |
| `plugin/chart/` | cluster | Helm chart: the static bundle Service and its registration entry |
| `components/deploy/` | site, in the iframe | The review dialog; it renders the object the service returned |

The site imports nothing from `plugin/`; the plugin imports `shared/` and its
own `src/`. That direction is the reason the protocol lives outside both.

## Build the thin plugin

From the repository root, with Node 24. The package declares its own
dependencies and compiler options, so the bundle needs `plugin/` and
`shared/embed-protocol/` and nothing else from this repository:

```bash
npm ci --prefix plugin
CONFIGIQ_URL=https://configiq.apps.example.com npm run build --prefix plugin
```

The output is `plugin/dist/remoteEntry.js` plus chunks. The plugin consumes
React 18 and PatternFly 6 from the dashboard; the embedded Next.js app continues
to use its own React 19. The container build context is the repository root,
with `-f plugin/Containerfile`.

## Install the plugin

`plugin/chart` deploys the bundle and registers it. A dashboard reads exactly
one installer-owned ConfigMap, `community-plugins-config` in
`redhat-ods-community-plugins`; each key is a Module Federation remote name and
each value says where that remote's bundle is served. There is no separate
plugin manifest.

The site this plugin frames is installed separately: `deploy/chart` runs the
site and its AISimulators service. See
[Installing ConfigIQ on Kubernetes](kubernetes-install.md).

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.1.2 \
  --namespace configiq --create-namespace \
  --take-ownership
```

The chart's registration key must match the bundled remote name (`configiq`),
and the site must list the dashboard's origin in `CONFIGIQ_EMBED_ORIGINS` or the
page will size without offering deployment. Because the ConfigMap is shared and
the Dashboard install created it, the release has to adopt it: `--take-ownership`
(Helm 3.17+) does that, and `--set registration.manage=false` installs the
workload only and prints the entry to apply yourself. The chart merges its key
rather than replacing the object; the trade-offs are in
[`plugin/chart/README.md`](../plugin/chart/README.md).

## Air-gapped installs

Three things reach outside the cluster, and each is reported rather than
assumed. With an image built after v0.5.2, each also fails visibly rather than
silently:

- **Simulators.** `AISIMULATORS_GATEWAY_URL` must point at an in-cluster
  AISimulators; with no reachable service every sizing request reports
  `AISIM_UNAVAILABLE`. Nothing falls back to a public host.
- **Optional services.** Set `AICOSTINGS_GATEWAY_URL` to a mirrored pricing
  service or leave it unset: the cost features then report the service as
  unconfigured, with that reason, instead of calling a public host.
  `HF_BASE_URL` points model-config lookups at a mirror. In an image built after
  v0.5.2, unset means the route reports the source as unconfigured; released
  images through v0.5.2 hardcode the public Hub instead.
  `/api/capabilities` tells the UI which of
  these the deployment configured, and an unreadable answer means *unknown*, not
  disabled.
- **The plugin bundle.** The ConfigIQ URL is compiled in, so an air-gapped
  install builds its own image from `plugin/Containerfile` with its own
  `CONFIGIQ_URL` and installs that image with the chart. The published image
  points at the public site and is not usable behind an air gap.

A model still has to be reachable from the cluster. A `pvc` source is mounted
and read in place, and a cluster-side preflight can confirm the claim exists. An
`oci`, `s3` or `hf` source is reported as declared, because a preflight cannot
read it. `s3` and `hf` copy weights at startup, so they need a reachable object
store or hub mirror, and the startup probe budget is derived from the weight size
at a conservative throughput.

## Testing the channel

`e2e/embedded/` runs the real adapter and the real operations module in a real
browser, on two real origins, and is the only test that covers the seam:
`postMessage` origin matching, the pin, the deploy dialog and the object the
dashboard posts, and a cross-tool link moving the console route instead of the
frame.

```bash
npm run test:e2e:embedded        # builds, then runs both origins with stubs
```

The suite stands up a dashboard at `https://localhost:9443` and serves the site
at `https://127.0.0.1:9443` through one TLS listener, with
`CONFIGIQ_EMBED_ORIGINS=https://localhost:9443`. A third origin is served but not
allowed, to prove an unlisted dashboard is never answered. Only the site's
`/api/*` answers and the dashboard's Kubernetes calls are fixtures; the renderer
cannot run on macOS or a CI runner, so `deploy-artifact.json` is a captured
`POST /deploy` response.

The same harness forwards to a live API server for a read-only run:

```bash
kubectl proxy --kubeconfig "$KUBECONFIG" --port 8001 &
KUBE_API_PROXY_URL=http://127.0.0.1:8001 npx playwright test \
  --config=playwright.embedded.config.ts embedded-live
```

That run proves the object the browser posts is admissible under the installed
CRD with the user's own permissions. It cannot create anything: the proxy
forwards only reads, access reviews and `dryRun=All` writes, and refuses
everything else with 403. Creation, scheduling and readiness still need a
cluster with free GPU capacity.

## Remaining integration verification

### Team decision pending: align evaluated and deployed vLLM versions

**Status: discussion proposal, not an agreed implementation requirement.**
Defer changes to image defaulting and version-matching behavior until the team
reaches consensus. The current explicit-image implementation remains in place.
Tags are now accepted in the local implementation alongside digest references,
per user request. They are forwarded unchanged, not resolved or version-matched.
This tag support has not yet been exercised in a live cluster.

Leaving the image empty deploys whatever the platform's serving template
selects, which may be a different vLLM version from the one used to evaluate the
recipe; the review states that the runtime version is unknown at render time.
The team needs to decide whether the cluster runtime or the evaluated recipe
should drive image selection, what constitutes a sufficient version match, and
how unknown or unsupported versions should be handled.

Proposed considerations for that discussion:

- Show the evaluated serving backend/version from the result's engine section.
  A vLLM version is not itself an image reference: prepopulate an image override
  only when a verified version-to-image mapping is available.
- Discover the image that the selected LLMInferenceService template/configuration
  would resolve to, then establish its embedded vLLM version from authoritative
  release metadata, image provenance or runtime evidence. Do not equate a RHOAI
  or RHOAI Inference Server product version with the embedded upstream vLLM
  version, or infer that version from an opaque image digest.
- Prefer a cluster-aligned flow: resolve the intended runtime first, check the
  simulator service's supported backend versions, and request a fresh sizing
  result for that runtime version. Keep simulator identity separate from the
  serving runtime version.
- For an existing recommendation, compare its evaluated backend/version with
  the template runtime. If they match, allow an empty image field and omit the
  image override. Otherwise offer a verified matching image override or an
  explicit recalculation for the cluster runtime; never silently relabel or
  reuse the old result as though it had been evaluated for another version.
- Preserve unknown and unsupported states. Product patches may mean an upstream
  version match alone does not establish exact runtime equivalence; record the
  mapping evidence and its confidence rather than claiming an exact match.
- Revalidate the resolved runtime at review/submit. Changing the image or target
  runtime invalidates the prior compatibility assessment and deployment review.
- Keep cluster discovery in the dashboard adapter and simulator capability/
  backend-version acceptance in AISimulators. The generic UI displays resolved
  information and forwards explicit user intent.
- Update the dialog, deploy request contract, renderer, review warnings and
  tests for verified inheritance, explicit overrides, mismatches, unknown
  versions, unsupported backend versions and changed template resolution.

### Pending live checks

1. When GPU capacity is available, verify create, scheduling, runtime readiness
   and inference on a real cluster. The live dry-run is automated in
   `e2e/embedded/embedded-live.spec.ts` and documented above; create is not.
2. Extend the resource mapper for hardware profiles and topologies beyond the
   tensor-parallel aggregated and disaggregated layouts it renders today.
3. Verify the framed site under the dashboard's real OAuth session: login
   redirects, third-party cookie policy, and assets loading from the site's own
   origin rather than the dashboard's.

## Verification record

The records below describe the earlier browser-rendered review and the images
that carry it, in a private registry that is not published. Digests are kept so
a holder of those images can identify the build; the registry path is not part
of the record. They remain valid as evidence for the handshake,
`dryRun=All&fieldValidation=Strict` review, RBAC projection and live lifecycle
they describe; the review payload has since moved to the object the service
renders.

### 2026-12-14 embedded review against the live CRD

`e2e/embedded/embedded-live.spec.ts` ran in Chromium through `kubectl proxy`
against a development cluster as `system:admin`:

- The capability probe read discovery, the project list and the per-project
  access reviews, and answered `deploy: true` in about a second.
- Review posted the object the renderer produced to the create collection of a
  project the caller could create in, as
  `.../llminferenceservices?dryRun=All&fieldValidation=Strict`, and the API
  server accepted it, so the rendered object is admissible under the installed
  `serving.kserve.io/v1alpha2` CRD with the calling user's permissions.
- The target project held no `LLMInferenceService` before or after the run. The
  proxy forwards only reads, access reviews and dry runs.
- The adapter's posts were exactly one dry run plus access reviews; nothing was
  persisted.

### 2026-12-04 live verification

Verified in Chrome on December 4, 2026 (host date; December 5 UTC). Both
`cp-configiq` Deployments had one updated, available and Ready replica. The web
runtime then used the superseded `CONFIGIQ_MODE` configuration and trusted
`https://rh-ai.apps.example.com`. The existing OAuth protection and external
backend URLs remain in use.

| Component | Tag | Deployed digest |
| --- | --- | --- |
| Web | `web-rhoai-20261204` | `sha256:b93f5826dde292ca6001eb78ee60d72dc32415c5d87490e3994ca13f26f98d5c` |
| Plugin | `ui-rhoai-20261204-r2` | `sha256:1266657bcb2da5931590e244bac05dd14939d5c92a7233c3cfd1bca60d20a9c9` |

These images include uncommitted work on the adopted branch, based on `a2e71cc`.
The container build cannot resolve the external worktree gitdir, so its version
endpoint reports commit `unknown`; the deployed image digests identify the build.

Chrome verified:

- Validated parent capability discovery and project permission checks.
- A real Predict performance result for `Qwen/Qwen3-8B`, aggregated, TP=1.
- Explicit project `cp-configiq`, one H200 GPU per replica, 8 CPU cores and
  32 GiB host memory supplied to the review.
- Dashboard POST with `dryRun=All&fieldValidation=Strict`; the proxy returned
  HTTP 200 with a `serving.kserve.io/v1alpha2` `LLMInferenceService` body.
- Review manifest and warnings rendered; Create remained disabled without
  acknowledgement.
- No create requests attempted, no observed Authorization headers to the web
  origin, and no browser page errors on the successful run.

The cluster had no free GPUs. Verification stopped before submit.
The named preview `cp-configiq/configiq-aggregated-dryrun` was confirmed absent.
Admission does not prove that the selected runtime image matches the evaluated
vLLM version, that resources will schedule, or that inference will succeed.

The initial plugin image failed startup with HTTP 403 because copied local
bundle files were not readable by the arbitrary OpenShift UID. The container
now excludes local plugin output from its build context and explicitly makes
generated static assets readable. Local UID 12345 readability and the subsequent
OpenShift rollout passed.

Observed limitations:

- Recommendations reporting TP=2 and expert TP=1 were rejected by the then-strict
  mapper, including the tested dense Qwen recommendations. The mapper has since
  moved into the service, which refuses a layout it cannot express and reports
  the reason.
- Some catalog requests intermittently returned 502 during verification.
  Explicitly selecting H200 from the loaded catalog allowed the successful
  prediction run. This external-catalog behavior remains unresolved.

Sanitized local evidence:
`/tmp/opencode/configiq-browser/rhoai-live-result.json` and
`/tmp/opencode/configiq-browser/rhoai-live-review.png`.

### 2026-12-06 private API build

The parent built and pushed three images to the same private registry:

| Component | Digest |
| --- | --- |
| API, tag `api-rhoai-20261206-model-facts` | `sha256:57aeda948fbb6b686cb9d33421d56428fbaf74b6b4d53ddb801391bf4aa47270` |
| Web, 2026-12-06 build | `sha256:f17d2dda4d2b88b0c8b7914b09d9c570f2b1cc10ecdf4fd7da70173d46a630dd` |
| Plugin, 2026-12-06 build | `sha256:e9f65323f841521be0cd41e15c41adb79104688f1ad62c5470cb2284b7202f2b` |

The API image is a temporary overlay on the published AISimulators 0.5.2 image
`ghcr.io/redhat-performance/aisimulators@sha256:3be1927ade19744998828a5f50f56d9f8ac0ea4b3c7e91c2f837c2f95ccfb451`
(label revision `a2e71cc8f36243add966f73daacff64f1cc2c1cf`, the exact worktree
base). It replaces only `services/aisimulators/tools/api_service`, keeping the
base image's pre-warmed AISim data, released dependencies, BLIS, kustomize, and
llm-d vendor tree. The overlay is valid only while `pyproject.toml`,
`services/configiq-py`, and `services/scripts/install-deps.py` match that base.

Pre-deployment container checks with networking disabled and an arbitrary
UID/GID `10001:0` passed: `GET /systems` returned 200. The facts the review used
now arrive with the evaluated answer as `include=model_info`. Server-side
dry-run of the Deployment and Service also passed.

The `configiq-aisimulators` Deployment and ClusterIP Service, the web image and
the plugin image all rolled out successfully. The deployed web completed a live
recommend dry run (request `size_ddb7d7f8d585`): `Qwen/Qwen3-32B` sized at
2 GPUs, 1 replica, TP2/ETP1/EP1; all catalog calls returned 200; the dashboard
dry run returned 200 in a developer project; the review rendered. The run produced no
page errors, no web authorization headers, and no creates.

This confirmed the sizing, catalog, model-facts and review dry-run path on
2026-12-06.

### 2026-12-07 live lifecycle

The opt-in UI helper (`CONFIGIQ_CREATE=1`) then created
`cp-configiq/configiq-qwen32b-tp2-smoke` (UID
`bb974cc1-61ae-49fa-88cf-f5508863fc0b`) from a fresh recommend request
`size_fe29255f1f6f`: `Qwen/Qwen3-32B`, TP2/ETP1/EP1, 1 replica, 2 GPUs. The run
had no page errors, blocked writes, or web Authorization headers. Evidence:
`/tmp/opencode/configiq-browser/rhoai-create-result.json` and
`rhoai-create-receipt.json`.

The first start downloaded the model for 1226 s (~20 min 26 s). The UI/template
default startup probe window (60 × 10 s) expired and killed the main container
while it was loading 6/17 shards, before it became ready. With explicit user
approval, the parent extended only that test resource's startup window to 40
minutes by patching its source LLMInferenceService: `main.startupProbe` HTTPS
`/health` on port 8000, `periodSeconds: 10`, `timeoutSeconds: 1`,
`failureThreshold: 240`; the patch was UID-tested. The controller's replacement
pod re-downloaded and loaded the model, reached Ready with all conditions true
at 2026-12-07T05:28:58Z, and had zero restarts. The renderer now derives that
budget from the model source and weight size instead of waiting for the default
to expire.

Runtime reported vLLM `0.31.0+rhaiv.8`; the image digest matched the documented
`6685c...` reference. The rendered arguments were preserved: TP2,
max-model-len 2176, max-num-seqs 256, max-num-batched-tokens 8192, block-size
64, GPU utilization 0.9, and prefix caching on.

Inference was verified with `python urllib` from the `main` container through
the actual internal Service over HTTPS on port 8000, with TLS verified against
`service-ca.crt`: `POST /v1/chat/completions` for `Qwen/Qwen3-32B` with
`temperature: 0`, `max_tokens: 64`,
`chat_template_kwargs.enable_thinking: false` and the prompt
"Reply with exactly: TP2 inference works" returned HTTP 200 with content
"TP2 inference works" and usage `prompt_tokens: 20`,
`completion_tokens: 5`, `total_tokens: 25`. The first attempt on the default
443 timed out; inspecting the Service identified port 8000, and the retry
succeeded.

Cleanup used the verified UID: a normal `oc delete` of the
LLMInferenceService completed, the generated Deployment and Service were gone,
and `oc wait --for=delete` for the replacement pod succeeded. The private API,
web and plugin remain running.

This is a completed smoke lifecycle, not proof of performance accuracy or of
all serving modes. The runtime-versus-evaluated vLLM version policy remains
pending. No cluster-action record was made (the user declined); this is
integration verification documentation only.

The December 4 digests above remain the rollback baseline for the web and
plugin.
