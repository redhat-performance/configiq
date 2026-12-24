# Embedded deployment

For the roadmap, acceptance criteria and open design questions, see the
[community plugin roadmap](community-plugin/README.md).

> **Status.** The deployment renderer lives in the aimanifests service as the
> `llminferenceservice` target: `POST /deploy` returns the object it creates in
> `manifest`, and `services/aimanifests/README.md` is the contract for it. The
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

## Where to start

This document is the browser contract: origins, messages, the pin, the deploy
gate and the navigation rules. The surrounding material lives elsewhere:

- [Community plugin](community-plugin.md): the whole picture, the plugin and
  chart map, and troubleshooting.
- [Installing ConfigIQ on Kubernetes](kubernetes-install.md): the site chart,
  routes, air-gapped images and verification.
- [Kubernetes prerequisites](kubernetes-prerequisites.md): what a cluster needs
  before a deployment from the page can become Ready.
- [plugin/README.md](../plugin/README.md): the bundle, tools, adapter and
  release versions.
- [e2e/embedded/README.md](../e2e/embedded/README.md): the two-origin harness.
- [Embedded deployment verification](embedded-verification.md): open checks and
  dated live-run records.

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

```mermaid
sequenceDiagram
  participant S as "Site (iframe)"
  participant D as "Dashboard (parent)"
  participant K as Kubernetes API

  S->>D: capabilities:request (request ID)
  D->>K: discovery + projects + access reviews
  K-->>D: permissions for this user
  D-->>S: capabilities:response {deploy}
  D-->>S: navigation:offer(paths)
  D-->>S: plugin:identity(version)
  D-->>S: recipes:offer(capabilities) when the service can match
  Note over S: first valid capability reply pins the origin
  S->>D: navigate:request(path)
  S->>D: deployment:request(review | submit | status)
  D->>K: /api/k8s as the signed-in user
  D-->>S: deployment:response
  Note over S,D: every message checks origin, window and schema,<br/>and a response must also match its request ID
```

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

The console also announces the version of the bundle it is running, in a
`plugin:identity` message sent after the reply for the same reason. The framed
page folds it into the session and names it below the site's own version. A
console that does not send one — or a page that predates it — simply shows no
plugin line; the site never substitutes its own version for the bundle's.

