# ConfigIQ site chart

Installs a ConfigIQ site and, unless you point them at shared ones, the
AISimulators service it sizes against and the pricing service it costs against,
with the Valkey store behind it. The dashboard plugin is a separate chart: this
one runs the site, and [`plugin/chart`](../../plugin/chart/README.md) registers
it inside an OpenShift AI Dashboard.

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
  aim["Deployment configiq-aimanifests<br/>:8080"]
  aic["Deployment configiq-aicostings<br/>:8080"]
  vk["Deployment configiq-valkey<br/>:6379"]
  dash["Dashboard<br/>optional"]

  user --> route --> site
  site -- "AISIMULATORS_GATEWAY_URL" --> aisi
  site -- "AIMANIFESTS_GATEWAY_URL" --> aim
  site -- "AICOSTINGS_GATEWAY_URL" --> aic
  aic -- "VALKEY_URL" --> vk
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
| Deployment `configiq-aimanifests` | `aimanifests.enabled=true` | Renders the deployment artifact behind Download and Deploy, and serves the published recipe catalog behind the Recipes page, which needs no cluster. CPU only, read-only root filesystem, no token and no RBAC |
| Service `configiq-aimanifests` | `aimanifests.enabled=true` | Port 8080; used as the site's `AIMANIFESTS_GATEWAY_URL` |
| Deployment `configiq-aicostings` | `aicostings.enabled=true` | CPU only; what it collects on a schedule follows `aicostings.scrapers` |
| Service `configiq-aicostings` | `aicostings.enabled=true` | Port 8080; used as the site's pricing URL |
| Deployment `configiq-valkey` | `valkey.enabled=true`, `aicostings.enabled=true` and no `aicostings.valkeyUrl` | In-memory cache, no volume; refilled from providers (`all`) or the image (`curated`) after a restart, and empty in `none` |
| Service `configiq-valkey` | `valkey.enabled=true`, `aicostings.enabled=true` and no `aicostings.valkeyUrl` | Port 6379, ClusterIP only; the store behind aicostings |

If `aisimulators.enabled=false` and `site.aisimulatorsUrl` is empty, the site
renders an explicit empty gateway value rather than a URL for a Service that
does not exist. Sizing then reports the service as unconfigured. Pricing follows
the same rule with one difference: `aicostings.enabled=false` with no
`site.costingsUrl` omits the variable instead, so `site.existingSecret` can
still supply `AICOSTINGS_GATEWAY_URL`; with neither, pricing reports itself
unconfigured. The deployment service follows the pricing rule: `aimanifests.enabled=false`
with no `site.aimanifestsUrl` omits `AIMANIFESTS_GATEWAY_URL`, so `site.existingSecret`
can still supply it; with no source at all the site offers no deployment artifact. It
never asks the sizing service instead.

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
| `site.costingsUrl` | the release's own Service | Shared pricing service instead of the release's; unset with `aicostings.enabled=false` reports pricing unavailable |
| `site.hfBaseUrl` | empty | `HF_BASE_URL`; only images built after v0.5.2 read it |
| `site.existingSecret` | empty | Secret keys imported as environment variables; it may carry `AICOSTINGS_GATEWAY_URL` while `aicostings.enabled=false` |
| `site.extraEnv` | `[]` | Additional `{name, value}` entries |
| `site.aimanifestsUrl` | the release's own Service | Shared deployment service instead of the release's; unset with `aimanifests.enabled=false` the variable is omitted, so `site.existingSecret` may supply it, and without that the site offers no deployment artifact |
| `aisimulators.enabled` | `true` | Render the sizing workload |
| `aisimulators.image.*` | `ghcr.io/redhat-performance/aisimulators` | Sizing image, tag and digest |
| `aisimulators.service.port` | `7860` | Sizing Service port |
| `aisimulators.resources` | limits `8Gi` memory, `512Mi` request | A Pareto sweep needs the headroom; at `2Gi` it answers with no evaluated candidates |
| `aimanifests.enabled` | `true` | Render the deployment-artifact workload |
| `aimanifests.image.*` | `ghcr.io/redhat-performance/aimanifests` | Deployment-artifact image, tag and digest |
| `aimanifests.service.port` | `8080` | Deployment-artifact Service port |
| `aimanifests.resources` | request `128Mi`, limit `512Mi` memory | Idle about 90 MiB; rendering every target peaked at 124 MiB |
| `aicostings.enabled` | `true` | Render the pricing workload and, by default, its store |
| `aicostings.image.*` | `ghcr.io/redhat-performance/aicostings` | Pricing image, tag and digest |
| `aicostings.service.port` | `8080` | Pricing Service port |
| `aicostings.valkeyUrl` | empty | External Valkey instead of the release's Service; setting it renders no bundled store |
| `aicostings.scrapers` | `all` | `all` scrapes the public feeds; `curated` makes no outbound request, serves only what ships in the image and replaces a previous mode's catalogue; `none` refreshes nothing and serves the store as it stands, so the store must already hold data — an external one another deployment fills, or a bundled one an earlier `all`/`curated` release filled. A fresh bundled store is empty and nothing here writes to it. Model catalogues expire 25 hours after their last write, and cloud rates, hardware entries and offer snapshots after seven days (the curated offer catalogue after 30); reads do not renew them |
| `aicostings.existingSecret` | empty | Secret keys imported as environment variables (provider API keys). With `valkey.enabled=false` and no `valkeyUrl` it must carry `VALKEY_URL`, which is referenced by key |
| `aicostings.extraEnv` | `[]` | Additional `{name, value}` entries |
| `aicostings.resources` | limits `512Mi` memory | Collector plus FastAPI process |
| `valkey.enabled` | `true` | Render the cache; moves with `aicostings.enabled` and is skipped when `aicostings.valkeyUrl` is set |
| `valkey.image.*` | `registry.redhat.io/rhel9/valkey-8:8` | Store image, tag and digest |
| `valkey.service.port` | `6379` | Store Service port |
| `valkey.maxmemory` | `128mb` | The store's own ceiling; keep it below `valkey.resources.limits.memory` |
| `valkey.maxmemoryPolicy` | `volatile-lru` | Evicts expiring cache entries instead of OOM-killing the pod |
| `valkey.resources` | limits `256Mi` memory | Deliberately small: it holds price snapshots, not data of record |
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
- The pricing probes read `/health`, which reads the store. That is the
  readiness this workload needs: a replica that cannot read prices has nothing
  to serve.
