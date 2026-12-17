#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Upgrade this namespace's ConfigIQ releases from the channel the cluster
# follows. Run by the CronJob in this chart; see deploy/fleet/README.md.
#
# Two releases can move: the site (`releaseName`), and the Dashboard plugin.
# The plugin needs no switch: if its release exists in this namespace it is
# managed, and its values are read back from that release, so nothing has to be
# enabled and nothing has to be marked. Every channel installs with a values
# file and never with `--reuse-values`: a release stores the values it was
# installed with, and a key the chart has added since then would silently stay
# unset.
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
namespace="${POD_NAMESPACE:-}"
timeout="${TIMEOUT:-10m}"
repo="${GIT_REPOSITORY:-https://github.com/redhat-performance/configiq}"
branch="${GIT_BRANCH:-main}"

site_release="${RELEASE_NAME:-configiq}"
site_values="${VALUES_FILE:-/config/values.yaml}"
dev_images="${DEV_IMAGES:-[]}"

plugin_release="${PLUGIN_RELEASE_NAME:-configiq-plugin}"
# Optional. Empty means the plugin's values come from its own release, which is
# the only place they are known to be the ones it runs with.
plugin_values="${PLUGIN_VALUES_FILE:-}"
plugin_image="${PLUGIN_IMAGE_REPOSITORY:-ghcr.io/redhat-performance/configiq-plugin}:dev"
plugin_chart_ref="${PLUGIN_CHART_REF:-}"
plugin_chart_version="${PLUGIN_CHART_VERSION:-}"
dashboard_namespace="${PLUGIN_DASHBOARD_NAMESPACE:-redhat-ods-applications}"

[ -n "$namespace" ] || fail "POD_NAMESPACE is unset"
[ -r "$site_values" ] || fail "no values file at $site_values; create the ConfigMap the chart names"
[ -z "$plugin_values" ] || [ -r "$plugin_values" ] \
  || fail "plugin.valuesConfigMap names $plugin_values, which is not readable"
command -v helm >/dev/null || fail "helm is not in this image"

export HOME="${HOME:-/tmp}"
export HELM_CACHE_HOME="${HELM_CACHE_HOME:-/tmp/helm/cache}"
export HELM_CONFIG_HOME="${HELM_CONFIG_HOME:-/tmp/helm/config}"
export HELM_DATA_HOME="${HELM_DATA_HOME:-/tmp/helm/data}"
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# Read each values file once, from a copy: the bytes hashed for the "already
# at" comparison are then the bytes Helm applies, even if the ConfigMap is
# rewritten while the run is in flight.
site_values_original="$site_values"
site_values="$workdir/site-values.yaml"
cp "$site_values_original" "$site_values" || fail "cannot read the values file at $site_values_original"
site_values_digest="$(sha256_of "$site_values")"

# The `fleet.*` markers a release recorded on its last upgrade, as a JSON
# object. `helm get values` returns user-supplied values only, which is exactly
# where those markers live.
fleet_state() {
  helm get values "$1" --namespace "$namespace" --output json 2>/dev/null \
    | jq -c '.fleet // {}' 2>/dev/null || printf '{}'
}

marker() {  # $1 state, $2 jq expression
  printf '%s' "$1" | jq -r "$2"
}

# 0 when the release exists, 1 when Helm confirms it does not. Any other error
# stops the run: an API outage is not "no release", and treating it as one would
# let --install create over a release whose ownership was never checked.
exists() {
  local err
  if err="$(helm status "$1" --namespace "$namespace" 2>&1 >/dev/null)"; then
    return 0
  fi
  case "$err" in
    *"release: not found"*) return 1 ;;
  esac
  fail "cannot read release $1 in $namespace: $err"
}

# Never take over a release somebody installs by hand: the updater would
# replace their values with this ConfigMap's on the next run.
require_managed() {
  local state
  if exists "$1"; then
    state="$(fleet_state "$1")"
    [ "$(marker "$state" '.managed // false')" = "true" ] \
      || fail "release $1 in $namespace is not fleet-managed; adopt it once with --set fleet.managed=true"
  fi
}