When the plugin chart has installed the recipes service, the console can also
relay recipe requests. It announces that in a `recipes:offer` message after the
reply, and only when the service answered the signed-in user's own request and can
match, so a page that receives none shows no recipes control. The page then sends
`recipes:request` messages, and the console calls the service through the
dashboard's service proxy as the user, checks the answer against the shared
schemas and replies with data or a coded error. The service is cluster-local and
the page never reaches it, so the iframe still holds no credential. A reviewed
recipe is created through the same `review` and `submit` operations as any other
deployment. The messages are in
[`shared/embed-protocol`](../shared/embed-protocol/README.md#recipes).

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

The block is initial input, not authority. The control that reaches a cluster
still renders nothing without the pinned capability handshake below, whatever
this block says. An older block that still names `deploymentEnabled` keeps
working: unknown keys are ignored, and that setting no longer exists.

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
result header, and Recommend sizing repeats it per frontier row. Framed by a
dashboard, Deploy opens the dialog below and creates the serving resource over
the dashboard's proxy; the capability reply is what allows it, independently of
whether the deployment can render a download. A standalone page has no cluster to
create into, so the same position offers **Download**, which saves the bundle,
whenever this deployment can render one (`deploy` in `/api/capabilities`); the
dialog's **Download files** action produces the same bundle for a framed reader
who would rather apply it themselves. The two controls never render together.
A control that cannot act is absent, not disabled.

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

This makes the aimanifests service a dependency of every deployment: the object
is rendered there, not in the browser, and not by the sizing service. The site
chart runs it and points the site at it with `AIMANIFESTS_GATEWAY_URL`; an
installation that runs its own sets that variable. With the variable unset the
site offers no deployment artifact and says why, and it never asks another
service. A service that predates the `llminferenceservice` target refuses the
request explicitly, and the dialog reports that refusal instead of offering a
different target.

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
| `deploy/chart/` | cluster | Helm chart: the site, its Route, the AISimulators service it sizes against, the aimanifests service that renders its deployment artifacts and the pricing service it costs against |
| `components/deploy/` | site, in the iframe | The review dialog; it renders the object the service returned |

The site imports nothing from `plugin/` in shipped code; its embed tests import
the adapter deliberately, to prove the seam without a dashboard. The plugin
imports `shared/` and its own `src/`. That direction is the reason the protocol
lives outside both.

## Build the thin plugin

From the repository root, with Node 24. The package declares its own
dependencies and compiler options, so the bundle needs `plugin/` and
`shared/embed-protocol/` and nothing else from this repository:

```bash
npm ci --prefix plugin
npm run build --prefix plugin
```

The output is `plugin/dist/remoteEntry.js` plus chunks. The bundle names no site;
the chart supplies `site.json` beside it at run time. The plugin consumes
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
site, its AISimulators service, its aimanifests service and its pricing service. See
[Installing ConfigIQ on Kubernetes](kubernetes-install.md).

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.3.0 \
  --namespace configiq --create-namespace \
  --take-ownership \
  --set siteUrl=https://configiq.apps.example.com
```

`siteUrl` is this site's exact HTTPS origin. It is required and shared by every
deployment: the published image is not tied to a site, so a lab, an air-gapped
install and the public site all run the same bundle.

The chart's registration key must match the bundled remote name (`configiq`),
and the site must list the dashboard's origin in `CONFIGIQ_EMBED_ORIGINS` or the
page will size without offering deployment. Because the ConfigMap is shared and
the Dashboard install created it, the release has to adopt it: `--take-ownership`
(Helm 3.17+) does that, and `--set registration.manage=false` installs the
workload only and prints the entry to apply yourself. The chart merges its key
rather than replacing the object; the trade-offs are in
[`plugin/chart/README.md`](../plugin/chart/README.md).

The dashboard samples the ConfigMap and proxies `/_mf/configiq` at start-up, so
roll it after changing either the entry or the image. The end-to-end install
order, the dashboard-side NetworkPolicy and the failure modes are in
[community plugin](community-plugin.md); what a deployment from the page needs
from the cluster is in
[Kubernetes prerequisites](kubernetes-prerequisites.md).

## Air-gapped installs

Three things reach outside the cluster, and each is reported rather than
assumed. With an image built after v0.5.2, each also fails visibly rather than
silently:

- **Simulators.** `AISIMULATORS_GATEWAY_URL` must point at an in-cluster
  AISimulators; with no reachable service every sizing request reports
  `AISIM_UNAVAILABLE`. Nothing falls back to a public host.
- **Deployment artifacts.** `AIMANIFESTS_GATEWAY_URL` must point at an
  in-cluster aimanifests service. Its image carries everything it renders with,
  including the model configs it reads, so it makes no outbound request. With the
  variable unset the site offers no deployment artifact.
- **Optional services.** Set `AICOSTINGS_GATEWAY_URL` to a mirrored pricing
  service or leave it unset: the cost features then report the service as
  unconfigured, with that reason, instead of calling a public host.
  `HF_BASE_URL` points model-config lookups at a mirror. In an image built after
  v0.5.2, unset means the route reports the source as unconfigured; released
  images through v0.5.2 hardcode the public Hub instead.
  `/api/capabilities` tells the UI which of
  these the deployment configured, and an unreadable answer means *unknown*, not
  disabled.
- **The plugin bundle.** The published image is not tied to a site: it reads
  the site from the `site.json` its chart mounts, so an air-gapped install
  mirrors the same image as any other and sets `siteUrl` to this deployment's
  own Route. Building the bundle locally from `plugin/Containerfile` is no
  longer part of an air-gapped install.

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
is Python and this suite is JavaScript, so `deploy-artifact.json` is a captured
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

The open checks and the dated live-run records are in
[embedded deployment verification](embedded-verification.md).
