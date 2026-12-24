# configiq-fleet

A CronJob that keeps one namespace's ConfigIQ releases on the channel that
cluster follows. It runs in the cluster, with a ServiceAccount scoped to that
namespace, and upgrades the release with the chart from the channel and the
values file an operator keeps in a ConfigMap.

This is deliberate: a cluster that runs ConfigIQ should not need a laptop, a
CI runner or an Argo CD installation to pick up a fix. The updater is a Helm
release of its own, so it is installed, upgraded and removed the same way as
the site it updates.

## Channels

| Channel | Tracks | Runs | Use |
| --- | --- | --- | --- |
| `dev` | `main` in the repository, and the moving `dev` images it builds | every 5 minutes | a lab or a staging cluster that should see every merge |
| `release` | the newest `vX.Y.Z` tag, and the newest `plugin-v*` tag for the plugin | hourly | production, which only moves on a tagged release |
| `manual` | the chart or charts an operator supplies | only when a Job is started | an air-gapped install, or a cluster that is promoted by hand |

`dev` waits for every image in `dev.images` before it upgrades: it reads each
`dev` image's `org.opencontainers.image.revision` label and compares it with
the commit it just cloned, so a poll that arrives while the builds are still
running is a no-op rather than an upgrade to the previous images with the new
chart. It then pins each digest in the release, so the running pods are exactly
the images that were inspected. The list is the site and the two services
`deploy/chart` builds from this repository; Valkey comes from
`registry.redhat.io` and does not move with a commit.

`release` compares the newest stable tag with the one it recorded last time. A
pre-release tag (`v1.2.3-rc.1`) is ignored.

Both channels also treat an edit to the values file as a reason to upgrade: a
change to the ConfigMap is the operator asking for it, and the alternative is a
value that never reaches the cluster until the code happens to move.

## Install

Create the values ConfigMap first. It is the file `helm upgrade` is given, and
it is required — not optional — because the updater never reads the values
stored in the release:

```bash
kubectl create namespace configiq
kubectl -n configiq create configmap configiq-values \
  --from-file=values.yaml=./my-cluster-values.yaml
```

Then install the updater in the same namespace as the site:

```bash
helm install configiq-fleet deploy/fleet \
  --namespace configiq \
  --set fullnameOverride=configiq-fleet \
  --set valuesConfigMap=configiq-values \
  --set channel=release
```

`fullnameOverride` pins the objects to `configiq-fleet` — the CronJob, the Role
and the ServiceAccount — instead of the release-name-plus-chart default, so the
commands below name it directly. The first run installs the site release
(`helm upgrade --install`), so a fresh namespace needs nothing else. To bring an existing, hand-installed release
under the updater, mark it once:

```bash
helm upgrade configiq deploy/chart \
  --namespace configiq --reuse-values --set fleet.managed=true
```

The updater refuses a release that does not carry `fleet.managed=true`. Without
that check the first run would replace an operator's values with the ConfigMap,
which is exactly the surprise the marker exists to prevent.

## The plugin release

The site and the Dashboard plugin are two Helm releases with two tag
sequences: `vX.Y.Z` builds the site images and `deploy/chart`, and
`plugin-vX.Y.Z` builds the plugin bundle and `plugin/chart`.

There is no switch for the second one. If `configiq-plugin` exists in this
namespace the updater keeps it current, because an installed plugin is already
a decision the cluster made; a cluster without it gets nothing, and no run
installs one behind its back. It is not adopted with a marker either: its
values are read back from the release itself on every run — minus the keys the
updater sets (`fleet.*`, and the `image.tag`/`image.digest`/`pullPolicy` pins
the `dev` channel adds) — so the first run cannot replace what somebody
installed, and a later `helm upgrade --reuse-values --set ...` by the operator
is what the next run starts from.

Point `plugin.valuesConfigMap` at a ConfigMap when those values should live in
version control instead. It is mounted at `/plugin-config`, and it is separate
from the site's because the plugin chart takes `siteUrl` and `registration`:

```yaml
# values for configiq-fleet
plugin:
  valuesConfigMap: configiq-plugin-values
```

`dev` inspects `configiq-plugin:dev`, pins its digest and hashes the rendered
chart, so a site-only merge is a no-op while a new bundle or a chart edit is an
upgrade. `release` clones the newest `plugin-v*` tag and installs
`plugin/chart` from it; the chart's `appVersion` selects the bundle that tag
published, so leave `image.tag` and `image.digest` out of the plugin values or
they pin the cluster to an older one. `manual` upgrades it only from the chart
`plugin.chartRef` names, and logs that it left the release alone when that is
unset.

