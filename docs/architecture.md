# Architecture

## Runtime shapes

ConfigIQ is one Next.js application and a small set of Python services. The same
images can be reached in three ways:

| Shape | Served by | Deployment guide |
| --- | --- | --- |
| Public site | Podman containers on hosts behind nginx; `.dev` follows `:dev`, `.io` follows `:latest` | [Release process](RELEASE_PROCESS.md) |
| Standalone Kubernetes | `deploy/chart` creates the site, its Route and the AISimulators service | [Installing on Kubernetes](kubernetes-install.md) |
| OpenShift AI dashboard | The same site chart, plus `plugin/chart` registering a Module Federation remote | [Community plugin](community-plugin.md) |

```mermaid
flowchart LR
  subgraph site["Site pod or host"]
    next["Next.js App Router<br/>pages + /api routes"]
  end
  browser["Browser"] --> next
  next -- "server-side" --> aisi["AISimulators REST"]
  next -- "server-side" --> cost["aicostings REST"]
  next -- "optional" --> hf["Model config source"]

  subgraph embed["Embedded shape"]
    dash["Dashboard console"] -- "community plugin" --> iframe["ConfigIQ iframe"]
    iframe -- "HTTPS Route" --> next
    iframe -. "postMessage" .-> dash
    dash -- "/api/k8s<br/>signed-in user" --> k8s["Kubernetes API"]
  end
```

The site is anonymous in every shape. It holds no token and mounts no service
account. Only the framing dashboard acts on a cluster, and only with the current
user's credentials.

## Application structure

```text
Browser
  |
  v
Next.js App Router
  |-- pages and interactive components
  |-- same-origin /api route handlers
  |     |-- AISimulators proxy and response adapters
  |     |-- aicostings proxies
  |     |-- model config lookup (configured source)
  |     `-- application metrics, capabilities, integration and health
  |
  `--> AISimulators REST service
       `-- aisimulate SDK: sizing, performance, memory and deploy rendering
```

nginx terminates TLS on the public hosts and forwards to the Next.js container.
On Kubernetes, a Route (or an Ingress you supply) does the same. GPU
recommendations and memory estimation run in AISimulators; pricing comes from
aicostings. The Next.js API routes are the only place that knows the service
URLs, and they make those calls server-side.

## Dashboard embedding

A dashboard does not run a second copy of the site. It loads a static bundle
that frames the site and speaks a versioned `postMessage` channel:

| Part | Location | Role |
| --- | --- | --- |
| Protocol | `shared/embed-protocol/` | Message schemas, origin rule, review and operation schemas |
| Site side | `lib/embed/`, `components/embed/` | Read `/api/integration`, probe the parent, pin the reply, hide or restore chrome, move links |
| Dashboard side | `plugin/` | Navigation entries, iframe, adapter, `/api/k8s` operations |
| Deployment UI | `components/deploy/` | Review dialog and the standalone artifact button |
| Charts | `deploy/chart/`, `plugin/chart/` | Site and plugin workloads, Route and registration |

The import direction is the design constraint: shipped site code imports nothing
from `plugin/`, and the plugin imports only `shared/`. (The site's embed tests
import the adapter deliberately, to prove the seam without a dashboard.) The
contract therefore lives outside both, and a protocol type change breaks both in
one compile.

The channel grants no cluster authority. The capability reply says whether the
signed-in user may create a target resource; the object to create comes from the
AISimulators deployment service; the dashboard submits it with the user's
credentials. See [Embedded deployment](embedded-deployment.md) for the full
contract and [Kubernetes prerequisites](kubernetes-prerequisites.md) for what
the cluster must provide.

## Key principle: math is isolated

GPU sizing formulas live in the AISimulators service. React components call the
same-origin Next.js API routes, which proxy requests to AISimulators. The legacy
`lib/gpu-math/` code remains for historical and fallback use only.

This means:

- Formulas are testable without rendering components.
- The same logic is reused across pages and by the API.
- API response adapters keep the service contract separate from UI components.
- A simulator-specific rule belongs in the service and its capability metadata,
  never in a component or a `simulator === …` branch.

## Where to read more

- [Detailed architecture](ARCHITECTURE_DETAILED.md): request flows, route map and
  service structure.
- [Community plugin](community-plugin.md): install order, capabilities and
  troubleshooting.
- [Design system](DESIGN_SYSTEM.md): UI conventions and tokens.
