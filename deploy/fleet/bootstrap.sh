#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Bring one OpenShift AI cluster under the ConfigIQ fleet updater, or put it
# back the way this script left it. Run it as a cluster administrator, against
# the cluster your kubeconfig points at; see deploy/fleet/README.md.
#
# It does the one-time work the updater is deliberately not allowed to do,
# because that work touches namespaces its Role does not cover:
#
#   1. checks the Dashboard is there (or, with --enable-dashboard, turns it on);
#   2. creates the community plugin namespace and merges ConfigIQ's key into
#      `community-plugins-config`, without replacing anyone else's;
#   3. lets the Dashboard reach the plugin, when the Dashboard's egress is
#      restricted;
#   4. creates the values ConfigMaps, installs the updater, and lets it restart
#      the Dashboard;
#   5. lets the updater install the site, then installs the plugin once (the
#      updater only keeps a plugin current, it never creates one).
#
# Everything after that is the updater's: the site, the plugin, the Dashboard
# restart and the updater itself move with each release. Running this again is
# safe and changes only what differs.
#
# Nothing in this file names a cluster. The values that do — the site's host
# and the Dashboard origin it trusts — are files you pass in.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bootstrap.sh --site-values FILE --site-url URL [options]

Required:
  --site-values FILE      values for deploy/chart (route.host, site.embedOrigins)
  --site-url URL          the site's exact HTTPS origin, no path or trailing slash

Options:
  --plugin-values FILE    values for plugin/chart; default is the site URL and
                          registration.manage=false
  --channel NAME          release (default) or dev
  --namespace NAME        where ConfigIQ lives (default configiq)
  --site-ref TAG          chart tag for the updater and site (default: newest vX.Y.Z)
  --plugin-ref TAG        chart tag for the plugin (default: newest plugin-vX.Y.Z)
  --enable-dashboard      set the DataScienceCluster's dashboard to Managed when
                          the Dashboard is not deployed, and wait for it
  --no-restart-rbac       do not let the updater restart the Dashboard
  --no-self-upgrade       do not let the updater upgrade itself
  --dry-run               print what would change and change nothing
  -h, --help              this text

Environment:
  KUBECTL    the client to use (default: oc, else kubectl)
  REPO       the repository the charts come from
             (default https://github.com/redhat-performance/configiq)
EOF
}

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

site_values=""
site_url=""
plugin_values=""
channel="release"
namespace="configiq"
site_ref=""
plugin_ref=""
enable_dashboard=false
restart_rbac=true
self_upgrade=true
dry_run=false
repo="${REPO:-https://github.com/redhat-performance/configiq}"

while [ $# -gt 0 ]; do
  case "$1" in
    --site-values) site_values="${2:?--site-values needs a file}"; shift 2 ;;
    --site-url) site_url="${2:?--site-url needs a URL}"; shift 2 ;;
    --plugin-values) plugin_values="${2:?--plugin-values needs a file}"; shift 2 ;;
    --channel) channel="${2:?--channel needs a name}"; shift 2 ;;
    --namespace) namespace="${2:?--namespace needs a name}"; shift 2 ;;
    --site-ref) site_ref="${2:?--site-ref needs a tag}"; shift 2 ;;
    --plugin-ref) plugin_ref="${2:?--plugin-ref needs a tag}"; shift 2 ;;
    --enable-dashboard) enable_dashboard=true; shift ;;
    --no-restart-rbac) restart_rbac=false; shift ;;
    --no-self-upgrade) self_upgrade=false; shift ;;
    --dry-run) dry_run=true; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; fail "unknown option $1" ;;
  esac
done

[ -n "$site_values" ] && [ -n "$site_url" ] || { usage >&2; fail "--site-values and --site-url are required"; }
[ -r "$site_values" ] || fail "cannot read $site_values"
[ -z "$plugin_values" ] || [ -r "$plugin_values" ] || fail "cannot read $plugin_values"
case "$channel" in release | dev) ;; *) fail "--channel must be release or dev" ;; esac
[[ "$site_url" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]] \
  || fail "--site-url must be an exact lowercase HTTPS origin, with no path or trailing slash"
[[ "$site_url" != *:443 ]] \
  || fail "--site-url must not state the default port :443; the browser drops it from the origin"

if [ -n "${KUBECTL:-}" ]; then k="$KUBECTL"
elif command -v oc >/dev/null; then k=oc
elif command -v kubectl >/dev/null; then k=kubectl
else fail "neither oc nor kubectl is installed"; fi
for tool in helm git jq; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