# The plugin is managed whenever its release exists: an installed plugin is
# already a decision this cluster made, and asking for it again (a flag, a
# marker) would leave it silently behind on every install that forgot to.
# Its values are the release's own, minus the keys this updater sets, so the
# first run cannot replace what somebody installed. A ConfigMap overrides that
# when the values should be version controlled instead.
read_plugin_values() {
  if [ -n "$plugin_values" ]; then
    cp "$plugin_values" "$workdir/plugin-values.yaml" \
      || fail "cannot read the plugin values file at $plugin_values"
  else
    plugin_values="$workdir/plugin-values.yaml"
    helm get values "$plugin_release" --namespace "$namespace" --output json 2>/dev/null \
      | jq 'del(.fleet) | if has("image") then .image |= del(.digest, .tag, .pullPolicy) else . end' \
      > "$plugin_values" \
      || fail "cannot read the values of $plugin_release"
  fi
  plugin_values_digest="$(sha256_of "$plugin_values")"
}

# The values file is part of the state: applying an edit is a reason to upgrade
# even when the code it runs has not moved.
same_values() {  # $1 state, $2 values digest
  [ "$(marker "$1" '.valuesDigest // empty')" = "$2" ]
}

helm_upgrade() {  # $1 create|existing, $2 release, $3 values file, $4 its digest, $5 chart; rest to helm
  local mode="$1" release="$2" values="$3" values_digest="$4" chart="$5"
  shift 5
  local -a args=(upgrade "$release" "$chart")
  [ "$mode" = create ] && args+=(--install)
  args+=(
    --namespace "$namespace"
    --values "$values"
    --set fleet.managed=true
    --set "fleet.valuesDigest=$values_digest"
    --history-max 10
    --atomic --timeout "$timeout"
  )
  log "upgrading $release in $namespace from $chart"
  helm "${args[@]}" "$@"
  log "release $release upgraded"
}

# The site is ours to install. A plugin release is not: it is managed because
# it is already there, so a run never creates one, and a cluster that removed
# it stays without it.
upgrade() {  # $1 release, $2 values file, $3 its digest, $4 chart; rest to helm
  local release="$1" values="$2" values_digest="$3" chart="$4"
  shift 4
  helm_upgrade create "$release" "$values" "$values_digest" "$chart" "$@"
}

upgrade_installed() {  # the same, for a release this run must not create
  local release="$1" values="$2" values_digest="$3" chart="$4"
  shift 4
  helm_upgrade existing "$release" "$values" "$values_digest" "$chart" "$@"
}

clone_at() {  # $1 branch or tag, $2 destination; prints the checked-out commit
  git clone --quiet --depth 1 --branch "$1" "$repo" "$2" \
    || fail "cannot clone $repo at $1"
  git -C "$2" rev-parse HEAD
}

newest_tag() {  # $1 tag prefix, empty for the site or `plugin-` for the plugin
  local prefix="$1" latest
  latest="$(git ls-remote --tags --refs "$repo" "${prefix}v*" \
    | awk '{print $2}' | sed "s#refs/tags/${prefix}v##" \
    | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
    | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" || return 1
  [ -n "$latest" ] || return 1
  printf '%sv%s' "$prefix" "$latest"
}

inspect_image() {  # $1 image; prints "digest revision"
  skopeo inspect --override-os linux --override-arch amd64 \
    --format '{{.Digest}} {{index .Labels "org.opencontainers.image.revision"}}' \
    "docker://$1" 2>/dev/null
}

# The bundle is only the entry point: the Dashboard caches its remote at start
# up, so a new bundle is served after its own restart, not this upgrade's.
notice_dashboard_restart() {
  log "the plugin bundle changed; restart the Dashboard so it serves the new one:"
  log "  oc -n $dashboard_namespace rollout restart deploy/rhods-dashboard"
}

# The updater holds a Role in this namespace only. A plugin chart that renders
# the registration ConfigMap writes to the Dashboard's namespace instead, and
# the Role cannot: fail before an upgrade that would roll back half way.
check_plugin_scope() {  # $1 rendered manifests
  local extra
  extra="$(printf '%s\n' "$1" \
    | awk '/^[[:space:]]+namespace:[[:space:]]/ { print $2 }' \
    | sort -u | grep -vx "$namespace" || true)"
  [ -z "$extra" ] \
    || fail "the plugin chart renders objects in $extra, outside the $namespace Role; set registration.manage=false and apply the entry yourself"
}

