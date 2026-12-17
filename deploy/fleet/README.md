# configiq-fleet

A CronJob that keeps one namespace's ConfigIQ release on the channel that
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
| `dev` | `main` in the repository, and the moving `dev` image tag | every 5 minutes | a lab or a staging cluster that should see every merge |
| `release` | the newest `vX.Y.Z` tag, from that tag's chart | hourly | production, which only moves on a tagged release |
| `manual` | the chart an operator supplies | only when a Job is started | an air-gapped install, or a cluster that is promoted by hand |

`dev` waits for the image before it upgrades: it reads the `dev` image's
`org.opencontainers.image.revision` label and compares it with the commit it
just cloned, so a poll that arrives while the build is still running is a
no-op rather than an upgrade to the previous image with the new chart. It then
pins that digest in the release, so the running pod is exactly the image that
was inspected.

`release` compares the newest stable tag with the one it recorded last time. A
pre-release tag (`v1.2.3-rc.1`) is ignored.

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
  --set valuesConfigMap=configiq-values \
  --set channel=release
```

The first run installs the site release (`helm upgrade --install`), so a fresh
namespace needs nothing else. To bring an existing, hand-installed release
under the updater, mark it once:

```bash
helm upgrade configiq deploy/chart \
  --namespace configiq --reuse-values --set fleet.managed=true
```

The updater refuses a release that does not carry `fleet.managed=true`. Without
that check the first run would replace an operator's values with the ConfigMap,
which is exactly the surprise the marker exists to prevent.

## Why not `--reuse-values`

`helm upgrade --reuse-values` keeps the values stored in the release and drops
the new chart's defaults. A key the chart added since the release was installed
then stays unset, and the next version fails in a way that names a missing value
instead of the flag that caused it. This chart hit that already: `aicostings`
and `valkey` had to be added with `--reset-then-reuse-values`.

The updater therefore always passes the operator's file with `--values`. Keep
that ConfigMap in step with the chart: a value you never set is the chart's
default, and a value you did set is yours. `deploy/chart/README.md` lists them.

## Values

| Key | Default | Meaning |
| --- | --- | --- |
| `channel` | `manual` | `dev`, `release` or `manual`; see the table above |
| `releaseName` | `configiq` | the Helm release in this namespace to upgrade |
| `valuesConfigMap` | *(required)* | the ConfigMap holding the values file |
| `valuesKey` | `values.yaml` | the key inside that ConfigMap |
| `schedule` | *(channel's)* | overrides the channel's schedule; must stay empty on `manual` |
| `suspend` | `false` | stop the schedule without uninstalling |
| `git.repository`, `git.branch` | the ConfigIQ repository, `main` | what `dev` clones and both `dev` and `release` read tags from |
| `chartRef`, `chartVersion` | empty | `manual` only: a chart directory, a `.tgz`, or an `oci://` reference |
| `timeout` | `10m` | how long `helm upgrade --wait` may take before it rolls back |
| `siteImageRepository` | `ghcr.io/redhat-performance/configiq` | the repository whose `dev` tag `dev` inspects |
| `image.repository`, `image.tag`, `image.digest` | `ghcr.io/redhat-performance/configiq-fleet` | the updater's own image |
| `rbac.create` | `true` | render the Role and RoleBinding |
| `serviceAccount.create`, `serviceAccount.name` | `true`, the release's full name | the identity the Job runs as |

## Permissions

The Role covers this namespace only: Helm's release Secrets, and the kinds
`deploy/chart` renders today — Deployments, Services and Routes. A resource
kind added to the site chart needs a rule here too, or the upgrade fails part
way through and is rolled back. The updater never gets cluster-wide access and
never holds a cluster credential beyond the pod's own ServiceAccount token.

## Air-gapped clusters

Set `channel=manual`, mirror the site chart into the cluster (a ConfigMap or an
image volume, for example at `/chart`), and point the release at it:

```yaml
# values for configiq-fleet
channel: manual
chartRef: /chart/configiq-0.4.0.tgz
chartVersion: 0.4.0
valuesConfigMap: configiq-values
```

Start a run when you mean to upgrade:

```bash
kubectl -n configiq create job --from=cronjob/configiq-fleet manual-upgrade-$(date +%s)
```

The Job is suspended while it is not running, so nothing moves without that
command. `manual` also accepts an `oci://` reference for a mirrored registry.

## Watching it

```bash
kubectl -n configiq get cronjob,job -l app.kubernetes.io/name=configiq-fleet
kubectl -n configiq logs job/<name>
```

A run that changes nothing logs `already at …` and exits 0. A failed upgrade
is rolled back by `--atomic`, the Job is kept, and the next run tries again.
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
