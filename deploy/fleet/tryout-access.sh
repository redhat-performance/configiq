#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Give people a shared, limited login for trying ConfigIQ in the Dashboard.
# Run it as a cluster administrator against the cluster your kubeconfig points
# at; see deploy/fleet/README.md. It is separate from bootstrap.sh because it
# changes who can sign in, and because the password never belongs in a file in
# a repository.
#
# It adds, and changes nothing that exists:
#
#   * a second HTPasswd identity provider, `configiq-tryout`, with its own
#     secret, so any provider the cluster already has keeps working;
#   * a group, `configiq-users`, holding that one user;
#   * a sandbox project where the group may edit, and nowhere else;
#   * a ClusterResourceQuota keyed on who requested a project, which holds the
#     account to no NVIDIA GPUs (`nvidia.com/gpu`) or DRA resource claims, and a
#     small CPU and memory budget in every project it has, including the ones
#     OpenShift lets any signed-in user create. A shared login on a cluster
#     whose GPUs other people need is otherwise a way to take them. A cluster
#     exposing another accelerator (such as MIG slices) needs its resource names
#     added to the quota below.
#
# Running it again reapplies the same objects, which is also how the password is
# changed: pass a file with the new hash.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: tryout-access.sh --htpasswd-file FILE [options]

  --htpasswd-file FILE   one htpasswd line for the user (htpasswd -nB USER, then type the password)
  --user NAME            the account's name (default configiq); the file must
                         contain a line for this user
  --project NAME         the sandbox project (default configiq-sandbox)
  --group NAME           the group the permissions are given to (default configiq-users)
  --dry-run              print what would change and change nothing
  -h, --help             this text

Environment:
  KUBECTL    the client to use (default: oc, else kubectl)
EOF
}

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

htpasswd_file=""
user="configiq"
project="configiq-sandbox"
group="configiq-users"
dry_run=false
provider="configiq-tryout"
secret="htpasswd-configiq-tryout"
marker_label="configiq.io/tryout-access"

while [ $# -gt 0 ]; do
  case "$1" in
    --htpasswd-file) htpasswd_file="${2:?--htpasswd-file needs a file}"; shift 2 ;;
    --user) user="${2:?--user needs a name}"; shift 2 ;;
    --project) project="${2:?--project needs a name}"; shift 2 ;;
    --group) group="${2:?--group needs a name}"; shift 2 ;;
    --dry-run) dry_run=true; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; fail "unknown option $1" ;;
  esac
done

[ -n "$htpasswd_file" ] || { usage >&2; fail "--htpasswd-file is required"; }
[ -r "$htpasswd_file" ] || fail "cannot read $htpasswd_file"
[ "$(grep -c . "$htpasswd_file")" = 1 ] || fail "$htpasswd_file must hold exactly one line"
grep -q "^$user:" "$htpasswd_file" || fail "$htpasswd_file has no line for $user"
case "$(cat "$htpasswd_file")" in
  "$user":'$'* | "$user":'{SHA}'*) ;;
  *) fail "the line for $user does not look like a password hash; make it with htpasswd -nB, not by hand" ;;
esac

if [ -n "${KUBECTL:-}" ]; then k="$KUBECTL"
elif command -v oc >/dev/null; then k=oc
elif command -v kubectl >/dev/null; then k=kubectl
else fail "neither oc nor kubectl is installed"; fi
command -v jq >/dev/null || fail "jq is not installed"

apply() {
  if [ "$dry_run" = true ]; then
    printf '+ %s apply -f - <<EOF\n' "$k"; cat; printf 'EOF\n'
  else
    "$k" apply -f -
  fi
}

fetch_existing() {  # $1 description; rest: kubectl get args; prints JSON, returns 1 if absent
  local what="$1" out
  shift
  if out="$("$k" "$@" -o json 2>&1)"; then
    printf '%s' "$out"
    return 0
  fi
  case "$out" in
    *NotFound* | *"not found"*) return 1 ;;
  esac
  fail "cannot read $what: $out"
}

owned() {  # $1 JSON object
  [ "$(printf '%s' "$1" | jq -r --arg label "$marker_label" '.metadata.labels[$label] // empty')" = "true" ]
}

check_collision() {  # $1 description, rest: kubectl get args
  local what="$1" obj
  shift
  if obj="$(fetch_existing "$what" "$@")"; then
    owned "$obj" \
      || fail "existing $what is not managed by tryout-access; refusing to change it"
  fi
}

oauth_has_provider() {  # $1 OAuth cluster JSON
  printf '%s' "$1" | jq -e --arg name "$provider" \
    '(.spec.identityProviders // []) | any(.name == $name)' >/dev/null
}

