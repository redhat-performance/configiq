# Community plugin

ConfigIQ runs in two shapes from one codebase:

- **Standalone.** The Next.js site at its own URL. It is anonymous, sizes
  models, and offers a downloadable deployment bundle whenever the deployment
  has a service that renders one.
- **Embedded.** The same site inside an OpenShift AI dashboard's community
  plugin page. The dashboard owns the navigation and, after a pinned handshake,
  ConfigIQ creates the serving resource through the dashboard's Kubernetes
  proxy as the signed-in user.

The site stays the same in both shapes: embedding is runtime configuration and a
browser handshake, not a different build, a hostname check or a query parameter.

This page is the map. Each audience has a closer guide:

| If you want to… | Read |
| --- | --- |
| Understand the browser contract (origins, messages, gates) | [Embedded deployment](embedded-deployment.md) |
| Work on the bundle, tools or adapter | [plugin/README.md](../plugin/README.md) |
| Install or upgrade the plugin workload | [plugin/chart/README.md](../plugin/chart/README.md) |
| Install the site and its AISimulators service | [Installing ConfigIQ on Kubernetes](kubernetes-install.md) |
| Check what the cluster needs before a deployment will succeed | [Kubernetes prerequisites](kubernetes-prerequisites.md) |
| Prove the seam in a real browser | [e2e/embedded/README.md](../e2e/embedded/README.md) |
| See what is planned, how it is qualified and what is still open | [Roadmap](community-plugin/README.md) |

## How it fits together

```mermaid
flowchart LR
  subgraph browser["Browser"]
    console["Dashboard console<br/>React router"]
    frame["ConfigIQ iframe"]
  end

  subgraph dashns["Dashboard namespace"]
    dash["rhods-dashboard"]
    cm["community-plugins-config"]
  end

  subgraph relns["ConfigIQ release namespace"]
    plugin["configiq-plugin<br/>static bundle :8080"]
    rec["configiq-recipes<br/>aimanifests :8080<br/>optional, cluster-local"]
    site["configiq-site<br/>Next.js :3000"]
    aisi["configiq-aisimulators<br/>:7860"]
    aic["configiq-aicostings<br/>:8080"]
    vk["configiq-valkey<br/>:6379"]
  end

  k8s["Kubernetes API"]

  console --> dash
  cm -. "registration entry" .-> dash
  dash -- "/_mf/configiq" --> plugin
  dash -. "service proxy<br/>signed-in user" .-> rec
  console -- "renders" --> frame
  frame -- "HTTPS Route" --> site
  site -- "same-origin /api/*" --> aisi
  site -- "same-origin /api/costings/*" --> aic
  aic -- "VALKEY_URL" --> vk
  frame -. "postMessage<br/>capabilities, navigation, deploy" .-> console
  console -- "/api/k8s<br/>signed-in user" --> k8s
```

Three boundaries matter:

1. **The plugin holds no authority.** It is a static nginx container with no
   token, no service account and no cluster client. It tells the dashboard what
   it may do; the dashboard performs every operation with the current user's
   credentials.
2. **The site holds no cluster credentials.** The framed page holds no token
   either. A deployment is a reviewed message, not a manifest assembled in the
   browser.
3. **The protocol is shared, the code is not.** Both sides import
   `shared/embed-protocol/`; shipped site code never imports `plugin/`, and the
   plugin imports only `shared/` from the site repository. (The site's embed
   tests import the plugin adapter on purpose, to prove the seam without a
   dashboard.) That is why the channel lives outside both.

