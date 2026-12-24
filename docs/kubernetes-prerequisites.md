# Kubernetes prerequisites

ConfigIQ installs as a site and, optionally, as a dashboard plugin. Creating a
model deployment from a result is a third, separate capability: the cluster must
be able to admit the object the deployment service renders. A default OpenShift
AI install does not always provide everything a deployment needs.

This page separates the three. It names product resources, not one cluster's
configuration; substitute your own names where a placeholder appears.

## ConfigIQ itself

| Requirement | Why | If it is missing |
| --- | --- | --- |
| A namespace and a reachable Route or Ingress | The site and the framed page load from it | The dashboard frame is blank |
| The AISimulators service (`AISIMULATORS_GATEWAY_URL`) | Sizing, prediction, memory and catalogs run there | Every sizing request reports the service unavailable; nothing falls back to a public host |
| The aimanifests service (`AIMANIFESTS_GATEWAY_URL`) | `/deploy` runs there, and the site's Download and Deploy controls depend on it | The site offers no deployment artifact and says why; it never asks the AISimulators service |
| `CONFIGIQ_EMBED_ORIGINS` with the dashboard origin | Tells the site which dashboard may frame it and drive deployment | The page sizes normally and shows no deployment control |
| OpenShift AI Dashboard with community plugin support | Loads the Module Federation remote | The plugin has nowhere to register |
| `community-plugins-config` in `redhat-ods-community-plugins` | The only registration the dashboard reads | No ConfigIQ entries appear |
| NetworkPolicy allowing TCP 8080 from the dashboard namespace to the plugin pods | The dashboard proxies `/_mf/configiq` to the plugin Service | The remote loads as a blank frame |
| A dashboard user who can list projects and create the target resource | The capability probe is a `SelfSubjectAccessReview` as that user | The Deploy control does not appear, or lists no projects |

