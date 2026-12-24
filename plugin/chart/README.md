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
  --version 0.2.1 \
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
  --version 0.2.1 -n configiq --reuse-values

# Change the image the chart selects, and pull it rather than a cached copy.
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.1 -n configiq --reuse-values \
  --set image.tag=dev --set image.pullPolicy=Always
```

A release installed before the chart mounted `site.json` has no stored
`siteUrl`, and the chart has no default, so its first upgrade to a chart that
frames a site states one:

```bash
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.1 -n configiq --reuse-values \
  --set siteUrl=https://configiq.apps.example.com
```

When `image.tag` is empty the chart uses `appVersion`. A release image is
immutable; `dev` moves, so pair it with `image.pullPolicy=Always`.

Changing `siteUrl` renders a new `<fullname>-site` ConfigMap and rolls the
Deployment, because the pod template's checksum covers the value:

```bash
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.2.1 -n configiq --reuse-values \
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
| `recipes.enabled` | `false` | Install the recipes service beside the bundle |
| `recipes.image.repository` | `ghcr.io/redhat-performance/aimanifests` | Mirror this for an air-gapped install |
| `recipes.image.tag`, `recipes.image.digest` | — (one required) | The release this console may offer deployments from; a digest wins |
| `recipes.inputs` | — (required) | Your ConfigMap holding `capabilities.yaml` |
| `recipes.catalogFromInputs` | `false` | Read `catalog.json.gz` from that ConfigMap instead of the image |
| `recipes.inventoryNamespace`, `recipes.targetProject`, `recipes.reviewerServiceAccount` | — | Set all three, or none: they turn live review on |
| `recipes.additionalProjects` | `[]` | Further projects live review may serve |
| `recipes.networkPolicy.ingressFrom` | OpenShift host-network peers | Who may call the Service; cannot be empty |

`resources`, `nodeSelector`, `tolerations`, `affinity`, `podAnnotations`,
`podLabels`, `podSecurityContext` and `imagePullSecrets` are passed through to the
plugin pod and, when it is enabled, the recipes pod.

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

When the recipes service is enabled, `plugin/scripts/check-recipes-chart.py`
asserts that the chart renders no RBAC at all, gives the pod a token only for live
review, keeps the NetworkPolicy present and non-empty, passes scheduling and pull
secrets through, requires the install to name the image, and writes the Service
name that `site.json` points at:

```bash
python3 plugin/scripts/check-recipes-chart.py   # needs helm and PyYAML
```
## Recipes

An optional second workload: the [aimanifests](../../services/aimanifests/README.md)
service, which matches published deployment recipes to the hardware you have
approved and returns the manifest to review. It is read-only and holds no write
access to any cluster. The plugin itself stays a tokenless static bundle; this is
a separate Deployment, Service and NetworkPolicy beside it.

The image is the same one the site chart runs to render deployment artifacts, so
it also carries the aisim SDK, `kustomize` and the pinned llm-d tree, and is about
2.2 GB. The plugin never forwards `/deploy`: its relay is an allow-list of the
three recipe operations, so that capability is present in the container but not
reachable through the dashboard. The pod's limits are unchanged, because the
service holds about 90 MiB idle.

The recipes experience belongs on the ConfigIQ site, not in this bundle, and this
service is its back end. The plugin relays: it reads the service's namespace and
name from `site.json`, forwards the framed site's recipe requests through the
dashboard's own service proxy as the signed-in user, checks each answer, and tells
the site the service is available only when it answered that user. The site page
that uses it is a separate change, so installing this adds no page and no
navigation entry yet.

```yaml
recipes:
  enabled: true
  image:
    tag: 0.1.0               # or digest: sha256:...; one of them is required
  inputs: recipes-inputs     # your ConfigMap, see below
```

| Object | Created when | Purpose |
| --- | --- | --- |
| Deployment `<fullname>-recipes` | `recipes.enabled` | The aimanifests container, non-root with a read-only root filesystem |
| Service `<fullname>-recipes` | `recipes.enabled` | Port 8080, reached only through the dashboard's service proxy |
| NetworkPolicy | `recipes.enabled` | Limits ingress to the API server's proxy traffic and the probes |
| ConfigMap `<fullname>-recipes-kubeconfig` | Live review | Points the pod at its own read-only token |
| `site.json` key `recipes` | `recipes.enabled` | The namespace and Service name the plugin relays to |