upgrade_site_dev() {  # $1 commit, $2 chart
  local commit="$1" chart="$2" count repository values_key inspect digest revision
  local digests="" images_digest state
  local -a sets=()
  require_managed "$site_release"
  count="$(printf '%s' "$dev_images" | jq -r 'length' 2>/dev/null)" \
    || fail "DEV_IMAGES is not a JSON list"
  [ "${count:-0}" -gt 0 ] \
    || fail "dev.images is empty: the dev channel has no image to follow"
  while IFS=$'\t' read -r repository values_key; do
    inspect="$(inspect_image "$repository:dev")" || fail "cannot inspect $repository:dev"
    digest="${inspect%% *}"
    revision="${inspect#* }"
    # A poll can arrive while this commit's images are still building. Compare
    # each revision label with the commit first, or the upgrade would roll the
    # chart forward and pull whatever images the tags held a moment ago.
    [ "$revision" = "$commit" ] \
      || { log "waiting: $repository:dev is at $revision, $branch is at $commit"; return 0; }
    digests="$digests$repository@$digest "
    sets+=(
      --set "$values_key.digest=$digest"
      --set "$values_key.tag=dev"
      --set "$values_key.pullPolicy=Always"
    )
  done < <(printf '%s' "$dev_images" | jq -r '.[] | [.repository, .valuesKey] | @tsv')
  digests="${digests% }"
  images_digest="$(printf '%s' "$digests" | sha256sum | cut -d' ' -f1)"
  state="$(fleet_state "$site_release")"
  if [ "$(marker "$state" '.imagesDigest // empty')" = "$images_digest" ] \
    && same_values "$state" "$site_values_digest"; then
    log "site already at $commit ($digests)"
    return 0
  fi
  upgrade "$site_release" "$site_values" "$site_values_digest" "$chart" \
    --set "fleet.commit=$commit" \
    --set "fleet.imagesDigest=$images_digest" \
    "${sets[@]}"
}

upgrade_site_release() {
  local latest state
  latest="$(newest_tag '')" || fail "no vX.Y.Z tags found in $repo"
  state="$(fleet_state "$site_release")"
  if [ "$(marker "$state" '.release // empty')" = "$latest" ] \
    && same_values "$state" "$site_values_digest"; then
    log "site already at $latest"
    return 0
  fi
  require_managed "$site_release"
  clone_at "$latest" "$workdir/site" >/dev/null
  upgrade "$site_release" "$site_values" "$site_values_digest" "$workdir/site/deploy/chart" \
    --set "fleet.release=$latest"
}

upgrade_plugin_dev() {  # $1 chart, $2 commit
  local chart="$1" commit="$2" inspect digest rendered manifest state
  inspect="$(inspect_image "$plugin_image")" || fail "cannot inspect $plugin_image"
  digest="${inspect%% *}"
  # The plugin's dev tag moves only when the bundle changes, so its revision
  # label can trail the commit the chart comes from. Pin the digest and hash the
  # rendered manifests instead: a new bundle or a chart edit is an upgrade, a
  # site-only merge is not. The image is part of the render, so a rebuild of the
  # same commit also moves the hash.
  rendered="$(helm template "$plugin_release" "$chart" \
    --namespace "$namespace" --values "$plugin_values" \
    --set "image.digest=$digest" --set image.tag=dev --set image.pullPolicy=Always)" \
    || fail "cannot render $chart with $plugin_values"
  check_plugin_scope "$rendered"
  manifest="$(printf '%s' "$rendered" | sha256sum | cut -d' ' -f1)"
  state="$(fleet_state "$plugin_release")"
  if [ "$(marker "$state" '.manifestDigest // empty')" = "$manifest" ] \
    && same_values "$state" "$plugin_values_digest"; then
    log "plugin already at $commit ($digest)"
    return 0
  fi
  upgrade_installed "$plugin_release" "$plugin_values" "$plugin_values_digest" "$chart" \
    --set "fleet.commit=$commit" \
    --set "fleet.digest=$digest" \
    --set "fleet.manifestDigest=$manifest" \
    --set "image.digest=$digest" \
    --set image.tag=dev \
    --set image.pullPolicy=Always
  notice_dashboard_restart
}

