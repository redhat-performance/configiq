# ConfigIQ community plugin design and roadmap

**Proposal for review.** A restricted OpenShift AI (RHOAI) user should be able to size a model, understand hardware fit, review the exact deployment and open the resulting serving in the dashboard without downloading or applying YAML.

**ConfigIQ is read-only after creation.** It shows status and lists only deployments created through ConfigIQ in the active project. Native RHOAI owns editing, scaling, redeployment and deletion.

## Architecture

The [embedded deployment guide](../embedded-deployment.md) describes the current implementation. AISimulators renders the `LLMInferenceService`. The dashboard applies the reviewed object through `/api/k8s` as the signed-in user. The iframe never receives cluster credentials.

The proposed [shared hardware adapter](hardware.md#shared-hardware-adapter) would bind two kinds of artifacts to the same cluster: a pinned Inference Playbooks recipe or an independently evaluated ConfigIQ result. The dashboard owns the deployment transaction. The cluster API below represents a proposed dashboard backend for durable reviews and attribution; its transport and storage remain open questions.

```mermaid
flowchart TD
  UI["Embedded ConfigIQ"] <-->|"Size and render via web API"| Sim["AISimulators"]
  UI <-->|"Validated embed protocol"| Plugin["Dashboard plugin"]
  Plugin --> Proxy["Dashboard backend"]
  Proxy -->|"Authenticated caller"| API["Proposed dashboard cluster API"]
  Playbooks["Inference Playbooks"] -->|"Pinned recipe"| Adapter["Shared hardware adapter"]
  Playbooks -->|"Model and intent for sizing"| UI
  Sim -->|"Evaluated artifact"| Adapter
  Profile["Approved class and site bindings"] --> Adapter
  Adapter -->|"Manifest, diff or reasons"| API
  API -->|"Review, create, list and status as caller"| K["Kubernetes / KServe"]
  API --> Store["Reviews and receipts"]
  Plugin -->|"Open verified deployment"| Native["Native RHOAI management"]
```

## Table 1. Implementation roadmap

Assessment against [the December 15 baseline](https://github.com/redhat-performance/configiq/tree/775ea56155eba07cc1dfac6915afb66b14be333b). Each workstream has one primary category. These are planning labels, not release commitments.

| Category | Largely implemented | Partial | Outstanding | Future | Total |
|---|---:|---:|---:|---:|---:|
| [Basic deployment](#basic-deployment-capability-enablement) | 3 | 4 | 1 | 0 | 8 |
| [Security and authorization](#security-requirements-and-authorization-isolation) | 0 | 2 | 1 | 0 | 3 |
| [Advanced deployment](#advanced-deployment-capabilities) | 0 | 1 | 3 | 1 | 5 |
| **Total** | **3** | **7** | **5** | **1** | **16** |

**Largely implemented** means the main path exists but needs qualification. **Partial** means a required capability is missing. **Outstanding** means the target workflow is absent. **Future** work does not block release.

### Basic deployment capability enablement

| Workstream | Status | Remaining work |
|---|---|---|
| [A2 · Sizing and deployment mapping](deployment.md#evaluated-configuration) | Partial | Verify runtime equivalence, replica provenance and router policy mapping. |
| [B1 · Deployment review](deployment.md#review-and-create) | Largely implemented | Show the exact object as YAML and group warnings by source. |
| [B2 · Deployment creation](deployment.md#review-and-create) | Largely implemented | Verify create through scheduling, readiness and inference as a restricted user. |
| [B3 · Deployed with ConfigIQ](deployment.md#deployed-with-configiq) | Outstanding | List verified deployments by project and link to native details. |
| [D1 · Installation](qualification.md#installation-and-isolation) | Largely implemented | Verify registration ownership, coexistence, upgrade and rollback. |
| [H1 · Hosted compatibility](qualification.md#hosted-compatibility) | Partial | Check hosted catalog coverage, runtime versions, proxy trust and failures. |
| [U1 · Dashboard usability](qualification.md#team-checkpoint) | Partial | Test the complete journey, themes, navigation and desktop scaling. |
| [D2 · Release qualification](qualification.md#release-evidence) | Partial | Record supported versions, exclusions and integrated results. |

### Security requirements and authorization isolation

| Workstream | Status | Remaining work |
|---|---|---|
| [A1 · Caller identity](cluster-api.md#caller-boundary) | Partial | Verify transport, audit attribution, denied requests and revocation. |
| [A3 · Review integrity and recovery](cluster-api.md#durable-submission) | Partial | Recover after restart or response loss without duplicating a serving. |
| [C1 · Inventory permissions](cluster-api.md#inventory-authorization) | Outstanding | Separate approved catalog visibility from raw inventory and caller deployment permissions. |

### Advanced deployment capabilities

| Workstream | Status | Remaining work |
|---|---|---|
| [C2 · Inventory publication](hardware.md#inventory-publication) | Outstanding | Publish approved snapshots and suppress stale or partially updated classes. |
| [C3 · Hardware compatibility](hardware.md#hardware-fit) | Outstanding | Match recipes and profiles in both directions and explain placement constraints. |
| [N1 · Wide expert parallelism](hardware.md#wide-expert-parallelism) | Outstanding | Map explicit resources and qualify InfiniBand and RoCE transport. |
| [N2 · Separate prefill and decode](hardware.md#prefill-and-decode) | Partial | Verify joint resource allocation and KV transfer for supported layouts. |
| [N3 · Topograph and RHAII](hardware.md#optional-fabric-evidence) | Future | Evaluate topology and measured path evidence with administrator oversight. |

## Delivery order

1. **Restricted-user milestone:** combine A1–A3 with B1–B2 for a manually selected, single-node aggregate serving. Open the exact native serving without requiring live inventory.
2. **Team checkpoint:** add B3, an isolated D1 installation and C3 fixtures based on A2 and C1. Run U1 while C2 and networking work proceed independently.
3. **Qualification:** verify H1 and the integrated workflow in D2. Record individual network layouts that pass. Treat N2 as conditional and N3 as optional.