The optional **recipes service** is a second, read-only workload that the plugin
chart can install beside the bundle. It matches published deployment recipes to
the hardware an operator approved and returns a manifest to review; it creates
nothing and holds no write access. It is reached only through the dashboard's
service proxy, as the signed-in user, never through the site's anonymous Route,
and a NetworkPolicy limits who can call it. The plugin itself stays a tokenless
static bundle. See [the service](../services/aimanifests/README.md) and
[the chart](../plugin/chart/README.md#recipes); the site experience and the
plugin relay that connect them are separate changes, tracked in the
[roadmap](community-plugin/README.md).

## What the dashboard adds

| Capability | Standalone | Embedded | Where it is decided |
| --- | --- | --- | --- |
| Console navigation | The site's own masthead and sidebar | Twelve entries under **Community plugins → ConfigIQ**; the console supplies title and routes | `plugin/src/tools.ts`, `plugin/extensions.ts` |
| Page chrome | Full site chrome | Hidden before first paint; restored if the console offers no entries | `components/embed/FramedNavigation.tsx`, root layout |
| Deployment | A **Download** of the rendered bundle when the deployment can render one | A **Deploy** control that reviews and creates the serving resource | `app/recommend/Sizing.tsx`, `components/deploy/` |
| Download instead of create | The bundle itself | **Download files** inside the review dialog | `components/deploy/ClusterDeployButton.tsx` |
| Cross-tool links | Normal site navigation | A link the console has an entry for moves the console; everything else stays in the frame | `plugin/src/adapter.ts`, `lib/embed/framed.ts` |
| Starting values | Site defaults | `embeddedDefaults` in `public/config.json`, until the reader saves a preference | `contexts/SettingsContext.tsx` |
| Theme | Site masthead toggle, stored per browser | The site's stored or OS scheme; the dashboard supplies the surrounding chrome | `lib/theme/`, [theme decision](decisions/2026-12-16-light-dark-theme.md) |

The deploy gate is one value in the page: `canDeploy || capabilities.deploy.available`.
`canDeploy` is true only after a validated capability reply. Whether the
deployment can render a download therefore does not disable a framed deployment, and a plain
iframe with no handshake gets no cluster control at all — not a disabled
placeholder.

## The trust boundary

```mermaid
sequenceDiagram
  autonumber
  participant D as "Dashboard (parent)"
  participant A as "Adapter (plugin)"
  participant S as "ConfigIQ site (iframe)"
  participant K as Kubernetes API

  S->>D: capabilities:request (request ID)
  D->>A: resolve capabilities
  A->>K: discovery, project list, access reviews
  K-->>A: what this user may do
  A-->>D: { deploy: boolean }
  D-->>S: capabilities:response
  D-->>S: navigation:offer (console paths)
  Note over D,S: every message checks origin, window and schema,<br/>and a response must also match its request ID. The first<br/>valid capability reply pins the origin.
  S->>D: navigate:request(path)
  D->>D: move the console route
  S->>D: deployment:review or deployment:submit
  D->>K: /api/k8s as the signed-in user
  K-->>D: manifest or receipt
  D-->>S: deployment:response
```

- The allow-list is `CONFIGIQ_EMBED_ORIGINS`, served by `/api/integration`.
  Empty or unset means standalone. Entries are exact HTTPS origins; a malformed
  entry is a configuration error, not something normalised away.
- The site asks every listed origin, but the browser delivers a reply only from
  the window that actually framed it. That reply pins the origin for the life of
  the page; a second listed dashboard cannot take it over.
- Capabilities refresh every 15 seconds and time out after 5. A missing or late
  answer removes the deployment controls.
- Review posts the object the service rendered with
  `dryRun=All&fieldValidation=Strict`, returns a five-minute single-use review
  ID, and creation posts that exact object. Nothing is patched or retried, and
  status rejects a resource with a different UID.
- No message, ConfigMap entry or image carries a token, kubeconfig or service
  account.

## Repository map

| Path | Runs where | Responsibility |
| --- | --- | --- |
| `plugin/src/tools.ts` | Dashboard | One row per console entry: label and site path |
| `plugin/extensions.ts` | Dashboard | Derives the section, one navigation entry and one route per tool |
| `plugin/ConfigIQPage.tsx` | Dashboard | The frame and the adapter mount |
| `plugin/src/adapter.ts` | Dashboard | Parent side of the channel: probe, pin, reply, operations, navigation |
| `plugin/src/operations.ts` | Dashboard | `/api/k8s` discovery, projects, access reviews, review, create, status |
| `plugin/chart/` | Cluster | Plugin bundle workload and optional ConfigMap registration |
| `shared/embed-protocol/` | Both | Channel name, schemas, origin rule, embed configuration |
| `lib/embed/` | Site, browser | Configuration reader, capability bridge, framing helpers |
| `components/embed/` | Site, browser | Chrome hiding and restoration, navigation handset |
| `components/deploy/` | Site, browser | The review dialog and the standalone artifact button |
| `deploy/chart/` | Cluster | The site, its Service and Route, and the AISimulators service |
| `services/aimanifests/` | Cluster | Optional read-only recipe matching and manifest review, installed by the plugin chart |

```mermaid
flowchart LR
  shared["shared/embed-protocol"]
  site["Site: app/, components/, lib/embed"]
  plugin["Plugin: plugin/, plugin/src"]
  site --> shared
  plugin --> shared
  site -. "no imports either way<br/>(shipped code)" .- plugin
```

## Install path

The site and the plugin are separate releases on purpose: a dashboard can embed
a site it does not run, and a site can run standalone with no dashboard.

1. Install the site and, unless you point at a shared one, its AISimulators
   service. See [Installing ConfigIQ on Kubernetes](kubernetes-install.md).
2. Add the dashboard's origin to `site.embedOrigins` (`CONFIGIQ_EMBED_ORIGINS`).
   Without it the page sizes normally and offers no deployment control.
3. Install the plugin chart with `siteUrl` set to this site's exact HTTPS
   origin. One image serves every deployment, so nothing about the tag selects
   which site the page frames.
4. Register the remote in `community-plugins-config`, either with the chart's
   `registration.manage=true` or by applying the entry yourself
   (`registration.manage=false`). The entry names the plugin Service, namespace
   and port. A dashboard that generates its federation configuration samples
   this ConfigMap and writes `federation-config`: accepted entries land in
   `community-federation-config.json`, and the combined configuration the
   Dashboard runs is `module-federation-config.json`. Edit the source, not the
   generated copy.
5. Allow the dashboard to reach the plugin on TCP 8080, and roll the dashboard
   after changing the ConfigMap or the image. It samples both at start-up rather
   than watching them.

A cluster that runs the `deploy/fleet` updater keeps this release current
without a second step: on the `release` channel it moves the plugin when a
new `plugin-v*` tag appears, using the values the release stores — unless
`plugin.valuesConfigMap` names a ConfigMap to read instead. When it reads the
release it drops a stored `image.tag`, `image.digest` and `image.pullPolicy`
first, because those pin the image the upgrade exists to move; put an image
that must survive in the ConfigMap. Leave
`registration.manage=false` for an updater-managed release: the updater then
never writes the registration entry, and its `configiq` key stays yours to
maintain. See
[Keeping a cluster current](kubernetes-install.md#keeping-a-cluster-current).

The plugin chart's [README](../plugin/chart/README.md) covers ownership,
co-tenancy and uninstall. The install guide covers routes, air-gapped images and
verification.

## Develop and test

```bash
npm ci --prefix plugin
npm run dev                     # standalone site at http://localhost:3000
npm run test:e2e:embedded       # the real seam: two origins and a browser
```

The bundle names no site: it reads `site.json` beside itself at run time, so a
local webpack build needs no URL. The e2e harness bundles the adapter itself and
serves both sides over TLS.

The bundle needs Node 24, `plugin/` and `shared/embed-protocol/`; it does not
build the site. For the full tool list, adapter details and image tags, see
[plugin/README.md](../plugin/README.md). For a read-only run against a real API
server, see [e2e/embedded/README.md](../e2e/embedded/README.md).

The unit suites cover each side separately. `e2e/embedded/` is the only test
that covers the seam: two real origins, the real adapter and operations module,
the pinned handshake, the review dialog and a cross-tool link moving the console.

## Release versions

Two versions move independently:

- **Chart version** (`plugin/chart/Chart.yaml` `version`) is the release tag:
  `plugin-v0.1.4` publishes chart `0.1.4`.
- **Bundle version** (`plugin/package.json` and the chart's `appVersion`) is the
  image tag the chart selects when `image.tag` is empty.

They are separate sequences and need not match. Before a tag publishes, the
workflow checks two pairs: the tag equals the chart version, and `appVersion`
equals `plugin/package.json`. It then publishes the image under the bundle
version and the chart under its own. See
[plugin/README.md](../plugin/README.md#versions-and-release) and
[RELEASE_PROCESS.md](RELEASE_PROCESS.md).

The image is not tied to a site: the chart mounts `siteUrl` as a `site.json`
beside the bundle, so a release image serves the public site, a lab and an
air-gapped install alike.

## Troubleshooting

| Symptom | Likely cause | Check |
| --- | --- | --- |
| The page is a blank frame | Dashboard cannot reach the plugin Service, or the ConfigMap names the wrong Service or namespace | Compare the ConfigMap entry with `kubectl -n <ns> get svc`; allow TCP 8080 from the dashboard |
| A new plugin image is not served | The dashboard proxies and caches `/_mf/<remote>` and samples the ConfigMap at start-up | `kubectl -n redhat-ods-applications rollout restart deploy/rhods-dashboard` |
| The page sizes but shows no Deploy | The site does not list the dashboard origin, or the capability probe failed | `curl /api/integration`; compare with the browser's exact origin; check the user can list projects and create the target |
| Deploy is offered but every project is missing | The signed-in user has no create permission in any project | Repeat the access review as that user; the plugin never widens permissions |
| A cross-tool link keeps the frame | The console has no entry for that path, or the bundle and site versions disagree about the offered paths | Check `plugin/src/tools.ts`; expected for documentation subpages, anchors and links with a query |
| The Pareto chart reports that a proxy timed out | The Route or ingress answered 504 before the site's own AISimulators timeout expired | On a Route, raise `route.timeout`; with your own ingress (`route.enabled=false`), raise that controller's response timeout instead. Either must exceed `AISIMULATORS_TIMEOUT_SECONDS`; the site answers JSON, so an empty 504 came from the network path |
| Every AISim Pareto candidate is resource-limited | The sweep admitted no simulator worker: the sizing service's host-memory budget is spent, or a slow host exhausted the per-wave budget | Raise `aisimulators.resources.limits.memory`; on a slow host raise `PARETO_CANDIDATE_TIMEOUT_S` or `PARETO_MAX_TRIALS` in the sizing Deployment's environment. BLIS reports `timed_out` per candidate instead |
| The building dialog refuses the target | The deployment service cannot render that layout, or no target is available | Read the refusal; the browser never substitutes a target or fabricates limits |
| A created resource is not Ready | Cluster prerequisites, scheduling or image pull | Check the resource conditions; see [Kubernetes prerequisites](kubernetes-prerequisites.md) |

The ConfigMap entry is the whole registration — there is no plugin manifest. A
key is the Module Federation remote name (`configiq`) and its value names the
remote entry and Service. An entry left behind after uninstall points at a
Service that no longer exists, so remove it when decommissioning.
