# ConfigIQ plugin chart

Deploys the ConfigIQ plugin workload and registers it with a Dashboard that
composes community Module Federation remotes.

The plugin is a static bundle: an nginx container serving `remoteEntry.js` and
its chunks, built from `plugin/Containerfile`. It holds no token, mounts no
service account, and reaches no API. Cluster operations happen in the ConfigIQ
page's own dashboard context, under the signed-in user.

One image serves every deployment. The site the page frames is read at run time
from a `site.json` file this chart renders and mounts beside the bundle, so an
install names its site with `siteUrl` instead of choosing an image. The file is
served uncached: a console that is already open must not stay pinned to a site
the install has moved off.

## What it installs

```mermaid
flowchart LR
  helm["helm install/upgrade<br/>configiq-plugin"]
  deploy["Deployment<br/>configiq-plugin"]
  svc["Service<br/>:8080"]
  cm["community-plugins-config<br/>configiq → Service"]
  site["ConfigMap<br/>configiq-plugin-site<br/>site.json"]
  dash["rhods-dashboard"]
  browser["Browser"]

  helm --> deploy --> svc
  helm -. "registration.manage=true" .-> cm
  helm --> site
  site -. "mounted beside the bundle" .-> deploy
  cm --> dash
  dash -- "/_mf/configiq" --> svc
  browser --> dash
```

| Object | Created when | Purpose |
| --- | --- | --- |
| Deployment | Always | One nginx pod serving the static bundle |
| Service | Always | Port 8080; the port the ConfigMap entry names |
| ConfigMap `<fullname>-site` | Always | The framed site, mounted as `site.json` beside the bundle |
| ConfigMap key `configiq` | `registration.manage=true` | Tells the dashboard where the remote is served |

The chart does not install the ConfigIQ site or its AISimulators service. That
is [`deploy/chart`](../../deploy/chart/README.md), documented in
[`docs/kubernetes-install.md`](../../docs/kubernetes-install.md). The dashboard
must already provide:

- the `redhat-ods-community-plugins` namespace and its
  `community-plugins-config` (part of the dashboard install);
- community plugin support, which is what reads that ConfigMap;
- a NetworkPolicy that allows TCP 8080 from the dashboard pods to this Service,
  if the dashboard namespace restricts egress.

The site must list the dashboard's origin in `CONFIGIQ_EMBED_ORIGINS`; without
it the page sizes normally and offers no deployment control. See
[`docs/community-plugin.md`](../../docs/community-plugin.md) for the full
picture and [`docs/kubernetes-prerequisites.md`](../../docs/kubernetes-prerequisites.md)
for what a deployment from the page additionally needs.

## Install

```bash
# --take-ownership needs Helm 3.17+; see below.
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.0 \
  --namespace configiq --create-namespace \
  --take-ownership \
  --set siteUrl=https://configiq.apps.example.com
```

