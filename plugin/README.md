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

The chart can also install an optional read-only recipes service,
[aimanifests](../services/aimanifests/README.md), beside the bundle. It is the
back end for recipe matching and review, reached through the dashboard's service
proxy. The bundle does not call it in this release, and it gains no token: see
[the chart](chart/README.md#recipes).

The full map — site, plugin, charts, protocol and troubleshooting — is
[`docs/community-plugin.md`](../docs/community-plugin.md).

## Layout

| Path | Contents |
| --- | --- |
| `src/tools.ts` | The tool list: one label and site path per console entry |
| `extensions.ts` | Registers the app area, the nested `Community plugins → ConfigIQ` section, one entry per tool and its route |
| `ConfigIQPage.tsx` | Frames the site at the mounted entry's path and mounts the adapter |
| `src/recipes.ts` | The relay to the recipes service: calls it through the Dashboard's proxy as the user, validates the answers, checks a review is for the project and name that were asked for, and decides what to offer the site |
| `src/site-url.ts` | Reads the framed site, and the recipes service when there is one, from `site.json` beside the bundle and validates them |
| `src/adapter.ts` | Parent side of the channel: probe, pin, capability reply, operation dispatch, navigation |
| `src/operations.ts` | `/api/k8s` calls: discovery, projects, access reviews, review dry run, create, status |
| `webpack.config.js` | Remote name, exposed module, dependency resolution |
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

The section's first entry is *Overview*, not *Home*: the console already has a
Home, and two entries with the same name in one sidebar would lead to different
places. The section title carries the project mark through `iconRef`
(`ConfigIqNavIcon.tsx`). That icon is drawn in `currentColor`, so it follows the
console's own icon colour in either scheme; the coloured logo stays the site's
favicon only.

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
npm run build --prefix plugin
```

The output is a static `dist/`, and one image serves every deployment: the site
it frames is read at run time from the `site.json` the chart mounts beside the
bundle (see `src/site-url.ts`). Every file is named for its contents
(`page.<hash>.js`, `vendor.<hash>.js`) except `remoteEntry.js`, which the
registration names: the dashboard caches `/_mf` assets, and a numbered filename
could pair a new remote entry with a cached old chunk. The published images are
therefore identified by their commit and nothing else:

| Tag | Published by |
| --- | --- |
| `:dev` | every push to `main` that touches the plugin |
| `:<bundle version>` | a `plugin-v*` tag |
| `:sha-<12 commit chars>` | every run |

A candidate is smoke-tested and only then promoted, so a moving tag never names
an image that failed to serve `remoteEntry.js`. Both architectures are published
(`linux/amd64` and `linux/arm64`) and each half is smoked on its own runner
before promotion, because a cluster may schedule this pod on either. Which site
that image frames is an install-time value (`siteUrl`, see
[`chart/README.md`](chart/README.md)), so the same image is used by the public
site, the dev site and an air-gapped deployment.

## Local development

```bash
npm run dev        # standalone site at http://localhost:3000
npm run test:e2e:embedded   # the real seam, two origins, no image build
```

`npm run dev` is enough to work on the site alone. The e2e harness is the
practical way to exercise the bundle without a real dashboard: it bundles the
adapter with esbuild, stands up a parent origin, serves the site on a second
origin and runs the real adapter and operations module, so it needs no local
TLS setup. See
[`e2e/embedded/README.md`](../e2e/embedded/README.md).

The release workflow builds the image and runs
`plugin/scripts/smoke-image.sh <image>` before promoting it. The script starts
the image under the chart's default memory limit and checks that `remoteEntry.js`
is served with a bounded nginx process count, that the image carries no site of
its own, and that a mounted `site.json` is served uncached, so a bundle that
would be killed in a cluster — or a frame that could reuse a stale site — fails
in CI instead.

## Install

The chart is the supported entry point; it deploys the bundle and registers it
in the dashboard's plugin ConfigMap:

```bash
# --take-ownership: the Dashboard install created the shared ConfigMap first.
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.3.0 --namespace configiq --create-namespace \
  --take-ownership \
  --set siteUrl=https://configiq.apps.example.com
```

`siteUrl` is the exact HTTPS origin of the ConfigIQ site this install frames. It
has no default: the value decides which site a signed-in console can send
deployment operations to, so the chart refuses to render until it is stated.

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
| "Could not load its site address" | `/_mf/configiq/site.json` returns 404 or names something other than an exact HTTPS origin; check `helm get values <release>` |
| New image not served | Roll `deploy/rhods-dashboard`; it samples the ConfigMap and proxies `/_mf/configiq` at start-up |
| No Deploy control | `/api/integration` on the site lists the dashboard's exact origin; the user can list projects and create the target |
| A project is missing from the dialog | That user has no `create` and `get` access review for the target resource in it |
| A cross-tool link stays in the frame | The console has no entry for that path, or the bundle predates the site's path |
| `Review deployment` refuses the target | The target advertises that it cannot render this layout, or no target is available; the refusal says which |

## Versions and release

Three files state a version and the release workflow checks they agree:

| File | Field | Now |
| --- | --- | --- |
| `plugin/package.json` | `version` | 0.5.0 |
| `chart/Chart.yaml` | `version` (chart) | 0.3.0 |
| `chart/Chart.yaml` | `appVersion` (bundle) | 0.5.0 |

A `plugin-v<version>` tag publishes the chart package to the OCI repository and
the bundle image. The tag must equal the chart version, and the chart's
`appVersion` must equal the bundle version. The image is published under the
bundle version, because that is the tag the chart selects when `image.tag` is
empty; the chart's own version is a separate sequence, so publishing the image
under it would leave the chart's default install pointing at nothing.

One image serves every deployment: the chart mounts `siteUrl` as a `site.json`
beside the bundle, so `image.tag=dev` is a newer bundle framing the same site,
not a different site.

## Tests

The channel is covered end to end in `e2e/embedded/`, which runs this directory's
`src/adapter.ts` and `src/operations.ts` in a real browser on two real origins:

```bash
npm run test:e2e:embedded
```