`AICOSTINGS_GATEWAY_URL` and `HF_BASE_URL` are optional. In images built after
v0.5.2, unset means the cost and model-config features report themselves
unavailable with a reason. Images built at v0.5.2 or earlier ignore
`HF_BASE_URL` and read model config from the public Hub even when it is unset,
so a mirrored install that must not reach the internet needs a newer image. See
[air-gapped installs](kubernetes-install.md#air-gapped-installs).

The site and plugin charts are described in
[Installing ConfigIQ on Kubernetes](kubernetes-install.md) and
[plugin/chart/README.md](../plugin/chart/README.md).

## Matching recipes to approved hardware

The optional recipes service ([aimanifests](../services/aimanifests/README.md),
installed by the [plugin chart](../plugin/chart/README.md#recipes)) is a fourth,
separate capability. It runs inside the cluster and is reached only through the
Dashboard's own service proxy, as the signed-in user, so each requirement below
is something the cluster or the platform's administrator provides. Nothing here
is needed to size, to download a manifest or to create a deployment.

| Requirement | Why | If it is missing |
| --- | --- | --- |
| An approved-hardware export in a ConfigMap you own (`recipes.inputs`) | The service matches recipes only to hardware an operator approved; ConfigIQ does not scan the cluster | Matching reports itself unavailable, and the reply says the export is missing or in a format the pinned adapter does not read |
| For live review: the adapter's shared inventory, and an existing read-only reviewer account in the release namespace | Live review checks the adapted manifest against the inventory | Recipes are shown as published and none is offered for deployment; the reply says why |
| `get` and `create` on `services/proxy` in the release namespace, for the recipes Service's exact name and `:8080` (read it from `site.json` or `kubectl get svc`), for each user who may match | The Dashboard proxies the call as that user, and a POST needs `create` | The call is refused with 403 |
| A Dashboard that proxies to Services in the release namespace | The browser never reaches the service directly | The call fails at the proxy |
| A NetworkPolicy peer that matches how your network plugin presents the API server | The service admits only that traffic, because it does not authenticate callers | Calls through the proxy time out |
| The serving CRD, as for any deployment | A reviewed recipe is created like any other | As for [creating a deployment](#creating-a-deployment-from-a-result) |

The chart creates no RBAC, so the user permission and the reviewer account are
yours to grant. The reviewer account holds only read access, and its token is in
the pod only when live review is on. The NetworkPolicy ships with the OpenShift
host-network selector; change it for another network plugin. Both the proxy path
and the policy depend on the cluster, so confirm them with a restricted user
before relying on them, including that a direct call to the Service from another
pod is refused. See
[the roadmap](community-plugin/README.md) for what is verified.

The plugin relays the framed site's requests to the service, as the signed-in
user, and tells the site the service is available only when it answered that
user. The site page that uses it is a separate change.

## Creating a deployment from a result

The dialog asks the aimanifests service for an object, then posts it
through the dashboard's own `/api/k8s` proxy. The target catalog
(`GET /deploy/targets`) is the authority on what that service can render; the
cluster decides whether the object becomes Ready.

```mermaid
flowchart TB
  dialog["Deploy to OpenShift AI"] --> render["aimanifests POST /deploy"]
  render --> manifest["Rendered LLMInferenceService"]
  manifest --> proxy["Dashboard /api/k8s<br/>signed-in user"]
  proxy --> controller["KServe / LLMInferenceService controller"]
  controller --> gateway["Gateway + AuthPolicy"]
  controller --> workers["LeaderWorkerSet<br/>Wide EP only"]
  controller --> runtime["Confidential RuntimeClass<br/>confidential only"]
  controller --> gpu["GPU device plugin<br/>and node labels"]
```

| Requirement | Applies to | What a missing piece looks like |
| --- | --- | --- |
| `serving.kserve.io/v1alpha2` `LLMInferenceService` | Every cluster deployment | Discovery in the capability probe fails; the target is unavailable, or the dialog cannot list projects |
| A serving Gateway that the platform's `inferenceservice-config` names | Every cluster deployment that publishes a URL | The resource stays not Ready with a gateway precondition condition |
| Red Hat Connectivity Link (`AuthPolicy`) | Platforms where KServe requires it before creating an HTTPRoute | The controller refuses to create or keep the route; the deployment never becomes reachable |
| A GPU device plugin and matching node labels | Any GPU-backed replica | The pod is unschedulable; node labels are an assumption you enter, not something ConfigIQ discovers |
| LeaderWorkerSet | Wide expert-parallel or multi-node layouts only | That layout's dependency condition is false; a single-node layout is unaffected |
| A confidential-containers `RuntimeClass` | Confidential deployments only | The confidential dependency condition is false; ordinary serving is unaffected |
| A serving image compatible with the evaluated engine version | Any explicit image or platform default | The review warns that the runtime version is not proven to match; nothing reconciles it for you |

Check the platform before blaming the plugin:

```bash
# The target the deployment service offers.
curl -s "$AIMANIFESTS_GATEWAY_URL/deploy/targets" | jq '.targets[] | {id, available, unavailable_reason}'

# The serving CRD and the user-facing API the dashboard proxies to.
kubectl api-resources | grep -i llminferenceservice
kubectl get crd | grep -i authpolicy

# The Gateway the platform configuration names, and the controller conditions.
kubectl get configmap inferenceservice-config -A -o yaml | grep -A3 kserveIngressGateway
kubectl -n openshift-ingress get gateway
kubectl get datasciencecluster -o yaml | grep -A20 'status:'
```

The names in the last block are the usual OpenShift AI ones; read your
platform's configuration rather than assuming them.

### Gateway hostnames

Do not give a serving Gateway a listener hostname under the cluster's `*.apps`
wildcard. The gateway controller republishes DNS for that hostname and can take
the cluster's own routes with it. Use a dedicated subdomain for inference and
leave the ingress wildcard alone.

### Permissions

The browser never widens permissions. With the signed-in user's credentials the
plugin performs:

- discovery of `serving.kserve.io/v1alpha2`,
- a list of the user's projects,
- `create` and `get` access reviews for `llminferenceservices` in each project,
- a `dryRun=All&fieldValidation=Strict` create during review,
- the create itself after acknowledgement,
- a `get` of the created object for status.

A denied review hides the project or the whole control. The Kubernetes API
server performs the final authorization and admission check.

## Engine and image drift

A result is evaluated against a serving backend version. The cluster's serving
template, or an image you type into the dialog, can be a different build. The
review states that the runtime version is unknown or different; it does not
silently relabel the result or refuse an image you explicitly chose. Verify the
image before creating, and re-run the sizing against that runtime if the
difference matters.

Leaving the image empty deploys whatever the platform template selects. That is
convenient, but it is also the case where the evaluated and deployed versions
are least likely to match.

## What ConfigIQ will not do

- It will not install a Gateway, an operator, a CRD, a RuntimeClass or a device
  plugin. Those are platform responsibilities.
- It will not substitute a different deployment target or simulator when one is
  unavailable.
- It will not fabricate memory, topology, transfer or performance values to make
  a deployment look complete.
- It will not create a resource without a reviewed object and an explicit
  acknowledgement, and it will not patch or retry a create.

If the target is unavailable, the dialog says why. If the object is refused, the
dialog shows the service's refusal. If the resource is admitted but never Ready,
the remaining cause is in the cluster: conditions, scheduling, image pull or
gateway configuration.
