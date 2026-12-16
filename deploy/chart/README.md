# ConfigIQ site chart

Installs a ConfigIQ site and, unless you point it at a shared one, the
AISimulators service it sizes against. The dashboard plugin is a separate chart:
this one runs the site, and [`plugin/chart`](../../plugin/chart/README.md)
registers it inside an OpenShift AI Dashboard.

The full installation guide — routes, dashboard registration, air-gapped
images, verification and removal — is
[`docs/kubernetes-install.md`](../../docs/kubernetes-install.md). This page is
the chart reference.

## What it renders

```mermaid
flowchart LR
  user["Browser"]
  route["Route<br/>optional"]
  site["Deployment configiq-site<br/>:3000"]
  aisi["Deployment configiq-aisimulators<br/>:7860"]
  dash["Dashboard<br/>optional"]

  user --> route --> site
  site -- "AISIMULATORS_GATEWAY_URL" --> aisi
  dash -- "iframe + postMessage" --> route
  site -. "CONFIGIQ_EMBED_ORIGINS<br/>allow-list" .- dash
```

| Object | Created when | Notes |
| --- | --- | --- |
| Deployment `configiq-site` | Always | Anonymous; `automountServiceAccountToken: false`; no cluster client |
| Service `configiq-site` | Always | Port 3000, the container's own port |
| Route | `route.enabled=true` | Edge TLS by default; set `route.host` so the plugin and dashboard use the final URL |
| Deployment `configiq-aisimulators` | `aisimulators.enabled=true` | CPU only; the simulator needs no GPU |
| Service `configiq-aisimulators` | `aisimulators.enabled=true` | Port 7860; used as the site's gateway URL |

If `aisimulators.enabled=false` and `site.aisimulatorsUrl` is empty, the site
renders an explicit empty gateway value rather than a URL for a Service that
does not exist. Sizing then reports the service as unconfigured.

## Install

```bash
helm install configiq deploy/chart \
  --namespace configiq --create-namespace \
  --set route.host=configiq.apps.example.com \
  --set 'site.embedOrigins[0]=https://rh-ai.apps.example.com'
```

`image.tag` defaults to the chart's `appVersion`. That is a released, immutable
image. To track `main`, set `image.tag=dev` **and** `image.pullPolicy=Always`; to
reproduce a build exactly, set `image.digest`.

`site.embedOrigins` is the list of exact HTTPS origins allowed to frame the site
and drive deployment. Empty means standalone. Nothing is inferred from a
referrer, a query string or `window.parent`.

## Values

| Value | Default | Meaning |
| --- | --- | --- |
| `image.repository` | `ghcr.io/redhat-performance/configiq` | Site image |
| `image.tag` | `.Chart.AppVersion` | Image tag; `image.digest` wins when set |
| `image.pullPolicy` | `IfNotPresent` | Use `Always` when tracking `dev` |
| `imagePullSecrets` | `[]` | Pull secrets for private mirrors |
| `replicaCount` | `1` | The site is stateless |
| `service.port` | `3000` | Service port; the container always listens on 3000 |
| `site.aisimulatorsUrl` | empty | Shared AISimulators instead of the release's Service |
| `site.embedOrigins` | `[]` | Dashboard origins allowed to embed and deploy |
| `site.costingsUrl` | empty | `AICOSTINGS_GATEWAY_URL`; unset reports pricing unavailable |
| `site.hfBaseUrl` | empty | `HF_BASE_URL`; only images built after v0.5.2 read it |
| `site.existingSecret` | empty | Secret keys imported as environment variables |
| `site.extraEnv` | `[]` | Additional `{name, value}` entries |
| `aisimulators.enabled` | `true` | Render the sizing workload |
| `aisimulators.image.*` | `ghcr.io/redhat-performance/aisimulators` | Sizing image, tag and digest |
| `aisimulators.service.port` | `7860` | Sizing Service port |
| `aisimulators.resources` | limits `8Gi` memory, `512Mi` request | A Pareto sweep needs the headroom; at `2Gi` it answers with no evaluated candidates |
| `resources` | see `values.yaml` | Site container resources |
| `route.enabled` | `true` | Render the OpenShift Route |
| `route.host` | router-assigned | Set this to the name users will visit |
| `route.tls` | edge + redirect | Router TLS settings |
| `route.timeout` | `120s` | `haproxy.router.openshift.io/timeout`; only rendered when this chart creates the Route |
| `nodeSelector`, `tolerations`, `affinity`, `podAnnotations`, `podLabels`, `podSecurityContext` | empty / see `values.yaml` | Pass-through scheduling and pod settings |

## Probes and names

- Both site probes allow 10 seconds, because `/api/health` budgets five seconds
  for AISimulators before it answers. A one-second default would evict a healthy
  site whenever the sizing service stalled.
- The sizing probes read `/systems`.
- The sizing workload is limited to 8Gi of memory because an AISim sweep starts
  simulator workers only while its host-memory budget lasts, and that budget
  follows the container limit. At 2Gi such a sweep still returns 200 but
  evaluates nothing, so every candidate comes back resource-limited and the
  chart looks like it works.
- The Route carries a 120-second response timeout so the site's own 90-second
  AISimulators budget expires first. Without it the router's 30-second default
  answers a slow Pareto sweep with an empty 504, and the page can only report
  that a proxy gave up.
- Generated names reserve their suffixes before truncating to 63 characters, so
  a long release name cannot make the site and sizing Service names collide.

## Upgrade and remove

`helm upgrade` replaces the site and sizing pods when it changes the pod
template. The Route host and any dashboard entry are unchanged.

```bash
helm upgrade configiq deploy/chart -n configiq --reuse-values
```

`--reuse-values` carries the previous release's values forward and does not pick
up new chart defaults. A release installed before `route.timeout` or the sizing
memory default existed keeps no Route timeout and the old limit, so pass both:

```bash
helm upgrade configiq deploy/chart -n configiq --reuse-values \
  --set route.timeout=120s \
  --set aisimulators.resources.limits.memory=8Gi
```

Both `--set` flags replace what the release already holds. If you raised either
value deliberately — an annotation in `route.annotations`, or a limit sized for
concurrent sweeps or a bigger model — pass your own value on the upgrade, or
leave it out of the command so `--reuse-values` keeps it.

A moving tag does not change the template, so an upgrade that keeps
`image.tag=dev` leaves the running pods on the image they already pulled. Roll
them after the tag moves:

```bash
kubectl -n configiq rollout restart deploy/configiq-site
```

Removing this release deletes the site, its Service and Route, and the sizing
workload. It does **not** remove the plugin release, its Service, or its entry in
`community-plugins-config`; the dashboard then offers a page whose site is gone.
Remove the ConfigMap key when decommissioning.

## Checks

```bash
helm lint deploy/chart
helm template configiq deploy/chart --namespace configiq
node scripts/check-site-chart.mjs
```

CI runs the rendered-chart check. It asserts the default images, the
suffix-preserving names at 63 characters, the probe timeouts, the gateway
environment precedence including the unset case, and the warning shown when
`site.hfBaseUrl` is set on an image that does not read it.