provider_is_ours() {  # $1 OAuth cluster JSON; the provider must be the HTPasswd one we manage
  printf '%s' "$1" | jq -e --arg name "$provider" --arg secret "$secret" '
    (.spec.identityProviders // []) | any(.name == $name and .type == "HTPasswd"
      and .mappingMethod == "claim" and .htpasswd.fileData.name == $secret)' >/dev/null
}

log "cluster: $("$k" whoami --show-server 2>/dev/null || true)"
oauth="$("$k" get oauth cluster -o json)" || fail "cannot read the cluster OAuth configuration"
"$k" get crd clusterresourcequotas.quota.openshift.io >/dev/null 2>&1 \
  || fail "this cluster has no ClusterResourceQuota, so the account could not be held to a budget"

# Refuse collisions with objects this script does not manage before writing
# anything, so a password change or a rerun never rewrites someone else's group,
# namespace, binding, quota or secret.
check_collision "group $group" get group "$group"
check_collision "namespace $project" get namespace "$project"
check_collision "rolebinding $project/$group-edit" -n "$project" get rolebinding "$group-edit"
check_collision "clusterresourcequota $group" get clusterresourcequota "$group"
check_collision "secret openshift-config/$secret" -n openshift-config get secret "$secret"
if oauth_has_provider "$oauth"; then
  provider_is_ours "$oauth" \
    || fail "the $provider identity provider exists but is not the HTPasswd provider for $secret; refusing to change it"
fi

log "storing the password hash in openshift-config/$secret"
if [ "$dry_run" = true ]; then
  printf '+ %s -n openshift-config apply -f - (secret %s)\n' "$k" "$secret"
else
  secret_manifest="$("$k" -n openshift-config create secret generic "$secret" \
    --from-file="htpasswd=$htpasswd_file" --dry-run=client -o json \
    | jq --arg label "$marker_label" '.metadata.labels = ((.metadata.labels // {}) + {($label): "true"})')" \
    || fail "cannot build the $secret manifest"
  printf '%s' "$secret_manifest" | "$k" apply -f -
fi

if oauth_has_provider "$oauth"; then
  log "the $provider identity provider is already configured"
else
  log "adding the $provider identity provider (the login service restarts briefly)"
  attempt=0
  while :; do
    attempt=$((attempt + 1))
    oauth="$("$k" get oauth cluster -o json)" || fail "cannot read the cluster OAuth configuration"
    if oauth_has_provider "$oauth"; then
      provider_is_ours "$oauth" \
        || fail "the $provider identity provider exists but is not the HTPasswd provider for $secret; refusing to change it"
      log "the $provider identity provider is already configured"
      break
    fi
    patch="$(printf '%s' "$oauth" | jq -c --arg name "$provider" --arg secret "$secret" '
      {metadata: {resourceVersion: .metadata.resourceVersion},
       spec: {identityProviders: ((.spec.identityProviders // []) + [{
         name: $name, mappingMethod: "claim", type: "HTPasswd",
         htpasswd: {fileData: {name: $secret}}}])}}')" \
      || fail "cannot build the $provider identity provider patch"
    if [ "$dry_run" = true ]; then
      printf '+ %s patch oauth cluster --type merge --patch %s\n' "$k" "$patch"
      break
    fi
    if out="$("$k" patch oauth cluster --type merge --patch "$patch" 2>&1)"; then
      printf '%s\n' "$out"
      break
    fi
    case "$out" in
      *Conflict* | *"the object has been modified"* | *"please apply your changes to the latest version"*)
        [ "$attempt" -lt 5 ] || fail "cannot add the $provider identity provider after $attempt conflicts: $out"
        sleep 1
        ;;
      *) printf '%s\n' "$out" >&2; fail "cannot add the $provider identity provider" ;;
    esac
  done
fi

log "creating the $group group and the $project sandbox"
apply <<EOF
apiVersion: user.openshift.io/v1
kind: Group
metadata:
  name: $group
  labels:
    ${marker_label}: "true"
users:
  - $user
---
apiVersion: v1
kind: Namespace
metadata:
  name: $project
  annotations:
    openshift.io/display-name: ConfigIQ sandbox
    openshift.io/requester: $user
  labels:
    ${marker_label}: "true"
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: $group-edit
  namespace: $project
  labels:
    ${marker_label}: "true"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: edit
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: Group
    name: $group
---
apiVersion: quota.openshift.io/v1
kind: ClusterResourceQuota
metadata:
  name: $group
  labels:
    ${marker_label}: "true"
spec:
  selector:
    annotations:
      openshift.io/requester: $user
  quota:
    hard:
      requests.nvidia.com/gpu: "0"
      limits.nvidia.com/gpu: "0"
      count/resourceclaims.resource.k8s.io: "0"
      requests.cpu: "16"
      requests.memory: 64Gi
      pods: "40"
EOF

log "done: sign in as $user with the $provider provider"