The Dashboard install creates the shared `community-plugins-config` before any
community plugin registers in it, so this release finds a ConfigMap it does not
own. Either let it adopt that object with `--take-ownership`, or install with
`--set registration.manage=false` and add the entry yourself; the reasons are
under [Co-tenancy and uninstall](#co-tenancy-and-uninstall).

`siteUrl` is required and has no default: it is the exact HTTPS origin of the
ConfigIQ site this install frames — `https://`, a lowercase host, no default
port, path, trailing slash or credentials. The chart refuses to render without
one, and the page refuses to frame anything
it cannot read as an exact origin. That is deliberate — the value decides which
site a signed-in console is allowed to send deployment operations to, so an
install states it rather than inheriting the public site.

The image tag defaults to the chart's `appVersion` (the bundle version), so it
is not set here; pass `--set image.tag=<version>` only to pin a different one.
The tag selects a build, not a site: `--set image.tag=dev` gives the bundle built
from `main`, which frames whatever `siteUrl` this install carries.

Then make the site trust this Dashboard. The embedded deployment needs the
Dashboard's origin in `CONFIGIQ_EMBED_ORIGINS`; without it the page sizes
normally but renders no deployment controls:

```text
CONFIGIQ_EMBED_ORIGINS=https://rh-ai.apps.example.com
```

## Registration

A Dashboard reads exactly one installer-owned ConfigMap,
`community-plugins-config` in `redhat-ods-community-plugins`. Each key is a
Module Federation remote name; the value says where its bundle is served:

```json
{
  "backend": {
    "remoteEntry": "/remoteEntry.js",
    "authorize": false,
    "tls": false,
    "service": { "name": "configiq-plugin", "namespace": "configiq", "port": 8080 }
  }
}
```

`remoteName` must match the Module Federation name in
`plugin/webpack.config.js` (`configiq`) and must not collide with a Dashboard
module or another community remote. The Dashboard generates the route prefix
`/community-plugins/<remoteName>/`.

There is no separate plugin manifest and no `plugin.yaml`: the ConfigMap entry
is the registration. The Dashboard samples the ConfigMap during an otherwise
triggered reconciliation, so expect the entry to appear on the next Dashboard
rollout rather than immediately.

On a Dashboard that generates its federation configuration, this ConfigMap is
the source and `federation-config` is generated from it:
`community-federation-config.json` holds the accepted community entries, and
`module-federation-config.json` is the combined configuration the Dashboard
runs. The operator owns the generated object and rebuilds it from this source;
edit the source, and inspect the combined key to see what the Dashboard
actually uses.

### Co-tenancy and uninstall

The ConfigMap is shared with every other community plugin, so the chart merges
its own key with `lookup` instead of replacing the object, and annotates the
object `helm.sh/resource-policy: keep` so `helm uninstall` cannot delete another
plugin's entry. Three consequences:

- A ConfigMap created outside Helm cannot be adopted without ownership
  metadata. Helm refuses to install over it:

  ```text
  ConfigMap "community-plugins-config" … cannot be imported into the current
  release: invalid ownership metadata
  ```

  Either pass `--take-ownership` (Helm 3.17+) so this release adopts the shared
  object, or set `registration.manage=false` and add the printed entry yourself.
- Uninstall leaves this key behind, pointing at a Service that no longer
  exists. Remove the `configiq` key when decommissioning.
- `lookup` reads live data only when Helm applies the release against a
  cluster. A manifest rendered elsewhere (GitOps templating) contains only this
  key, so applying it would drop the others. In that setup set
  `registration.manage=false` and own the ConfigMap entry yourself.

`redhat-ods-community-plugins` must already exist; Helm's `--create-namespace`
creates only the release namespace. It is part of the Dashboard install.

## Upgrade and rollback

The chart version and the image tag are separate:

```bash
# Move the chart, keeping the values already in the release. This does not
# adopt a default a newer chart adds: pass anything you now rely on here, and
# it is stored with the release from then on.
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.0 -n configiq --reuse-values

# Change the image the chart selects, and pull it rather than a cached copy.
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.0 -n configiq --reuse-values \
  --set image.tag=dev --set image.pullPolicy=Always
```

A release installed before the chart mounted `site.json` has no stored
`siteUrl`, and the chart has no default, so its first upgrade to a chart that
frames a site states one:

```bash
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.0 -n configiq --reuse-values \
  --set siteUrl=https://configiq.apps.example.com
```

When `image.tag` is empty the chart uses `appVersion`. A release image is
immutable; `dev` moves, so pair it with `image.pullPolicy=Always`.

Changing `siteUrl` renders a new `<fullname>-site` ConfigMap and rolls the
Deployment, because the pod template's checksum covers the value:

```bash
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.0 -n configiq --reuse-values \
  --set siteUrl=https://configiq.apps.new-example.com
```

Edit the ConfigMap by hand only as a stopgap: the next upgrade puts the released
value back.

The dashboard reads the ConfigMap and proxies `/_mf/configiq` at start-up. After
changing the image or the registration, roll it:

```bash
kubectl -n redhat-ods-applications rollout restart deploy/rhods-dashboard
```

`helm rollback` restores the workload and, when the chart owns it, the ConfigMap
entry. Roll the dashboard afterwards. The previous image tag still exists; do
not rely on `:dev` for a rollback, because it has moved.

A release managed by the site's in-cluster updater (`deploy/fleet`) is upgraded
by that release, not by hand: the updater reads the values the plugin release
stores — or the ConfigMap named by `plugin.valuesConfigMap` — and follows
`plugin-v*` tags on the `release` channel. Reading the release, it drops a
stored `image.tag`, `image.digest` and `image.pullPolicy`, because those pin the
image the upgrade exists to move; keep an image pin in the ConfigMap if it must
survive. Keep `registration.manage=false`
there so the updater never writes the registration entry. See
[Keeping a cluster current](../../docs/kubernetes-install.md#keeping-a-cluster-current).

## Troubleshooting

| Symptom | Likely cause | Check |
| --- | --- | --- |
| Blank frame | Dashboard cannot reach the plugin Service | `kubectl exec` from a dashboard pod to `http://<service>.<namespace>:8080/remoteEntry.js`; check the NetworkPolicy |
| "Could not load its site address" | `site.json` is missing, 404s or is not an exact HTTPS origin | `kubectl exec` to `http://<service>.<namespace>:8080/site.json`; compare with `helm get values <release>` |
| Frame shows the old site | The ConfigMap was edited by hand, or a page cached the file | Roll the Deployment; `site.json` is served `no-store` |
| Entry never appears | ConfigMap key or namespace is wrong, or the dashboard was not rolled | Compare the key with `plugin/src/tools.ts`'s remote name (`configiq`); roll the dashboard |
| Old bundle after an upgrade | The dashboard cached the proxy | Roll the dashboard; confirm the Deployment image and pull policy |
| Page sizes but shows no Deploy | The site does not list the dashboard origin, or the capability probe failed | `GET /api/integration` on the site; repeat the project access review as the user |
| `helm install` refuses the ConfigMap | The dashboard created it, so this release lacks ownership metadata | Use `--take-ownership` (Helm 3.17+) or `registration.manage=false` |

## Values

| Value | Default | Meaning |
| --- | --- | --- |
| `siteUrl` | — (required) | Exact HTTPS origin of the ConfigIQ site this install frames |
| `image.repository` | `ghcr.io/redhat-performance/configiq-plugin` | Plugin bundle image |
| `image.tag` | `.Chart.AppVersion` | Image tag; `image.digest` wins when set |
| `replicaCount` | `1` | Static file server, safe to scale |
| `service.port` | `8080` | Service and registered port; the container listens on 8080 |
| `registration.manage` | `true` | Render the ConfigMap entry as well as the workload |
| `registration.namespace` | `redhat-ods-community-plugins` | Where the Dashboard reads it |
| `registration.configMapName` | `community-plugins-config` | The one ConfigMap the Dashboard reads |
| `registration.remoteName` | `configiq` | ConfigMap key, remote name and route prefix |
| `registration.remoteEntryPath` | `/remoteEntry.js` | Bundle path inside the image |
| `registration.authorize` | `false` | Forward the caller's token to the static pod |

`resources`, `nodeSelector`, `tolerations`, `affinity`, `podAnnotations`,
`podLabels`, `podSecurityContext` and `imagePullSecrets` are passed through.

## Checks

```bash
helm lint plugin/chart --set siteUrl=https://configiq.example.com
helm template configiq-plugin plugin/chart --namespace configiq \
  --set siteUrl=https://configiq.example.com
```

CI also asserts what the chart renders, because `helm lint` only checks its
shape: the container port stays 8080 when `service.port` moves, the registration
entry names the port the Service answers on, a digest pins the image,
`registration.manage=false` renders no registration ConfigMap, and the site is
mounted from a required `siteUrl` rather than a default.
## Recipes

The dashboard route `/configiq/recipes` uses a separate optional service.
Use a plugin image built from this checkout. The service uses the pinned
[Alpha 5 adapter](https://github.com/openshift-psap/inference-hardware-adapter/releases/tag/v0.1.0-alpha.5).
Supply a trusted Playbooks site catalog and the corresponding
[capability export](https://github.com/openshift-psap/inference-hardware-adapter/blob/v0.1.0-alpha.5/docs/shared-inventory.md#export-capabilities-for-offline-matching).
Do not package raw hardware inventory in the plugin.

```sh
gzip -c "$PLAYBOOKS/.build/site/catalog.json" > catalog.json.gz
oc -n "$NS" create configmap recipes-inputs-v1 \
  --from-file=capabilities.yaml --from-file=catalog.json.gz
```

From the repository root, check the projection with the Alpha 5 wheel
installed: `python plugin/scripts/check-recipes.py "$PLAYBOOKS/.build/site/catalog.json" capabilities.yaml "$PROJECT"`.
This checks every class and entry, simulating a stale live mapping without
contacting the cluster.

Add these values to the existing site and plugin image configuration:

```yaml
recipes:
  enabled: true
  inputs: recipes-inputs-v1
```

The operator owns this ConfigMap (1 MiB limit). Use a new name and upgrade
the chart to load new inputs. Matching reads neither Kubernetes nor the
sizing service. The gallery and results include only RHOAI targets, matching
the snapshot's major and minor version by default. Standalone vLLM and
LeaderWorkerSet recipes are excluded. A missing version yields no matches.

In **ConfigIQ → Settings → Recipes**, each browser can independently include
older and newer RHOAI targets. Both switches default to off. Newer recipes
are unsupported: users can inspect and download verified Playbooks source
YAML, without cluster adaptation. Neither switch enables cross-version
Quick deploy. The gallery counts distinct recipe IDs and benchmark runs
among visible entries. Choose **View recipes** to match a model against
the selected class. Each run shows its own reference values and measured
concurrency points. Smoke runs and short sweeps retain the table without
graphs. Model links open Hugging Face; recipe and result links open the
catalog's base revision on GitHub. Browsing the data works offline.
Enter the project
to check its network binding. Only use placement labels in the export:

```yaml
nodeSelector:
  topology.kubernetes.io/zone: zone-a
roleSelectors:
  worker:
    example.com/rack: rack-b
```

`requiredAffinity` accepts a Kubernetes `nodeSelectorTerms` object and
`roleAffinities` maps role names to those objects. Leave role constraints
out for other layouts. **Customize** opens Recommend sizing with the
resolved checkpoint. No credentials, hardware IDs or recipe flags cross
into the sizing link.

For Quick deploy also set `recipes.inventoryNamespace`, `recipes.targetProject`
and `recipes.reviewerServiceAccount`. The target is the default namespace.
List any other permitted namespaces in `recipes.additionalProjects`. Only
group projects whose users may share the same read-only recipe service.
The dashboard checks the caller's create permission for the chosen project.
The account must already exist in
the release namespace with read-only adapter reviewer rights for that
inventory and project, including platform discovery. The chart grants
no RBAC. Keep the recipe service internal and restrict direct network
access to the API server proxy and probes. Grant only the intended
project's readers `get` and `create` on `services/proxy` in the release
namespace for the exact resource name `<recipe-service>:8081` (see
`site.json` for its service name). Confirm the dashboard permits these
proxy requests. The static plugin pod remains tokenless.

Quick deploy lets users edit the deployment name, namespace, model URI,
display name and description. Users supply the model and ensure the target
namespace can access it. A URI change should point to the same checkpoint.
Editing after review discards that review and requires another dry run.

The service exposes `GET /options`, `POST /match` and `POST /review`.
Only review calls the live inventory. It checks the selected entry, project,
binding and placement pins. The signed-in user needs create access to
`llminferenceservices.serving.kserve.io` for strict dry run and submission.
The dashboard displays the changes and reviewed YAML, then revalidates
before a one-use confirmation. A successful create is not readiness;
follow the resource in the native dashboard. No automatic retry or
alternate allocation strategy is used.