dashboard_namespace="redhat-ods-applications"
plugins_namespace="redhat-ods-community-plugins"
plugins_configmap="community-plugins-config"
fleet_release="configiq-fleet"
plugin_release="configiq-plugin"
restarted=false

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

# Every command that changes the cluster goes through here, so --dry-run is
# the same script with the changes turned into text.
mutate() {
  if [ "$dry_run" = true ]; then
    printf '+ %s\n' "$*"
  else
    "$@"
  fi
}

apply() {  # reads a manifest on stdin
  if [ "$dry_run" = true ]; then
    printf '+ %s apply -f - <<EOF\n' "$k"
    cat
    printf 'EOF\n'
  else
    "$k" apply -f -
  fi
}

newest_tag() {  # $1 prefix: empty for the site, `plugin-` for the plugin
  local prefix="$1" latest
  latest="$(git ls-remote --tags --refs "$repo" "${prefix}v*" \
    | awk '{print $2}' | sed "s#refs/tags/${prefix}v##" \
    | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
    | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" || true
  [ -n "$latest" ] || fail "no ${prefix}vX.Y.Z tags found in $repo"
  printf '%sv%s' "$prefix" "$latest"
}

# --- preflight -------------------------------------------------------------

log "cluster: $("$k" whoami --show-server 2>/dev/null || "$k" config view --minify -o 'jsonpath={.clusters[0].cluster.server}')"
"$k" get ns "$dashboard_namespace" >/dev/null 2>&1 \
  || fail "no $dashboard_namespace namespace: OpenShift AI is not installed on this cluster"

[ -n "$site_ref" ] || site_ref="$(newest_tag '')"
[ -n "$plugin_ref" ] || plugin_ref="$(newest_tag 'plugin-')"
log "charts: updater and site $site_ref, plugin $plugin_ref"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$site_ref" "$repo" "$workdir/site"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$plugin_ref" "$repo" "$workdir/plugin"

# --- the plugin's values ---------------------------------------------------
# The plugin values live in a ConfigMap so the updater reads the same file on
# every run. A rerun without --plugin-values keeps whatever that ConfigMap
# already holds, and a hand-installed release seeds it from the release's own
# values, so nothing an operator set is replaced by this script's default.
plugin_values_configmap="configiq-plugin-values"
plugin_values_key="values.yaml"
write_plugin_values=false
if [ -n "$plugin_values" ]; then
  cp "$plugin_values" "$workdir/plugin-values.yaml"
  write_plugin_values=true
elif existing="$("$k" -n "$namespace" get configmap "$plugin_values_configmap" -o json 2>/dev/null)"; then
  printf '%s' "$existing" | jq -er --arg key "$plugin_values_key" '.data[$key]' \
    > "$workdir/plugin-values.yaml" \
    || fail "$plugin_values_configmap has no $plugin_values_key; pass --plugin-values to replace it"
  log "keeping the existing $plugin_values_configmap; pass --plugin-values to change it"
elif helm status "$plugin_release" --namespace "$namespace" >/dev/null 2>&1; then
  helm get values "$plugin_release" --namespace "$namespace" --output json 2>/dev/null \
    | jq 'del(.fleet) | if has("image") then .image |= del(.digest, .tag, .pullPolicy) else . end' \
    > "$workdir/plugin-values.yaml" \
    || fail "cannot read the values of $plugin_release"
  write_plugin_values=true
  log "seeding $plugin_values_configmap from the existing $plugin_release release"
else
  cat > "$workdir/plugin-values.yaml" <<EOF
siteUrl: $site_url
registration:
  manage: false
EOF
  write_plugin_values=true
fi

# Render through the chart before touching the cluster: this checks every
# effective value (not a spelling of one) and finds the Service port the
# Dashboard's registration must name.
plugin_chart="$workdir/plugin/plugin/chart"
plugin_render="$(helm template "$plugin_release" "$plugin_chart" \
  --namespace "$namespace" --values "$workdir/plugin-values.yaml")" \
  || fail "the plugin chart failed to render with the plugin values"
extra_namespace="$(printf '%s\n' "$plugin_render" \
  | awk '/^[[:space:]]+namespace:[[:space:]]/ { print $2 }' \
  | sort -u | grep -vx "$namespace" || true)"
[ -z "$extra_namespace" ] \
  || fail "the plugin values must not render objects outside $namespace (set registration.manage=false); found $extra_namespace"
