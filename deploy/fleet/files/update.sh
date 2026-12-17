#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Upgrade this namespace's ConfigIQ site release from the channel the cluster
# follows. Run by the CronJob in this chart; see deploy/fleet/README.md.
#
# Every channel installs with the values file the chart mounts and never with
# `--reuse-values`: a release stores the values it was installed with, and a key
# the chart has added since then would silently stay unset.
set -euo pipefail

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }

# What the build's smoke test runs: proves the image carries every tool the
# updater calls, without needing a cluster.
if [ "${1:-}" = "--version" ]; then
  helm version --short
  skopeo --version
  git --version
  jq --version
  exit 0
fi

channel="${CHANNEL:-manual}"
release="${RELEASE_NAME:-configiq}"
namespace="${POD_NAMESPACE:-}"
values="${VALUES_FILE:-/config/values.yaml}"
timeout="${TIMEOUT:-10m}"
repo="${GIT_REPOSITORY:-https://github.com/redhat-performance/configiq}"
branch="${GIT_BRANCH:-main}"
site_image="${SITE_IMAGE_REPOSITORY:-ghcr.io/redhat-performance/configiq}:dev"

[ -n "$namespace" ] || fail "POD_NAMESPACE is unset"
[ -r "$values" ] || fail "no values file at $values; create the ConfigMap the chart names"
command -v helm >/dev/null || fail "helm is not in this image"

export HOME="${HOME:-/tmp}"
export HELM_CACHE_HOME="${HELM_CACHE_HOME:-/tmp/helm/cache}"
export HELM_CONFIG_HOME="${HELM_CONFIG_HOME:-/tmp/helm/config}"
export HELM_DATA_HOME="${HELM_DATA_HOME:-/tmp/helm/data}"
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

# 0 when the release exists, 1 when Helm confirms it does not. Any other error
# stops the run: an API outage is not "no release", and treating it as one would
# let --install create over a release whose ownership was never checked.
exists() {
  local err
  if err="$(helm status "$release" --namespace "$namespace" 2>&1 >/dev/null)"; then
    return 0
  fi
  case "$err" in
    *"release: not found"*) return 1 ;;
  esac
  fail "cannot read release $release in $namespace: $err"
}

# A value the updater recorded in the release, or empty. `helm get values`
# returns the user-supplied values only, which is exactly where the fleet.*
# markers live.
fleet_value() {
  helm get values "$release" --namespace "$namespace" --output json 2>/dev/null \
    | jq -er "$1" 2>/dev/null || true
}

# Never take over a release somebody installs by hand: the updater would
# replace their values with this ConfigMap's on the next run.
require_managed() {
  if exists; then
    [ "$(fleet_value '.fleet.managed // false')" = "true" ] \
      || fail "release $release in $namespace is not fleet-managed; adopt it once with --set fleet.managed=true"
  fi
}

upgrade() {  # $1 chart path or oci reference; remaining arguments go to helm
  local chart="$1"; shift
  log "upgrading $release in $namespace from $chart"
  helm upgrade --install "$release" "$chart" \
    --namespace "$namespace" \
    --values "$values" \
    --set fleet.managed=true \
    --history-max 10 \
    --atomic --timeout "$timeout" \
    "$@"
  log "release $release upgraded"
}

clone_at() {  # $1 branch or tag; prints the checked-out commit
  git clone --quiet --depth 1 --branch "$1" "$repo" "$workdir/src" \
    || fail "cannot clone $repo at $1"
  git -C "$workdir/src" rev-parse HEAD
}

case "$channel" in
  dev)
    require_managed
    commit="$(clone_at "$branch")"
    # A poll can arrive while this commit's image is still building. Compare the
    # dev image's revision label with the commit first, or the upgrade would
    # roll the chart forward and pull whatever image the tag held a moment ago.
    inspect="$(skopeo inspect \
      --override-os linux --override-arch amd64 \
      --format '{{.Digest}} {{index .Labels "org.opencontainers.image.revision"}}' \
      "docker://$site_image" 2>/dev/null)" \
      || fail "cannot inspect $site_image"
    digest="${inspect%% *}"
    revision="${inspect#* }"
    [ "$revision" = "$commit" ] \
      || { log "waiting: dev image is at $revision, main is at $commit"; exit 0; }
    if [ "$(fleet_value '.fleet.digest // empty')" = "$digest" ]; then
      log "already at $commit ($digest)"
      exit 0
    fi
    upgrade "$workdir/src/deploy/chart" \
      --set "fleet.commit=$commit" \
      --set "fleet.digest=$digest" \
      --set "image.digest=$digest" \
      --set image.tag=dev \
      --set image.pullPolicy=Always
    ;;
  release)
    require_managed
    # Newest stable vX.Y.Z tag. Busybox sort has no -V, so compare fields.
    latest="$(git ls-remote --tags --refs "$repo" 'v*' \
      | awk '{print $2}' | sed 's#refs/tags/v##' \
      | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
      | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" \
      || fail "cannot list tags in $repo"
    [ -n "$latest" ] || fail "no vX.Y.Z tags found in $repo"
    latest="v$latest"
    if [ "$(fleet_value '.fleet.release // empty')" = "$latest" ]; then
      log "already at $latest"
      exit 0
    fi
    clone_at "$latest" >/dev/null
    upgrade "$workdir/src/deploy/chart" --set "fleet.release=$latest"
    ;;
  manual)
    require_managed
    chart="${CHART_REF:-}"
    [ -n "$chart" ] \
      || fail "manual channel needs CHART_REF (a chart path or an oci:// reference)"
    if [[ "$chart" == oci://* ]]; then
      [ -n "${CHART_VERSION:-}" ] || fail "an OCI CHART_REF needs CHART_VERSION"
      upgrade "$chart" --version "$CHART_VERSION" --set "fleet.release=$CHART_VERSION"
    else
      [ -e "$chart" ] || fail "chart path $chart does not exist"
      upgrade "$chart" --set "fleet.release=${CHART_VERSION:-manual}"
    fi
    ;;
  *)
    fail "unknown CHANNEL '$channel' (expected dev, release or manual)"
    ;;
esac

log "done"