- The store is a cache, not a system of record. It has no volume, no
  authentication and no persistence; a restart re-scrapes prices, and the
  bundled hardware estimates load from the image.
- `aicostings` scrapes public provider catalogues on a schedule. It does not
  fall back to a public host for anything else, and an install without egress
  reports the scraped sources as stale in its own `/health` while continuing to
  serve the estimates it ships with.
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

`helm upgrade` replaces the site and workload pods when it changes the pod
template. The Route host and any dashboard entry are unchanged.

```bash
helm upgrade configiq deploy/chart -n configiq --reset-then-reuse-values
```

`--reset-then-reuse-values` (Helm 3.14 or later) keeps this release's own values
and merges them over the chart's defaults, so an upgrade gains new defaults and
new workloads without dropping anything the release set. `--reuse-values` alone
is refused: it discards the chart's defaults, which last worked while every
value the templates read was already in the release. A release installed before
`route.timeout` or the pricing values existed is the case that fails first.

An install that must not run the pricing service — air-gapped without a mirror,
or pricing served elsewhere — disables it explicitly:

```bash
helm upgrade configiq deploy/chart -n configiq --reset-then-reuse-values \
  --set aicostings.enabled=false
```

A moving tag does not change the template, so an upgrade that keeps
`image.tag=dev` leaves the running pods on the image they already pulled. Roll
them after the tag moves:

```bash
kubectl -n configiq rollout restart deploy/configiq-site
```

Removing this release deletes the site, its Service and Route, the sizing
workload and, when they were rendered, the pricing workload and its store. It
does **not** remove the plugin release, its Service, or its entry in
`community-plugins-config`; the dashboard then offers a page whose site is gone.
Remove the ConfigMap key when decommissioning.

## Checks

```bash
helm lint deploy/chart
helm template configiq deploy/chart --namespace configiq
node scripts/check-site-chart.mjs
```

CI runs the rendered-chart check. It asserts the default images, the
suffix-preserving names at 63 characters, the probe timeouts, both gateway
environment precedence chains including the unset case, the store URL and its
refusal when aicostings is enabled with neither a rendered store nor an external
one, and the warning shown when `site.hfBaseUrl` is set on an image that does
not read it.