plugin_port="$(helm template "$plugin_release" "$plugin_chart" \
  --namespace "$namespace" --values "$workdir/plugin-values.yaml" \
  --show-only templates/service.yaml \
  | awk '/^[[:space:]]+port:/ { print $2; exit }')"
case "$plugin_port" in
  '' | *[!0-9]*) fail "cannot read the plugin Service port from the plugin chart" ;;
esac
[ "$plugin_port" -ge 1 ] && [ "$plugin_port" -le 65535 ] \
  || fail "the plugin Service port $plugin_port is not a TCP port"

# --- the Dashboard ---------------------------------------------------------

dashboard_present() {
  "$k" -n "$dashboard_namespace" get deployment rhods-dashboard >/dev/null 2>&1
}

if dashboard_present; then
  log "the Dashboard is deployed"
elif [ "$enable_dashboard" = true ]; then
  dsc="$("$k" get datasciencecluster -o name | head -n 1)"
  [ -n "$dsc" ] || fail "no DataScienceCluster to enable the Dashboard in"
  # RHOAI 3.6 moved the Dashboard under `standard`. Older releases have another
  # shape, and patching a field the CRD does not know would be silently dropped.
  "$k" get crd datascienceclusters.datasciencecluster.opendatahub.io -o json \
    | jq -e '[.spec.versions[].schema.openAPIV3Schema.properties.spec.properties.components.properties.dashboard.properties.standard] | any(. != null)' \
      >/dev/null \
    || fail "this OpenShift AI release has no components.dashboard.standard; enable the Dashboard by hand"
  log "enabling the Dashboard in $dsc"
  mutate "$k" patch "$dsc" --type merge \
    --patch '{"spec":{"components":{"dashboard":{"standard":{"managementState":"Managed"}}}}}'
  if [ "$dry_run" != true ]; then
    for _ in $(seq 1 90); do
      dashboard_present && break
      sleep 10
    done
    dashboard_present || fail "the Dashboard did not appear within 15 minutes"
    "$k" -n "$dashboard_namespace" rollout status deployment/rhods-dashboard --timeout=10m
  fi
else
  fail "the Dashboard is not deployed in $dashboard_namespace; rerun with --enable-dashboard, or enable it in the DataScienceCluster"
fi

# --- registration ----------------------------------------------------------
# The Dashboard reads one ConfigMap for community plugins. The key is merged in,
# never the whole object replaced: other plugins keep their entries.

registration="$(jq -nc --arg ns "$namespace" --argjson port "$plugin_port" '{
  backend: {authorize: false, remoteEntry: "/remoteEntry.js", tls: false,
            service: {name: "configiq-plugin", namespace: $ns, port: $port}}}')"

if ! "$k" get ns "$plugins_namespace" >/dev/null 2>&1; then
  log "creating $plugins_namespace"
  mutate "$k" create namespace "$plugins_namespace"
fi

current="$("$k" -n "$plugins_namespace" get configmap "$plugins_configmap" -o json 2>/dev/null || true)"
if [ -z "$current" ]; then
  log "creating $plugins_configmap with the configiq entry"
  mutate "$k" -n "$plugins_namespace" create configmap "$plugins_configmap" \
    --from-literal="configiq=$registration"
  restarted=pending
else
  have="$(printf '%s' "$current" | jq -r '.data.configiq // empty')"
  if [ -z "$have" ]; then
    log "adding the configiq entry to $plugins_configmap"
    mutate "$k" -n "$plugins_namespace" patch configmap "$plugins_configmap" --type merge \
      --patch "$(jq -nc --arg v "$registration" '{data: {configiq: $v}}')"
    restarted=pending
  elif [ "$(printf '%s' "$have" | jq -cS .)" = "$(printf '%s' "$registration" | jq -cS .)" ]; then
    log "the configiq entry is already registered"
  else
    log "WARNING: $plugins_configmap already has a different configiq entry; leaving it (it may carry proxies this script does not know)"
  fi
fi

# --- the Dashboard may need to reach the plugin ------------------------------
# A NetworkPolicy that restricts the Dashboard's egress would block the plugin
# Service, and the frame loads blank. A policy that allows it is only added
# where egress is already restricted: adding one where it is not would restrict
# everything else the Dashboard calls.

dashboard_labels="$("$k" -n "$dashboard_namespace" get deployment rhods-dashboard \
  -o json 2>/dev/null | jq -c '.spec.template.metadata.labels // {}' || true)"