The chart creates **no RBAC**. CI asserts that, along with the other properties in
[Checks](#checks).

**Turning it on for an existing release.** `helm upgrade --reuse-values` keeps only
the values the release stored and does not add the chart's newer defaults, so
setting just `recipes.enabled` fails to render, with an error about a missing key
that is not the cause. Use `--reset-then-reuse-values` (Helm 3.14 or later), which
applies the new defaults and keeps what you set:

```bash
helm upgrade configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version <chart version> -n configiq --reset-then-reuse-values \
  --set recipes.enabled=true \
  --set recipes.image.tag=<aimanifests release> \
  --set recipes.inputs=recipes-inputs
```

A release that never enables it is unaffected: an upgrade with `--reuse-values`
still renders, with the service off.

### Inputs

Two inputs, both supplied by you:

- **The image.** There is no default tag: the install names a release tag or a
  digest, because a moving tag would change what the console offers to deploy
  without any change to the install. For an air-gapped install, mirror the image
  and set `recipes.image.repository`. The recipe catalog is inside the image, so
  nothing else needs mirroring.
- **The approved hardware.** Export it with the
  [inference hardware adapter](https://github.com/openshift-psap/inference-hardware-adapter/blob/v0.1.0-alpha.5/docs/shared-inventory.md#export-capabilities-for-offline-matching)
  and put it in a ConfigMap you own. Do not package raw node inventory.

```sh
oc -n "$NS" create configmap recipes-inputs --from-file=capabilities.yaml
```

The ConfigMap is limited to 1 MiB. It is read when the pod starts, so give an
updated export a new name and upgrade the release to load it. The service
refuses an export in a format its pinned adapter does not read, and says so in its
`/capabilities` reply instead of failing.

To use your own catalog in place of the one in the image, add a `catalog.json.gz`
key and set `recipes.catalogFromInputs=true`. The catalog is an
[Inference Playbooks](https://github.com/openshift-psap/inference-playbooks)
site build; the service verifies every manifest against its recorded digest.

Check an export against a catalog before installing, without touching the cluster:

```sh
cd services/aimanifests
uv run python -m tools.check_catalog catalog.json.gz capabilities.yaml "$PROJECT"
```

### Live review

Without live review the service matches recipes and shows the manifest as
published. Live review adds the adapted manifest for one project, checked against
the shared inventory. For it, set all three of:

```yaml
recipes:
  inventoryNamespace: inventory       # where the adapter publishes the shared inventory
  targetProject: team                 # the default project, and the one it is fixed to
  reviewerServiceAccount: recipes-reader
  additionalProjects: [other]         # optional; only group projects whose users
                                      # may share one read-only service
```

The account must already exist in the release namespace with the adapter's
read-only reviewer rights for that inventory and project, including platform
discovery. The chart grants nothing and mounts that account's token only in this
mode. Without live review the pod holds no token.

The dashboard checks the caller's create permission for the project they choose,
and strict dry run and creation are the signed-in user's, through the dashboard's
`/api/k8s` proxy. Grant only the intended project's readers `get` and `create` on
`services/proxy` in the release namespace, for the exact resource name
the Service's exact name followed by `:8080`, and confirm the dashboard permits
those proxy requests. The name is the chart's full name with `-recipes` added. The
full name is the release name, with the chart name added unless the release name
already contains it, or `fullnameOverride` when that is set. Do not work it out:
read it from `site.json` or `kubectl -n <namespace> get svc`.

### Network access

Calling the Service directly skips the dashboard's proxy and the authorization
check on it, and the service does not authenticate callers. The NetworkPolicy
therefore admits only host-network peers (the API server's proxy traffic and the
kubelet's probes), using the OpenShift selector
`policy-group.network.openshift.io/host-network`. On another network plugin
replace `recipes.networkPolicy.ingressFrom`; an empty list is refused, because it
would admit every pod. Egress is not restricted, so live review can reach the
Kubernetes API.

A cluster whose network plugin does not enforce NetworkPolicy still gets a
service that is safe by construction: it returns the same read-only data to every
caller. See the [security model](../../services/aimanifests/README.md#security-model).

### Troubleshooting

| Symptom | Likely cause | Check |
| --- | --- | --- |
| `helm` refuses to render | No image tag or digest, no `recipes.inputs`, only some of the live-review values, or an empty `ingressFrom` | The message names the value |
| Pod runs, matching is off | The export is missing, or in a format the pinned adapter does not read | `GET /capabilities` through the proxy: `match.reason` says which |
| Pod runs, live review is off | A live-review value is unset, or the account cannot read the inventory | `liveReview.reason`; the pod log; the reviewer account's rights |
| Proxy requests time out | The NetworkPolicy does not match this network plugin's source for the API server | Replace `recipes.networkPolicy.ingressFrom` |
| `403` from the proxy | The user lacks `get` and `create` on `services/proxy` for this Service | Grant them for the exact resource name |