upgrade_plugin_release() {
  local latest state chart rendered
  latest="$(newest_tag 'plugin-')" || fail "no plugin-vX.Y.Z tags found in $repo"
  state="$(fleet_state "$plugin_release")"
  if [ "$(marker "$state" '.release // empty')" = "$latest" ] \
    && same_values "$state" "$plugin_values_digest"; then
    log "plugin already at $latest"
    return 0
  fi
  clone_at "$latest" "$workdir/plugin" >/dev/null
  chart="$workdir/plugin/plugin/chart"
  # The chart selects its bundle through `appVersion`, which the release
  # workflow keeps equal to the version the tag published.
  rendered="$(helm template "$plugin_release" "$chart" \
    --namespace "$namespace" --values "$plugin_values")" \
    || fail "cannot render $chart with $plugin_values"
  check_plugin_scope "$rendered"
  upgrade_installed "$plugin_release" "$plugin_values" "$plugin_values_digest" "$chart" \
    --set "fleet.release=$latest"
  notice_dashboard_restart
}

upgrade_plugin_manual() {
  local chart="$plugin_chart_ref"
  # An air-gapped cluster mirrors the charts it applies. If the plugin's is not
  # among them, say so and leave that release alone: refusing here would block
  # the site behind a chart the operator did not bring.
  if [ -z "$chart" ]; then
    log "plugin release $plugin_release is installed but plugin.chartRef is empty; leaving it where it is"
    return 0
  fi
  if [[ "$chart" == oci://* ]]; then
    [ -n "$plugin_chart_version" ] || fail "an OCI plugin chartRef needs plugin.chartVersion"
    upgrade_installed "$plugin_release" "$plugin_values" "$plugin_values_digest" "$chart" \
      --version "$plugin_chart_version" --set "fleet.release=$plugin_chart_version"
  else
    [ -e "$chart" ] || fail "plugin chart path $chart does not exist"
    upgrade_installed "$plugin_release" "$plugin_values" "$plugin_values_digest" "$chart" \
      --set "fleet.release=${plugin_chart_version:-manual}"
  fi
  notice_dashboard_restart
}

# Read once, before a channel starts moving anything: whether this cluster has
# the plugin decides every branch below.
manage_plugin=false
if exists "$plugin_release"; then
  manage_plugin=true
  read_plugin_values
else
  log "no $plugin_release release in $namespace; only $site_release is managed"
fi

case "$channel" in
  dev)
    commit="$(clone_at "$branch" "$workdir/main")"
    upgrade_site_dev "$commit" "$workdir/main/deploy/chart"
    if [ "$manage_plugin" = true ]; then
      upgrade_plugin_dev "$workdir/main/plugin/chart" "$commit"
    fi
    ;;
  release)
    upgrade_site_release
    if [ "$manage_plugin" = true ]; then
      upgrade_plugin_release
    fi
    ;;
  manual)
    require_managed "$site_release"
    chart="${CHART_REF:-}"
    [ -n "$chart" ] \
      || fail "manual channel needs CHART_REF (a chart path or an oci:// reference)"
    if [[ "$chart" == oci://* ]]; then
      [ -n "${CHART_VERSION:-}" ] || fail "an OCI CHART_REF needs CHART_VERSION"
      upgrade "$site_release" "$site_values" "$site_values_digest" "$chart" \
        --version "$CHART_VERSION" --set "fleet.release=$CHART_VERSION"
    else
      [ -e "$chart" ] || fail "chart path $chart does not exist"
      upgrade "$site_release" "$site_values" "$site_values_digest" "$chart" \
        --set "fleet.release=${CHART_VERSION:-manual}"
    fi
    if [ "$manage_plugin" = true ]; then
      upgrade_plugin_manual
    fi
    ;;
  *)
    fail "unknown CHANNEL '$channel' (expected dev, release or manual)"
    ;;
esac

log "done"