[ -n "$dashboard_labels" ] || dashboard_labels='{}'
restricted="$("$k" -n "$dashboard_namespace" get networkpolicy -o json 2>/dev/null \
  | jq --argjson labels "$dashboard_labels" '
    def selector_matches($labels):
      ((.matchLabels // {}) | to_entries | all(.value == $labels[.key]))
      and ((.matchExpressions // []) | all(
        . as $e
        | $e.key as $key
        | if $e.operator == "In" then
            ($labels | has($key)) and (($e.values // []) | index($labels[$key]) != null)
          elif $e.operator == "NotIn" then
            (($labels | has($key)) | not) or (($e.values // []) | index($labels[$key]) == null)
          elif $e.operator == "Exists" then
            ($labels | has($key))
          elif $e.operator == "DoesNotExist" then
            (($labels | has($key)) | not)
          else false end));
    [.items[]
      | select(.metadata.name != "configiq-dashboard-plugin-egress")
      | select(((.spec.policyTypes // []) | index("Egress")) or (.spec.egress != null))
      | select((.spec.podSelector // {}) | selector_matches($labels))] | length' \
  || echo 0)"
if [ "${restricted:-0}" -gt 0 ]; then
  log "the Dashboard's egress is restricted by $restricted policies; allowing it to reach the plugin"
  apply <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: configiq-dashboard-plugin-egress
  namespace: $dashboard_namespace
spec:
  podSelector:
    matchLabels:
      app: rhods-dashboard
      deployment: rhods-dashboard
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: $namespace
          podSelector:
            matchLabels:
              app.kubernetes.io/name: configiq-plugin
      ports:
        - protocol: TCP
          port: 8080
EOF
else
  if "$k" -n "$dashboard_namespace" get networkpolicy configiq-dashboard-plugin-egress >/dev/null 2>&1; then
    log "the Dashboard's egress is no longer restricted; removing configiq-dashboard-plugin-egress"
    mutate "$k" -n "$dashboard_namespace" delete networkpolicy configiq-dashboard-plugin-egress
  else
    log "the Dashboard's egress is not restricted; no NetworkPolicy needed"
  fi
fi

# --- values and the updater ------------------------------------------------

if ! "$k" get ns "$namespace" >/dev/null 2>&1; then
  mutate "$k" create namespace "$namespace"
fi

configmap() {  # $1 name, $2 file
  if [ "$dry_run" = true ]; then
    printf '+ %s -n %s create configmap %s --from-file=values.yaml=%s (apply)\n' "$k" "$namespace" "$1" "$2"
  else
    "$k" -n "$namespace" create configmap "$1" --from-file="values.yaml=$2" \
      --dry-run=client -o yaml | "$k" apply -f -
  fi
}
configmap configiq-values "$site_values"
if [ "$write_plugin_values" = true ]; then
  configmap configiq-plugin-values "$workdir/plugin-values.yaml"
fi

if [ "$restart_rbac" = true ]; then
  # The updater's own Role covers this namespace only. Restarting the Dashboard
  # is one patch on one Deployment, granted here by name and nowhere else.
  apply <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: $fleet_release-dashboard-restart
  namespace: $dashboard_namespace
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    resourceNames: ["rhods-dashboard"]
    verbs: ["get", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: $fleet_release-dashboard-restart
  namespace: $dashboard_namespace
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: $fleet_release-dashboard-restart
subjects:
  - kind: ServiceAccount
    name: $fleet_release
    namespace: $namespace
EOF
fi

log "installing the updater ($channel channel)"
fleet_args=(
  --namespace "$namespace"
  --set "fullnameOverride=$fleet_release"
  --set valuesConfigMap=configiq-values
  --set plugin.valuesConfigMap=configiq-plugin-values
  --set "channel=$channel"
  --set "plugin.restartDashboard=$restart_rbac"
  --set-string "git.repository=$repo"
)
[ "$self_upgrade" = true ] && [ "$channel" = release ] \
  && fleet_args+=(--set selfUpgrade.enabled=true)
# Helm 4 applies server-side and refuses a field somebody else edited by hand.
# This script is what owns the updater's release, so it takes those fields back.
# A release that was first installed client-side cannot be forced, and says so;
# it has no server-side field owners to conflict with, so it goes without.
install_updater() {
  local out
  if [ "$dry_run" = true ]; then
    printf '+ helm upgrade --install %s %s/deploy/fleet %s --history-max 10 --wait\n' \
      "$fleet_release" "$workdir/site" "${fleet_args[*]}"
    return 0
  fi
  if grep -q -- '--force-conflicts' <<<"$(helm upgrade --help 2>&1)"; then
    if out="$(helm upgrade --install "$fleet_release" "$workdir/site/deploy/fleet" "${fleet_args[@]}" \
      --history-max 10 --wait --force-conflicts 2>&1)"; then
      printf '%s\n' "$out"
      return 0
    fi
    case "$out" in
      *"serverSideApply disabled"*) ;;
      *) printf '%s\n' "$out" >&2; fail "cannot install the updater" ;;
    esac
  fi
  helm upgrade --install "$fleet_release" "$workdir/site/deploy/fleet" "${fleet_args[@]}" \
    --history-max 10 --wait
}
install_updater

run_updater() {  # one run of the CronJob now, and its log
  local job
  job="$fleet_release-bootstrap-$(date +%s)"
  mutate "$k" -n "$namespace" create job --from="cronjob/$fleet_release" "$job"
  [ "$dry_run" = true ] && return 0
  "$k" -n "$namespace" wait --for=condition=complete "job/$job" --timeout=20m \
    || { "$k" -n "$namespace" logs "job/$job" || true; fail "the updater run $job did not complete"; }
  "$k" -n "$namespace" logs "job/$job"
}

dashboard_generation() {
  "$k" -n "$dashboard_namespace" get deployment rhods-dashboard -o json 2>/dev/null \
    | jq -r '.metadata.generation // empty' || true
}
dashboard_generation_before="$(dashboard_generation)"
log "letting the updater install the site"
run_updater

# --- the plugin ---------------------------------------------------------------

if helm status "$plugin_release" --namespace "$namespace" >/dev/null 2>&1; then
  log "the plugin release exists; the updater keeps it current"
else
  log "installing the plugin ($plugin_ref)"
  mutate helm upgrade --install "$plugin_release" "$workdir/plugin/plugin/chart" \
    --namespace "$namespace" --values "$workdir/plugin-values.yaml" --history-max 10 --wait
  restarted=pending
  log "letting the updater take the plugin over"
  run_updater
fi

# --- the Dashboard reads its registration at start-up -------------------------

if [ "$restarted" = pending ]; then
  # The updater restarts the Dashboard only when the plugin release revision
  # changes. Detect whether its run changed the Deployment, rather than
  # trusting the plugin-revision annotation, which may already match from an
  # earlier run while this one wrote a new registration.
  dashboard_generation_after="$(dashboard_generation)"
  updater_restarted=false
  if [ -n "$dashboard_generation_before" ] && [ -n "$dashboard_generation_after" ] \
    && [ "$dashboard_generation_before" != "$dashboard_generation_after" ]; then
    updater_restarted=true
  fi
  if [ "$updater_restarted" = true ]; then
    log "the updater restarted the Dashboard"
  else
    log "restarting the Dashboard so it loads the current registration and plugin"
    mutate "$k" -n "$dashboard_namespace" rollout restart deployment/rhods-dashboard
    [ "$dry_run" = true ] || "$k" -n "$dashboard_namespace" rollout status deployment/rhods-dashboard --timeout=10m
  fi
fi

# --- check what it says about itself ------------------------------------------

if [ "$dry_run" != true ]; then
  # Many lab clusters serve a certificate the client does not trust, so the
  # answers are read without verification; what the certificate is, is reported
  # beside them because a browser has to trust it too for the Dashboard to frame
  # the site.
  log "checking $site_url"
  for path in /api/version /api/integration; do
    printf '%s: ' "$path"
    curl -fsSk --max-time 20 "$site_url$path" || printf 'unreachable'
    printf '\n'
  done
  health_rc=0
  curl -fsS --max-time 20 -o /dev/null "$site_url/api/health" 2>/dev/null || health_rc=$?
  if [ "$health_rc" -eq 0 ]; then
    log "the site's certificate is trusted by this client"
  elif [ "$health_rc" -eq 60 ] || [ "$health_rc" -eq 51 ]; then
    log "NOTE: this client does not trust the site's certificate; a browser must trust it as well (or the cluster's ingress CA) before the Dashboard can frame the site"
  else
    log "NOTE: /api/health did not answer cleanly (curl exit $health_rc); whether this client trusts the site's certificate was not checked"
  fi
fi
log "done"
