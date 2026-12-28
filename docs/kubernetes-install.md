# Installing ConfigIQ on Kubernetes

`deploy/chart` installs the ConfigIQ site, the AISimulators service it sizes
against, and the pricing service it costs against with the Valkey store behind
it. The [plugin chart](../plugin/chart/README.md) is separate: this chart runs
the site, and that one registers the site inside an OpenShift AI Dashboard.

```mermaid
flowchart LR
  user["Browser"]
  route["Route configiq"]
  site["configiq-site<br/>:3000"]
  aisi["configiq-aisimulators<br/>:7860"]
  aim["configiq-aimanifests<br/>:8080"]
  aic["configiq-aicostings<br/>:8080"]
  vk["configiq-valkey<br/>:6379"]
  dash["Dashboard<br/>optional"]

  user --> route --> site
  site -- "AISIMULATORS_GATEWAY_URL" --> aisi
  site -- "AIMANIFESTS_GATEWAY_URL" --> aim
  site -- "AICOSTINGS_GATEWAY_URL" --> aic
  aic -- "VALKEY_URL" --> vk
  dash -- "iframe + postMessage" --> route
  site -. "CONFIGIQ_EMBED_ORIGINS" .- dash
```

Both work on any Kubernetes cluster that can serve a Route (`route.enabled=true`
is the default) or an equivalent ingress (`route.enabled=false`, bring your own
Ingress to the Service).

The operator map, including the dashboard-side NetworkPolicy and the
registration flow, is [community plugin](community-plugin.md). Before creating a
model deployment from the page, check
[Kubernetes prerequisites](kubernetes-prerequisites.md).

## What it renders

| Object | Purpose |
| --- | --- |
| Deployment `configiq-site` | The Next.js site. Holds no cluster credentials and mounts no service account. |
| Service `configiq-site` | Port 3000, the same port the container listens on. |
| Route `configiq` | Optional. Edge TLS by default. |
| Deployment `configiq-aisimulators` | The sizing service. CPU only: it runs the simulator and never needs a GPU. |
| Service `configiq-aisimulators` | Port 7860, used as `AISIMULATORS_GATEWAY_URL` by the site. |
| Deployment `configiq-aimanifests` | The service that renders the deployment artifact behind Download and Deploy, and serves the published recipe catalog behind the Recipes page. CPU only and read-only: it holds no token, the chart creates no RBAC for it, and it makes no outbound request. |
| Service `configiq-aimanifests` | Port 8080, used as `AIMANIFESTS_GATEWAY_URL` by the site. |
| Deployment `configiq-aicostings` | The pricing service. CPU only; it scrapes provider catalogues on a schedule (`aicostings.scrapers`), caches them in its store and serves them from there. |
| Service `configiq-aicostings` | Port 8080, used as `AICOSTINGS_GATEWAY_URL` by the site. |
| Deployment `configiq-valkey` | The store behind the pricing service. An in-memory cache with no volume. |
| Service `configiq-valkey` | Port 6379, ClusterIP only, reached through `VALKEY_URL`. |

The site is anonymous by design. It reads no cluster API and holds no token:
deployment actions happen in the Dashboard that frames it, under the signed-in
user, over the [embed protocol](../shared/embed-protocol).

## Install

```bash
helm install configiq deploy/chart \
  --namespace configiq --create-namespace \
  --set route.host=configiq.apps.example.com \
  --set 'site.embedOrigins[0]=https://rh-ai.apps.example.com'
```

`image.tag` defaults to the chart's `appVersion`, which is a released, immutable
image. An install that tracks `main` passes `--set image.tag=dev --set
image.pullPolicy=Always`, and one that needs bit-for-bit reproduction pins a
digest with `--set image.digest=sha256:…`.

`site.embedOrigins` is the list of Dashboard origins allowed to frame the site
and offer deployment controls. It is exact and includes the scheme. Leaving it
empty is a supported, standalone deployment: the site sizes normally and shows
no deployment controls. Nothing is inferred from a referrer or `window.parent`.

Then verify what the deployment says about itself:

