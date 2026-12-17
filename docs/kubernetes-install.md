# Installing ConfigIQ on Kubernetes

`deploy/chart` installs the ConfigIQ site and the AISimulators service it sizes
against. The [plugin chart](../plugin/chart/README.md) is separate: this chart
runs the site, and that one registers the site inside an OpenShift AI Dashboard.

```mermaid
flowchart LR
  user["Browser"]
  route["Route configiq"]
  site["configiq-site<br/>:3000"]
  aisi["configiq-aisimulators<br/>:7860"]
  dash["Dashboard<br/>optional"]

  user --> route --> site
  site -- "AISIMULATORS_GATEWAY_URL" --> aisi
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
| `aisimulators.resources` | limits `8Gi` memory, `512Mi` request | A Pareto sweep needs the headroom; at `2Gi` it answers with no evaluated candidates. |
| `site.embedOrigins` | `[]` | Exact Dashboard origins. Empty means standalone. |
| `site.costingsUrl` | unset | `AICOSTINGS_GATEWAY_URL`. Unset reports the feature unavailable. |
| `site.hfBaseUrl` | unset | `HF_BASE_URL`, for model-config lookups through a mirror. Only an image built after v0.5.2 reads it; see [air-gapped installs](#air-gapped-installs). |
| `site.existingSecret` | unset | Import a Secret's keys as environment variables (for example `INFERENCEX_HF_TOKEN`). |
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
  --version 0.1.5 --namespace configiq \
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

The full install order — site, registration, dashboard rollout — and the failure
modes are in [community plugin](community-plugin.md). What the cluster needs
before a deployment from the page can become Ready is in
[Kubernetes prerequisites](kubernetes-prerequisites.md).

## Upgrades and removal

`helm upgrade` replaces the site and sizing pods; the Route host and the
Dashboard entry are unchanged. An upgrade with `--reuse-values` keeps the old
release's values, so pass `--set route.timeout=120s` and
`--set aisimulators.resources.limits.memory=8Gi` there if the release was
installed before those values existed. Both flags overwrite what the release
holds, so keep your own value if you raised either deliberately. Removing the
release deletes the site and the sizing service. The plugin release is
separate: its Service and its `configiq` key in `community-plugins-config` stay,
so the Dashboard keeps offering the page and the frame then loads a site that is
no longer there. Remove the key when decommissioning, or reinstall the site.

## Air-gapped installs

Mirror both images and pin them by digest, then point the optional features at
in-cluster services or leave them unset:

- `AISIMULATORS_GATEWAY_URL` is always required for sizing. The release sets it
  to its own Service; an air-gapped install that uses a shared one sets
  `site.aisimulatorsUrl`. With neither, it is left unset and sizing reports
  `AISIM_NOT_CONFIGURED` instead of reaching a public host.
- `AICOSTINGS_GATEWAY_URL` may be a mirrored service or unset, and unset is
  reported as unavailable.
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