If the plugin release has the recipes service on, the updater manages that too:
its Role covers every kind the plugin chart renders in that case, and
`scripts/check-fleet-chart.mjs` fails when it stops doing so. The service's image
is not moved. The updater drops only the plugin's own `image.*` pins, so
`recipes.image.tag` or `recipes.image.digest` stays what the install set, by
design: a moving tag would change what the console offers to deploy without a
change to the install. Move it by changing that value.

**Upgrade this release first.** An existing fleet release keeps its old Role until
it is upgraded, and that Role cannot create the service's NetworkPolicy. Set
`recipes.enabled` in the plugin values only after the `deploy/fleet` release has
been upgraded to a version that has the rule, or the updater's plugin upgrade
fails and rolls back.

Two things stay outside what the updater may do by default:

- The chart's `registration.manage=true` writes `community-plugins-config` in
  the Dashboard's namespace, which this release's Role does not cover. The run
  fails before upgrading the plugin (the site, which was checked first, may
  already have moved) and asks for `registration.manage: false`; the
  Dashboard's owner applies the entry, as
  [the plugin chart describes](../../plugin/chart/README.md#registration).
- The Dashboard samples that ConfigMap at start-up and caches its proxy, so a
  new bundle is served after it restarts. Unless the restart is allowed (below),
  the run logs the command it cannot perform:

  ```bash
  oc -n redhat-ods-applications rollout restart deploy/rhods-dashboard
  ```

  Set `plugin.dashboardNamespace` if the Dashboard runs elsewhere.

### Restarting the Dashboard

`plugin.restartDashboard=true` lets the updater do that restart itself. It needs
one permission outside the updater's namespace: `get` and `patch` on the single
Deployment `rhods-dashboard`, granted by a Role that
[`bootstrap.sh`](#bootstrapping-a-cluster) applies once. This chart does not
render it: a release that writes another namespace could no longer be upgraded
by the updater itself.

The state lives on the Dashboard, not in the run. The pod template carries
`configiq.io/plugin-revision`, the Helm revision of the plugin release the
Dashboard last restarted for. Every run compares that with the plugin release's
current revision; a difference is a rolling restart, and the run waits until it
has finished. A restart that fails or times out is therefore tried again by the
next run. A plugin upgrade, a rollback and a change of `siteUrl` each restart the
Dashboard once, and a Dashboard that is not deployed is skipped.

### Upgrading the updater itself

`selfUpgrade.enabled=true` (release channel only) makes the last step of every run
upgrade this release to the newest `vX.Y.Z` tag with `--reset-then-reuse-values`,
so the script, the image and the chart move with the site they update. It runs
after the site and the plugin, so a failure there never holds them back, and it
refuses a tag whose `configiq-fleet` image is not published, and never moves to
an older version.

Its Role names this release's CronJob, ServiceAccount, Role and RoleBinding and
grants only `get`, `update` and `patch` on them. Kubernetes does not let a Role
be edited to hold more than its holder already has, and there is no `escalate`
here, so **a release that needs a new permission is refused** instead of
granted. The run then fails with `cannot upgrade the updater to X; it stays at
Y`, and that one upgrade is done by hand with `bootstrap.sh`. Release notes say
when that is needed.

A failed upgrade is rolled back by `--atomic`. A release whose new script is
itself broken cannot repair itself, because the broken script is what runs next:
roll it back by hand with `helm rollback configiq-fleet -n configiq`.

## Bootstrapping a cluster

`bootstrap.sh` does the one-time work the updater is not allowed to do, and does
it the same way every time. Run it from a checkout, as a cluster administrator:

```bash
deploy/fleet/bootstrap.sh \
  --site-values clusters/example/site-values.yaml \
  --site-url https://configiq.apps.example.com \
  --enable-dashboard --dry-run
```

Drop `--dry-run` to apply it. It is safe to run again: it changes only what
differs, and running it after a release is also how an updater that cannot
upgrade itself catches up. In order, it:

1. checks that OpenShift AI is installed and that the Dashboard is deployed, or,
   with `--enable-dashboard`, sets `components.dashboard.standard` to `Managed` in
   the DataScienceCluster and waits for it;
2. creates `redhat-ods-community-plugins` and merges the `configiq` key into
   `community-plugins-config` without touching other plugins' keys. An existing,
   different `configiq` key is left alone with a warning;
3. adds a NetworkPolicy letting the Dashboard reach the plugin on 8080, only where
   the Dashboard's egress is already restricted by another policy;
4. creates `configiq-values` and `configiq-plugin-values` from your files, grants
   the updater its one Dashboard permission (`--no-restart-rbac` to skip it), and
   installs the updater;
5. runs the updater once so it installs the site, installs the plugin once, runs
   the updater again so it takes the plugin over, restarts the Dashboard if
   nothing else has, and prints what `/api/version` and `/api/integration` say.

Nothing in the script names a cluster. Keep each cluster's two values files
somewhere private and versioned; they hold its host names. The plugin values
default to the site URL and `registration.manage: false`, which is required.
A rerun without `--plugin-values` keeps the existing `configiq-plugin-values`
ConfigMap, or seeds it from a hand-installed plugin release's values; it does not
reset plugin settings to the default.

## A shared login for trying it out

The standalone site is anonymous, so trying the sizing pages needs no login. The
Dashboard-embedded version, whose **Deploy** control acts as the signed-in user,
does. `tryout-access.sh` gives a cluster one shared, limited account for that,
from a password hash you create with `htpasswd -nB configiq > configiq.htpasswd`.
The command prompts for the password, so the password itself is never in a file,
in the shell history, or in a repository:

```bash
deploy/fleet/tryout-access.sh --htpasswd-file ./configiq.htpasswd --dry-run
```

It adds a second HTPasswd identity provider (`configiq-tryout`, so an existing
provider keeps working), a `configiq-users` group, a `configiq-sandbox` project
where the group may edit, and a `ClusterResourceQuota` keyed on who requested a
project. OpenShift lets any signed-in user create projects, so a quota on the
sandbox alone would not hold: this one follows the account into every project it
has and allows no NVIDIA GPUs (`nvidia.com/gpu`) or DRA resource claims, and a
small CPU and memory budget. A shared login on a cluster whose GPUs other people
need would otherwise be a way to take them. A cluster exposing another
accelerator (such as MIG slices) needs its resource names added to the quota.
Running it again with a new hash changes the password; the identity provider
restarts the login service briefly the first time it is added. Existing objects
must carry the script's `configiq.io/tryout-access=true` label or the run refuses
to change them.

## Why not `--reuse-values`

`helm upgrade --reuse-values` keeps the values stored in the release and drops
the new chart's defaults. A key the chart added since the release was installed
then stays unset, and the next version fails in a way that names a missing value
instead of the flag that caused it. This chart hit that already: `aicostings`,
`valkey` and `aimanifests` had to be added with `--reset-then-reuse-values`.

The updater therefore always passes the operator's file with `--values`. Keep
that ConfigMap in step with the chart: a value you never set is the chart's
default, and a value you did set is yours. `deploy/chart/README.md` lists them.

## Values

| Key | Default | Meaning |
| --- | --- | --- |
| `channel` | `manual` | `dev`, `release` or `manual`; see the table above |
| `releaseName` | `configiq` | the Helm release in this namespace to upgrade |
| `valuesConfigMap` | *(required)* | the ConfigMap holding the site's values file |
| `valuesKey` | `values.yaml` | the key inside that ConfigMap |
| `schedule` | *(channel's)* | overrides the channel's schedule; must stay empty on `manual` |
| `suspend` | `false` | stop the schedule without uninstalling |
| `git.repository`, `git.branch` | the ConfigIQ repository, `main` | what `dev` clones and both `dev` and `release` read tags from |
| `chartRef`, `chartVersion` | empty | `manual` only: a chart directory, a `.tgz`, or an `oci://` reference |
| `timeout` | `10m` | how long `helm upgrade --wait` may take before it rolls back |
| `activeDeadlineSeconds` | `3600` | how long the Job may run before Kubernetes kills it; must exceed twice `timeout` for each release a run upgrades (the upgrade, then the rollback) |
| `extraVolumes`, `extraVolumeMounts` | empty | extra volumes, for a mirrored chart mounted outside the values ConfigMap |
| `dev.images` | the site plus `aisimulators`, `aicostings` and `aimanifests` | the images whose `dev` tags `dev` inspects and pins, and the `valuesKey` each is set under; drop one that the install disables |
| `plugin.releaseName` | `configiq-plugin` | the plugin release to manage whenever it exists in this namespace |
| `plugin.valuesConfigMap`, `plugin.valuesKey` | empty, `values.yaml` | the plugin chart's values, mounted at `/plugin-config`; empty reads them from the release |
| `plugin.imageRepository` | `ghcr.io/redhat-performance/configiq-plugin` | the bundle whose `dev` tag `dev` inspects |
| `plugin.chartRef`, `plugin.chartVersion` | empty | `manual` only: the plugin chart, as a path or an `oci://` reference |
| `plugin.dashboardNamespace` | `redhat-ods-applications` | where the Dashboard runs: the restart command is printed, or run, there |
| `plugin.restartDashboard` | `false` | restart the Dashboard when the plugin release changes; needs the Role `bootstrap.sh` applies there |
| `selfUpgrade.enabled` | `false` | release channel only: upgrade this release last, to the newest tag |
| `image.repository`, `image.tag`, `image.digest` | `ghcr.io/redhat-performance/configiq-fleet` | the updater's own image |
| `rbac.create` | `true` | render the Role and RoleBinding |
| `serviceAccount.create`, `serviceAccount.name` | `true`, the release's full name | the identity the Job runs as |

## Permissions

The Role covers this namespace only: Helm's release Secrets, the kinds the two
charts render — Deployments, Services, Routes, ConfigMaps and the plugin's
NetworkPolicy — and read access to the pods and replica sets Helm's readiness
check lists while `--wait` runs. Whether the plugin release exists is only known
at run time, so its ConfigMap rule is rendered unconditionally. A resource kind
added to either chart needs a rule here too, or the upgrade fails part way
through and is rolled back.

Two grants are added only when asked for. `selfUpgrade.enabled` adds `get`,
`update` and `patch` on this release's own CronJob, ServiceAccount, Role and
RoleBinding, by name. `plugin.restartDashboard` needs `get` and `patch` on the
`rhods-dashboard` Deployment in the Dashboard's namespace, which
`bootstrap.sh` applies once and this chart does not render. Nothing else
outside this namespace is in scope: that is why a plugin chart which writes the
registration ConfigMap is refused rather than attempted. The updater never gets
cluster-wide access and never holds a cluster credential beyond the pod's own
ServiceAccount token.

## Air-gapped clusters

Set `channel=manual` and let the release read the chart from a registry the
cluster can reach:

```yaml
# values for configiq-fleet
channel: manual
chartRef: oci://registry.example.com/configiq/configiq
chartVersion: 0.4.0
valuesConfigMap: configiq-values
```

That needs no mount. If the cluster has no reachable registry, put the chart
where the pod can read it and mount it — the values ConfigMap carries only the
values file, so a separate volume is required:

```yaml
channel: manual
chartRef: /chart/configiq-0.4.0.tgz
chartVersion: 0.4.0
valuesConfigMap: configiq-values
extraVolumes:
  - name: chart
    configMap:
      name: configiq-chart
extraVolumeMounts:
  - name: chart
    mountPath: /chart
    readOnly: true
```

The chart is small enough for a ConfigMap (1 MiB total). It is a tarball, so
`kubectl create configmap configiq-chart --from-file=configiq-0.4.0.tgz` stores
it under `binaryData` and the volume mounts it as a file; an image or CSI
volume works the same way and takes larger archives.

When the plugin is installed, its chart is supplied the same way, through
`plugin.chartRef` and `plugin.chartVersion`; mount it beside the site chart and
point both there. The site and the plugin may be mirrored at different
versions, which is why they are separate values rather than one chart path. A
cluster that did not mirror it still gets its site upgraded: the run says the
plugin stayed where it was rather than failing the upgrade it could do.

Start a run when you mean to upgrade:

```bash
kubectl -n configiq create job --from=cronjob/configiq-fleet manual-upgrade-$(date +%s)
```

The Job is suspended while it is not running, so nothing moves without that
command.

## Watching it

```bash
kubectl -n configiq get cronjob,job -l app.kubernetes.io/name=configiq-fleet
kubectl -n configiq logs job/<name>
```

A run that changes nothing logs `already at …` and exits 0. A failed upgrade
is rolled back by `--atomic`, the Job is kept, and the next run tries again.
`activeDeadlineSeconds` has to outlast both the wait and the rollback: if
Kubernetes kills the pod mid-rollback, the release is left pending and the next
run stops with a clear error rather than guessing.
Successful Jobs are cleaned up after a day, and the release keeps the last ten
revisions.

## Uninstall

```bash
helm uninstall configiq-fleet --namespace configiq
```

The site release is untouched: removing the updater stops it moving, it does
not remove what it installed. Delete the release's `fleet.managed` marker too
if you hand the release back:

```bash
helm upgrade configiq deploy/chart \
  --namespace configiq --reuse-values --set fleet.managed=false
```
