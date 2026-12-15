# ConfigIQ plugin chart

Deploys the ConfigIQ plugin workload and registers it with a Dashboard that
composes community Module Federation remotes.

The plugin is a static bundle: an nginx container serving `remoteEntry.js` and
its chunks, built from `plugin/Containerfile` with the ConfigIQ site URL baked
in at build time. It holds no token, mounts no service account, and reaches no
API. Cluster operations happen in the ConfigIQ page's own dashboard context,
under the signed-in user.

## Install

```bash
helm install configiq-plugin oci://ghcr.io/redhat-performance/charts/configiq-plugin \
  --version 0.1.0 \
  --namespace cp-configiq --create-namespace \
  --take-ownership            # Helm 3.17+; see below
```

The Dashboard install creates the shared `community-plugins-config` before any
community plugin registers in it, so this release finds a ConfigMap it does not
own. Either let it adopt that object with `--take-ownership`, or install with
`--set registration.manage=false` and add the entry yourself; the reasons are
under [Co-tenancy and uninstall](#co-tenancy-and-uninstall).

The image tag defaults to the chart's `appVersion` (the bundle version), so it
is not set here; pass `--set image.tag=<version>` only to pin a different one.
The bundle compiles the site URL it frames, so the tag also selects which site
the page shows: a release image frames the public site, and `--set image.tag=dev`
frames the dev site, whose APIs a build from `main` is written against.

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
    "service": { "name": "configiq-ui", "namespace": "cp-configiq", "port": 8080 }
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

## Values

| Value | Default | Meaning |
| --- | --- | --- |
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
helm lint plugin/chart
helm template configiq-plugin plugin/chart --namespace cp-configiq
```

CI also asserts what the chart renders, because `helm lint` only checks its
shape: the container port stays 8080 when `service.port` moves, the registration
entry names the port the Service answers on, a digest pins the image, and
`registration.manage=false` renders no ConfigMap.