```bash
curl -s https://configiq.apps.example.com/api/health
curl -s https://configiq.apps.example.com/api/capabilities
curl -s https://configiq.apps.example.com/api/integration
```

`/api/capabilities` reports each optional service as available or unavailable
**with the reason**, and `/api/integration` reports `standalone` or `embedded`
plus the origins it trusts. Neither assumes a public host: an unset
`AICOSTINGS_GATEWAY_URL` is an unconfigured feature, not a request to somebody
else's service. An image built after v0.5.2 treats an unset `HF_BASE_URL` the
same way; released images through v0.5.2 hardcode the public Hub and still reach
for it.

## Values that matter

| Value | Default | Notes |
| --- | --- | --- |
| `image.tag` | chart `appVersion` | `dev` moves; pair it with `pullPolicy: Always`. |
| `image.digest` | unset | When set, `tag` is ignored. |
| `site.aisimulatorsUrl` | the release's own Service | Point at a shared AISimulators instead of running one. |
| `aisimulators.enabled` | `true` | `false` renders no sizing service; pair with `site.aisimulatorsUrl`. |
| `site.aimanifestsUrl` | the release's own Service | Point at a shared deployment service instead of running one. |
| `aimanifests.enabled` | `true` | `false` renders no deployment or recipes service; pair with `site.aimanifestsUrl`, or with `AIMANIFESTS_GATEWAY_URL` from `site.existingSecret`; with none of the three the site offers no deployment artifact. |
| `aimanifests.resources` | `100m` CPU and `128Mi` request, `512Mi` limit | Idle it is about 90 MiB, and rendering every target peaked at 124 MiB. |
| `aisimulators.resources` | CPU request `1`, limits `8Gi` memory, `512Mi` request | A Pareto sweep needs the headroom; at `2Gi` it answers with no evaluated candidates. A BLIS sweep is about fifty CPU-seconds of short simulator runs, so give the pod two or more CPUs. A CPU *limit* is honoured: sweeps run no more processes at once than it allows, and on one CPU a BLIS sweep stops at its time budget with a partial frontier. |
| `aisimulators.pareto.*` | BLIS: 60 s budget, 16 at once, 640 runs, screening `on`. AISim: 80 trials, 16 at once | How much a Pareto sweep may do. These are the cluster defaults and assume more room than the public site's image defaults (30 s, 8 at once, 400 runs, 30 or 40 trials). Parallelism is a ceiling that the pod's CPU and memory limits lower. Set `blisScreening: "off"` to run every point that can be busy when the CPU is there for it: the chart's 640-run cap covers the 574 of a one-node grid, and `blisBudgetSeconds` must allow the time. Setting a value to `0` leaves the image default. |
| `site.embedOrigins` | `[]` | Exact Dashboard origins. Empty means standalone. |
| `site.costingsUrl` | the release's own Service | Point pricing at a shared service instead of running one. |
| `aicostings.enabled` | `true` | `false` renders no pricing service and no store; pair with `site.costingsUrl` or accept `COSTINGS_UNCONFIGURED`. |
| `aicostings.valkeyUrl` | the release's own Service | External Valkey; setting it renders no bundled store. A URL with credentials goes in `aicostings.existingSecret` (with `valkey.enabled=false`), which references `VALKEY_URL` by key. |
| `aicostings.scrapers` | `all` | `all` scrapes the public feeds; `curated` makes no outbound request, serves only what ships in the image and replaces whatever a previous mode left in the store; `none` refreshes nothing and serves the store as it stands, so it needs one that already has data — an external store another deployment fills (`aicostings.valkeyUrl` or `VALKEY_URL` from `aicostings.existingSecret`), or a bundled store an earlier `all`/`curated` release filled. A fresh bundled store is empty and nothing here writes to it. Entries expire on their own TTLs (25 hours for a model catalogue, seven days for cloud rates and hardware) and reads do not renew them. Any other value refuses to start. |
| `valkey.enabled` | `true` | Rendered only while `aicostings.enabled=true` and `aicostings.valkeyUrl` is empty. The cache keeps nothing on disk. |
| `site.hfBaseUrl` | unset | `HF_BASE_URL`, for model-config lookups through a mirror. Only an image built after v0.5.2 reads it; see [air-gapped installs](#air-gapped-installs). |
| `site.existingSecret` | unset | Import a Secret's keys as environment variables (for example `INFERENCEX_HF_TOKEN`). It may carry `AICOSTINGS_GATEWAY_URL` while `aicostings.enabled=false`; `site.costingsUrl` wins when set. |
| `route.host` | router-assigned | Set it: the Dashboard and the plugin bundle both need the final URL. |
| `route.enabled` | `true` | `false` on a cluster without the OpenShift Route API. |
| `route.timeout` | `120s` | `haproxy.router.openshift.io/timeout`. Must outlast `AISIMULATORS_TIMEOUT_SECONDS` (90s default), or a Pareto sweep dies at the router as a bare 504. Empty inherits the platform default. Only rendered when this chart creates the Route. |

A Route installed without that annotation inherits the router's 30-second
default. A Pareto sweep on a large model can take longer, so the failure arrives
as an empty 504 rather than the site's own timeout message. If the page reports
that a proxy timed out, raise `route.timeout` (or set the annotation yourself via
`route.annotations`) above `AISIMULATORS_TIMEOUT_SECONDS`.

`route.timeout` only reaches the Route this chart renders. On an install with
`route.enabled=false`, raise the response timeout on the ingress controller that
serves your own Ingress instead; the site's own budget is the same 90 seconds,
and that controller must outlast it too.

## Register the Dashboard plugin

One plugin image serves every deployment: the site it frames is read at run time
from a `site.json` the chart mounts beside the bundle, so the install states the
site instead of choosing an image. Install the chart with registration turned
off, then own the ConfigMap entry yourself:

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.3.0 --namespace configiq \
  --set siteUrl=https://configiq.apps.example.com \
  --set registration.manage=false
```

`siteUrl` is required and must be the exact HTTPS origin of this site's Route —
no path, no trailing slash. The chart will not render without it, and a page that
cannot read the value says so rather than framing a different site.

```bash
kubectl -n redhat-ods-community-plugins get configmap community-plugins-config -o jsonpath='{.data}'
# add, without replacing other plugins' keys:
#   configiq: '{"backend":{"remoteEntry":"/remoteEntry.js","authorize":false,"tls":false,
#     "service":{"name":"configiq-plugin","namespace":"configiq","port":8080}}}'
```

Two cluster-level facts are easy to miss:

- **NetworkPolicy.** If the Dashboard namespace egresses only to named peers,
  allow TCP 8080 from the Dashboard pods to the plugin pods; otherwise the
  remote loads as a blank frame.
- **The remote is sampled, not watched.** Roll the Dashboard once after changing
  the ConfigMap (`kubectl -n redhat-ods-applications rollout restart
  deploy/rhods-dashboard`), and again after changing the plugin image, because
  the Dashboard proxies and caches `/_mf/<remote>`.

`registration.manage=true` works only when this chart creates the ConfigMap. On
a Dashboard that already owns it, server-side apply reports a field conflict
with `kubectl-create`; that is the signal to use the path above, not to force
the apply.

### The recipes service

The plugin chart can also install a read-only service that matches published
recipes to hardware you have approved. It is off by default and needs a ConfigMap
you supply, an image tag or digest you name, and permissions you grant: see
[the chart](../plugin/chart/README.md#recipes) for the values and
[Kubernetes prerequisites](kubernetes-prerequisites.md#matching-recipes-to-approved-hardware)
for what the cluster must provide. Mirror its image for an air-gapped install
(see below). It carries the recipe catalog from when it was built.

The full install order — site, registration, dashboard rollout — and the failure
modes are in [community plugin](community-plugin.md). What the cluster needs
before a deployment from the page can become Ready is in
[Kubernetes prerequisites](kubernetes-prerequisites.md).

## Upgrades and removal

`helm upgrade` replaces the site and workload pods; the Route host and the
Dashboard entry are unchanged.

```bash
helm upgrade configiq deploy/chart -n configiq --reset-then-reuse-values
```

`--reset-then-reuse-values` (Helm 3.14 or later) keeps this release's own values
and merges them over the chart's defaults, so an upgrade gains new defaults and
new workloads without dropping anything the release set. `--reuse-values` alone
is refused: it discards the chart's defaults, which last worked while every
value the templates read was already in the release. A release installed before
`route.timeout`, the pricing workloads (chart 0.2.0) or the deployment service is
the case that fails first. An install that must not run the pricing service passes
`--set aicostings.enabled=false`; one whose pricing lives elsewhere passes
`site.costingsUrl` as well. The same holds for the deployment service:
`--set aimanifests.enabled=false`, with `site.aimanifestsUrl` when another one
serves the site. Rendering a deployment artifact moved from the sizing service to
this one, so a site that is upgraded needs it. A render request can fail while the
site and service pods roll, and works on retry once they are ready.

Removing the release deletes the site, the sizing service and, when rendered,
the pricing service and its store. The plugin release is separate: its Service
and its `configiq` key in `community-plugins-config` stay, so the Dashboard
keeps offering the page and the frame then loads a site that is no longer
there. Remove the key when decommissioning, or reinstall the site.

## Keeping a cluster current

`deploy/fleet` is a second release that upgrades the site release for you, from
inside the cluster, with a ServiceAccount that covers its own namespace only. It
is optional: a cluster upgraded by hand needs nothing from it.

Put this cluster's values in a ConfigMap first. The updater always passes that
file to `helm upgrade` and never `--reuse-values`, so it must contain the values
the install set — at least `route.host` and `site.embedOrigins`:

```bash
kubectl -n configiq create configmap configiq-values \
  --from-file=values.yaml=./my-cluster-values.yaml
helm install configiq-fleet deploy/fleet -n configiq \
  --set valuesConfigMap=configiq-values \
  --set channel=release
```

Three channels decide when a cluster moves. `release` follows the newest
`vX.Y.Z` tag and ignores pre-releases; `dev` follows `main` and the `dev` images
it builds, waiting for each image's revision label to match the commit it
cloned; `manual` is suspended and runs only when a Job is created from the
CronJob, which is also how an air-gapped install applies a chart the operator
mirrored.

The updater takes a release over only when it carries `fleet.managed=true`. A
release installed by hand is left alone until you mark it:

```bash
helm upgrade configiq deploy/chart -n configiq --reuse-values \
  --set fleet.managed=true
```

A cluster that also serves the Dashboard plugin needs nothing extra: if
`configiq-plugin` exists in the namespace, the updater keeps that release
current too, and it has none to keep when it does not. The values it upgrades
with are the ones the plugin release already stores, so there is no second
ConfigMap and no marker; point `plugin.valuesConfigMap` at a ConfigMap only to
keep those values in version control.

```bash
kubectl -n configiq create configmap configiq-plugin-values \
  --from-file=values.yaml=./my-plugin-values.yaml
helm upgrade configiq-fleet deploy/fleet -n configiq --reset-then-reuse-values \
  --set plugin.valuesConfigMap=configiq-plugin-values
```

The updater can manage a plugin release that has the recipes service on: its
Role covers the objects that service adds. It does not move the service's image,
because the install names it (`recipes.image.tag` or `digest`) and the updater
keeps what the release stores. Change that value to move it, and see the
[fleet README](../deploy/fleet/README.md#the-plugin-release). Upgrade the fleet
release before you turn the service on in the plugin values: an older release's
Role cannot create the service's NetworkPolicy, and the plugin upgrade would fail
and roll back.

`release` then follows the newest `plugin-v*` tag as well as `vX.Y.Z`, and the
plugin chart must leave `registration.manage=false`: the registration ConfigMap
lives in the Dashboard's namespace, which the updater's Role does not cover, so
it refuses a chart that renders one. A new bundle is served after the Dashboard
restarts. By default the run prints the command, because that is outside its
namespace; `plugin.restartDashboard=true` lets it do the restart itself, through
one `patch` permission on the Dashboard Deployment, and `selfUpgrade.enabled=true`
lets it keep its own release current on the `release` channel.

`deploy/fleet/bootstrap.sh` sets a cluster up this way in one step — Dashboard,
registration, the updater, the site and the plugin — and can be run again to
change only what differs. See
[Bootstrapping a cluster](../deploy/fleet/README.md#bootstrapping-a-cluster).

[deploy/fleet/README.md](../deploy/fleet/README.md) lists the values, the
permissions and the air-gapped workflow. Upgrading the site chart by hand is
still supported; the updater is a convenience, not a second contract.

## Air-gapped installs

Mirror the images and pin them by digest, then point the optional features at
in-cluster services or leave them unset:

- The optional recipes service (`ghcr.io/redhat-performance/aimanifests`, installed
  by the [plugin chart](../plugin/chart/README.md#recipes)) needs only its image.
  It carries the published recipe catalog from when it was built and reads nothing
  from the network at run time. Mirror it, set `recipes.image.repository`, and name
  a tag or digest.
- `AIMANIFESTS_GATEWAY_URL` names the service that renders the artifact behind
  Download and Deploy. The release sets it to its own Service. Its image carries
  the SDK, the pinned llm-d tree, `kustomize` and the model configs it reads, all
  fetched when it was built, so it needs no egress; mirror it like the others.
  With neither the release's Service nor `site.aimanifestsUrl`, the variable is
  omitted so that `site.existingSecret` can still supply it. With no source at
  all the site offers no deployment artifact rather than asking the sizing
  service.
- `AISIMULATORS_GATEWAY_URL` is always required for sizing. The release sets it
  to its own Service; an air-gapped install that uses a shared one sets
  `site.aisimulatorsUrl`. With neither, it is left unset and sizing reports
  `AISIM_NOT_CONFIGURED` instead of reaching a public host.
- `AICOSTINGS_GATEWAY_URL` may be a mirrored service, or the release's own one.
  The pricing service and its Valkey store are CPU-only and need no public
  endpoint to start: the hardware estimates ship in the image, and the store is
  an in-memory cache. Price feeds do need egress, so an install without it sets
  `aicostings.scrapers=curated`: the service then makes no outbound request and
  serves only what ships in the image — the hardware cost seed, the curated offer
  catalogue and the bundled hosted-model price snapshot (with any model
  overrides patched onto it). It replaces the catalogue, cloud
  rates and provider offers a previous mode left in the store rather than
  serving them alongside, because it cannot refresh them. Hosted-model prices
  in that mode are the snapshot in `data/model-catalogue.yaml`, which carries the
  date its prices were taken and is reported stale after 120 days; the pricing
  page shows that date rather than implying the prices are live. `aicostings.scrapers=none` goes
  further: nothing is refreshed and the service serves whatever its store already
  holds. That is useful only when the store already has data — an external one
  named by `aicostings.valkeyUrl` or by `VALKEY_URL` in
  `aicostings.existingSecret` and filled by another deployment, or the bundled
  store of a release that ran in `all` or `curated` before. Reads do not renew
  the store's entries, so that cache empties on their TTLs: 25 hours for a model
  catalogue, seven days for cloud rates, hardware entries and offer snapshots.
  A fresh install with the bundled store renders an empty
  cache and no job in this release writes to it. An install that should
  not run pricing at all sets `aicostings.enabled=false`, which also stops
  rendering the store; point `site.costingsUrl` at a mirrored service if pricing
  lives elsewhere, or accept an unconfigured feature.
- `HF_BASE_URL` points model-config lookups at a mirror, but only an image built
  after v0.5.2 reads it; released images through v0.5.2 hardcode the public hub.
  An air-gapped install that needs a mirror, or the no-public-fallback behavior
  below, therefore uses `image.tag=dev` or its own build from the same commit
  until the next release. With an image built after v0.5.2, an unset value stays
  unavailable rather than falling back to a public host.
- The **plugin** image needs no rebuild: it reads the site from the `site.json`
  its chart mounts, so an air-gapped install mirrors the published image and sets
  `siteUrl` to this deployment's own Route (see
  [embedded deployment](embedded-deployment.md#air-gapped-installs)).

A model still has to be reachable from the cluster. Deployment artifacts read a
`pvc` source in place, so a cluster-side preflight is what proves a claim
exists.
