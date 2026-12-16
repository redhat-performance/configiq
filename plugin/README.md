# ConfigIQ plugin

The ConfigIQ plugin is a Module Federation remote named `configiq`. A dashboard
that composes community remotes mounts it as a page area; each tool is its own
console entry and route, and the page frames the ConfigIQ site at that tool's
path. When the site says this dashboard may deploy, the page also attaches the
parent side of the embed channel.

It is a static bundle. It holds no token, mounts no service account and reaches
no cluster API. The operations it performs run in the dashboard origin through
the dashboard's own `/api/k8s` proxy, under the signed-in user's credentials.

## How it fits

```mermaid
flowchart LR
  subgraph browser["Browser"]
    console["Dashboard console"]
    frame["ConfigIQ iframe"]
  end
  cm["community-plugins-config"]
  plugin["Plugin bundle<br/>remoteEntry.js + chunks<br/>:8080"]
  site["ConfigIQ site<br/>:3000"]

  cm -. "registration" .-> console
  console -- "/_mf/configiq" --> plugin
  console -- "renders" --> frame
  frame -- "HTTPS Route" --> site
  frame -. "capabilities, navigation, deploy" .-> console
```

The console loads the bundle, then renders one route per entry from
`src/tools.ts`. The page itself is only the frame; the console supplies the
title, the navigation and the Kubernetes proxy.

| Surface | What this plugin adds |
| --- | --- |
| Navigation | A **Community plugins → ConfigIQ** section with one entry per tool |
| Frames | Each route frames the site at that tool's path, with no second header or menu |
| Links | A cross-tool link moves the console; a documentation subpage stays in the frame |
| Chrome | The site hides its own masthead and sidebar before the first paint, and restores them if the console offers no entries |
| Deploy | A **Deploy** control after a pinned capability reply: review, dry run, create, status |
| Download | **Download files** inside the same dialog for a reader who will apply the bundle themselves |

The full map — site, plugin, charts, protocol and troubleshooting — is
[`docs/community-plugin.md`](../docs/community-plugin.md).

## Layout

| Path | Contents |
| --- | --- |
| `src/tools.ts` | The tool list: one label and site path per console entry |
| `extensions.ts` | Registers the app area, the nested `Community plugins → ConfigIQ` section, one entry per tool and its route |
| `ConfigIQPage.tsx` | Frames the site at the mounted entry's path and mounts the adapter |
| `src/adapter.ts` | Parent side of the channel: probe, pin, capability reply, operation dispatch, navigation |
| `src/operations.ts` | `/api/k8s` calls: discovery, projects, access reviews, review dry run, create, status |
| `webpack.config.js` | Remote name, exposed module, site URL (`CONFIGIQ_URL`), dependency resolution |
| `tsconfig.json` | The compiler options `ts-loader` uses; the bundle builds from this directory alone |
| `Containerfile` | nginx image serving `remoteEntry.js` and its chunks |
| `chart/` | Helm chart that deploys the bundle and registers it (see `chart/README.md`) |

`src/` imports `shared/embed-protocol/` — the schemas and origin rule the site
validates with — and nothing else from the repository. The site imports nothing
from here. That one-way boundary is why the protocol lives outside both.

