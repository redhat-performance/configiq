# ConfigIQ plugin

The ConfigIQ plugin is a Module Federation remote named `configiq`. A dashboard
that composes community remotes mounts it as a page area; each tool is its own
console entry and route, and the page frames the ConfigIQ site at that tool's
path. When the site says this dashboard may deploy, the page also attaches the
parent side of the embed channel.

It is a static bundle. It holds no token, mounts no service account and reaches
no cluster API. The operations it performs run in the dashboard origin through
the dashboard's own `/api/k8s` proxy, under the signed-in user's credentials.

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
| `:sha-<commit>-u<url>` | whatever the build was given | every run |

A release frames the public site; a build from `main` frames the dev site, whose
APIs it is written against. That matters for what a build can do: the deployment
controls appear only where the framed site already serves them, so the dev image
is the one to test against a site whose deployment carries a change before it is
released publicly. Select the image with `image.tag=dev` (see
[`chart/README.md`](chart/README.md)).

A one-off build for one site uses `workflow_dispatch` with `site_url` (and
optionally `promote_tag`). It does not move `dev`, because a build for someone
else's site is not the dev site.

The candidate tag fingerprints the URL, `sha-<commit>-u<url>`, because the baked
site is part of what the image is: one commit can be built for the dev site, the
public site and someone's deployment, and those are three different bundles.
Builds that share a URL share a tag, and rebuilding that bundle is idempotent.

## Install

The chart is the supported entry point; it deploys the bundle and registers it
in the dashboard's plugin ConfigMap:

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.1.2 --namespace cp-configiq --create-namespace \
  --take-ownership   # the Dashboard install created the shared ConfigMap first
```

The ConfigIQ deployment must then list the dashboard's origin in
`CONFIGIQ_EMBED_ORIGINS`, otherwise the page sizes normally but offers no
deployment controls. Registration, co-tenancy and uninstall behaviour are
documented in [`chart/README.md`](chart/README.md).

## Versions and release

Three files state a version and the release workflow checks they agree:

| File | Field | Now |
| --- | --- | --- |
| `plugin/package.json` | `version` | 0.2.2 |
| `chart/Chart.yaml` | `version` (chart) | 0.1.2 |
| `chart/Chart.yaml` | `appVersion` (bundle) | 0.2.2 |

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