The frame fills the console's page area (`height: 100%`) rather than estimating
the chrome height, so no strip of the console surface shows below it. The framed
site paints itself with the console's own PatternFly surfaces; see
[`docs/DESIGN_SYSTEM.md`](../docs/DESIGN_SYSTEM.md#themes).

## Navigation

The console's navigation is the only tool navigation. `src/tools.ts` holds one
row per page; `extensions.ts` derives a section child and a route from each
row, so a link, its route and the path the site may request cannot drift apart.
The section nests under `Community plugins`, so *ConfigIQ* expands in place
rather than adding a second top-level group.

The plugin draws no header and no menu of its own: the console supplies the
title and the navigation, and the page is the frame. A framed site hides its own
masthead and sidebar before the first paint, and gets them back when the console
offers no entries: a console that lists none keeps the site's own navigation,
because framing alone must not take away the only way to reach another tool.
Both are presentation only — deployment controls still require the handshake.

When the site links to a path the console has an entry for, it asks the console
to navigate instead of moving the frame: the console offers those paths in a
`navigation:offer` message after the capability reply, the site posts
`navigate:request` with one of them, and the adapter validates its own frame,
the pinned origin and the offered path before moving the console route. Anything
else — a documentation subpage, an anchor, a link with a query — stays inside
the frame. See
[`docs/decisions/2026-12-15-plugin-native-navigation.md`](../docs/decisions/2026-12-15-plugin-native-navigation.md).

## Build

From the repository root, with Node 24 and the root dependencies installed:

```bash
npm ci --prefix plugin
CONFIGIQ_URL=https://configiq.apps.example.com npm run build --prefix plugin
```

`CONFIGIQ_URL` is compiled into the bundle, so one build serves exactly one
ConfigIQ deployment. The output is a static `dist/`.

The published images follow that rule:

| Tag | Frames | Published by |
| --- | --- | --- |
| `:dev` | `https://configiq.dev`, or the `CONFIGIQ_URL_DEV` repository variable | every push to `main` that touches the plugin |
| `:<bundle version>` | `https://configiq.io`, or the `CONFIGIQ_URL` repository variable | a `plugin-v*` tag |
| `:sha-<12 commit chars>-u<8 hex of the URL's SHA-256>` | whatever the build was given | every run |

A release frames the public site; a build from `main` frames the dev site, whose
APIs it is written against. That matters for what a build can do: the deployment
controls appear only where the framed site already serves them, so the dev image
is the one to test against a site whose deployment carries a change before it is
released publicly. Select the image with `image.tag=dev` (see
[`chart/README.md`](chart/README.md)).

A one-off build for one site uses `workflow_dispatch` with `site_url` (and
optionally `promote_tag`). It does not move `dev`, because a build for someone
else's site is not the dev site.

The candidate tag fingerprints the URL rather than spelling it out —
`sha-<12 commit characters>-u<first 8 hex characters of the URL's SHA-256>` —
because the baked site is part of what the image is: one commit can be built for
the dev site, the public site and someone's deployment, and those are three
different bundles. Builds that share a URL share a tag, and rebuilding that
bundle is idempotent.

## Local development

```bash
npm run dev        # standalone site at http://localhost:3000
npm run test:e2e:embedded   # the real seam, two origins, no image build
```

To build a bundle for a real deployment, name that deployment's exact HTTPS
origin — the build refuses anything else, because the origin is compiled in:

```bash
CONFIGIQ_URL=https://configiq.apps.example.com npm run build --prefix plugin
```

`npm run dev` is enough to work on the site alone. The e2e harness is the
practical way to exercise the bundle without a real dashboard: it bundles the
adapter with esbuild, stands up a parent origin, serves the site on a second
origin and runs the real adapter and operations module, so it needs no
`CONFIGIQ_URL` and no local TLS setup. See
[`e2e/embedded/README.md`](../e2e/embedded/README.md).

The release workflow builds the image and runs
`plugin/scripts/smoke-image.sh <image>` before promoting it. The script starts
the image under the chart's default memory limit and checks that `remoteEntry.js`
is served with a bounded nginx process count, so a bundle that would be killed
in a cluster fails in CI instead.

## Install

The chart is the supported entry point; it deploys the bundle and registers it
in the dashboard's plugin ConfigMap:

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.1.4 --namespace configiq --create-namespace \
  --take-ownership   # the Dashboard install created the shared ConfigMap first
```

The ConfigIQ deployment must then list the dashboard's origin in
`CONFIGIQ_EMBED_ORIGINS`, otherwise the page sizes normally but offers no
deployment controls. Registration, co-tenancy and uninstall behaviour are
documented in [`chart/README.md`](chart/README.md).

The site must also be installed, and the cluster must allow the dashboard to
reach this Service on TCP 8080; the site install and the dashboard-side
requirements are in [`docs/kubernetes-install.md`](../docs/kubernetes-install.md)
and [`docs/kubernetes-prerequisites.md`](../docs/kubernetes-prerequisites.md).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Blank frame | The dashboard can reach `http://configiq-plugin.<namespace>:8080/remoteEntry.js`; the ConfigMap names the same Service and namespace |
| New image not served | Roll `deploy/rhods-dashboard`; it samples the ConfigMap and proxies `/_mf/configiq` at start-up |
| No Deploy control | `/api/integration` on the site lists the dashboard's exact origin; the user can list projects and create the target |
| A project is missing from the dialog | That user has no `create` and `get` access review for the target resource in it |
| A cross-tool link stays in the frame | The console has no entry for that path, or the bundle predates the site's path |
| `Review deployment` refuses the target | The target advertises that it cannot render this layout, or no target is available; the refusal says which |

## Versions and release

Three files state a version and the release workflow checks they agree:

| File | Field | Now |
| --- | --- | --- |
| `plugin/package.json` | `version` | 0.2.4 |
| `chart/Chart.yaml` | `version` (chart) | 0.1.4 |
| `chart/Chart.yaml` | `appVersion` (bundle) | 0.2.4 |

A `plugin-v<version>` tag publishes the chart package to the OCI repository and
the bundle image. The tag must equal the chart version, and the chart's
`appVersion` must equal the bundle version. The image is published under the
bundle version, because that is the tag the chart selects when `image.tag` is
empty; the chart's own version is a separate sequence, so publishing the image
under it would leave the chart's default install pointing at nothing.

The image a release publishes frames the public site. To try a build from `main`
against the dev site before a release, set `image.tag=dev`; the two images are
different builds, because the site URL is compiled in.

## Tests

The channel is covered end to end in `e2e/embedded/`, which runs this directory's
`src/adapter.ts` and `src/operations.ts` in a real browser on two real origins:

```bash
npm run test:e2e:embedded
```
