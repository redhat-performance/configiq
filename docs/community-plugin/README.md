# ConfigIQ community plugin roadmap

**Planning document, last assessed 23 December 2026 against `main` at
[`492a9ad4`](https://github.com/redhat-performance/configiq/commit/492a9ad4).** It lists the
workstreams, their status and the checks that qualify them. Decisions are recorded in the
[ADRs](../decisions/), and questions still open are in [open design questions](open-questions.md).

A restricted OpenShift AI (RHOAI) user should be able to size a model, understand hardware fit, review the
exact deployment and open the resulting serving in the dashboard without downloading or applying YAML. On a
public site the same pages offer the manifest for download.

**ConfigIQ is read-only after creation.** It shows status and lists only deployments created through
ConfigIQ in the active project. Native RHOAI owns editing, scaling, redeployment and deletion.

## Architecture

The [embedded deployment guide](../embedded-deployment.md) describes the current implementation.
aimanifests renders the `LLMInferenceService` from an evaluated configuration, and the dashboard applies
the reviewed object through `/api/k8s` as the signed-in user. The iframe never receives cluster credentials.

[The manifests ADR](../decisions/2026-12-22-aimanifests-service.md) adds a read-only, cluster-local service,
`aimanifests`, that matches published recipes to approved hardware and returns the same kind of reviewable
manifest. ConfigIQ does not scan clusters: the approved hardware comes from the hardware adapter, which is
a separate project. Dashed edges are planned.

```mermaid
flowchart TD
  subgraph browser["Browser"]
    Site["ConfigIQ site, framed"]
    Plugin["Dashboard plugin"]
  end
  Site <-->|"Validated embed protocol"| Plugin
  Site -->|"Size via web API"| Sim["AISimulators"]
  Site -->|"Render via web API"| AIM
  Plugin -->|"Signed-in user's session"| Proxy["Dashboard k8s and service proxy"]
  Proxy -->|"Apply a reviewed manifest"| K["Kubernetes and KServe"]
  Proxy -.->|"Read-only requests"| AIM["aimanifests"]
  PB["Inference Playbooks catalog"] -.->|"Baked into the image at build"| AIM
  HW["Hardware adapter, external"] -.->|"Approved hardware snapshot"| AIM
```

## Table 1. Implementation roadmap

These are planning labels, not release commitments. Each workstream has one primary category. A row whose
remaining work reads the same as before was not re-assessed since the
[December 15 baseline](https://github.com/redhat-performance/configiq/tree/775ea56155eba07cc1dfac6915afb66b14be333b).
Two workstreams, R1 and M1, were added on 23 December.

| Category | Largely implemented | Partial | Outstanding | Future | Total |
|---|---:|---:|---:|---:|---:|
| [Basic deployment](#basic-deployment-capability-enablement) | 3 | 4 | 3 | 0 | 10 |
| [Security and authorization](#security-requirements-and-authorization-isolation) | 0 | 2 | 1 | 0 | 3 |
| [Advanced deployment](#advanced-deployment-capabilities) | 0 | 1 | 3 | 1 | 5 |
| **Total** | **3** | **7** | **7** | **1** | **18** |

**Largely implemented** means the main path exists but needs qualification. **Partial** means a required
capability is missing. **Outstanding** means the target workflow is absent. **Future** work does not block
release.

### Basic deployment capability enablement

| Workstream | Status | Remaining work |
|---|---|---|
| [A2 · Sizing and deployment mapping](deployment.md#evaluated-configuration) | Partial | Verify runtime equivalence, replica provenance and router policy mapping. |
| [B1 · Deployment review](deployment.md#review-and-create) | Largely implemented | The framed dialog shows the reviewed object as JSON. Show it as YAML and group warnings by source. The review object in the manifests ADR carries the checks and facts for both sources. |
| [B2 · Deployment creation](deployment.md#review-and-create) | Largely implemented | Verify create through scheduling, readiness and inference as a restricted user. |
| [B3 · Deployed with ConfigIQ](deployment.md#deployed-with-configiq) | Outstanding | The rendered object carries `app.kubernetes.io/managed-by: configiq`. Add a plugin-specific origin and a run identifier, list verified deployments by project, and settle [how attribution is verified](open-questions.md#attributing-deployed-with-configiq). |
| [D1 · Installation](qualification.md#installation-and-isolation) | Largely implemented | The updater installs and upgrades the site and the plugin, the plugin reads its site from `site.json` at run time, and registration ownership is a chart option. Verify coexistence with a second registration, rollback and uninstall. |
| [H1 · Hosted compatibility](qualification.md#hosted-compatibility) | Partial | Check hosted catalog coverage, runtime versions, proxy trust and failures. |
| [U1 · Dashboard usability](qualification.md#team-checkpoint) | Partial | The dashboard owns navigation and the page follows light and dark schemes. Test the complete journey with participants, and desktop scaling. |
| [D2 · Release qualification](qualification.md#release-evidence) | Partial | Record supported versions, exclusions and integrated results. Site and plugin release separately. |
| [R1 · Recipes](hardware.md#hardware-fit) | Partial | The [manifests service](../../services/aimanifests/README.md) matches published recipes to approved hardware and returns the adapted manifest to review, and the plugin chart installs it. The plugin relays the site's requests through the Dashboard's service proxy, and the path through the Dashboard, the NetworkPolicy and RBAC has been verified on an OpenShift 4.22 cluster running OpenShift AI 3.6. The site page works inside a dashboard that offers recipes, with Deploy and with download of a verified manifest. Remaining: live review end to end against a published inventory, a hosted catalog with a standalone **Download**, and one review screen shared with sizing. [What became of each behaviour in the original draft](recipes-ui-inventory.md) is the page's checklist. |
| [M1 · Manifest download](deployment.md#download-and-deploy) | Largely implemented | A sizing result offers **Download** wherever a deployment can render one, with no setting. The Recipes page offers each published recipe's verified source manifest the same way where the deployment has a recipes service, with no cluster. Remaining: the same in a console with no matching, and a shareable link for the catalog view. |
| D3 · Host deployment | Outstanding | The hosted sites run each image as a Podman quadlet from the deployment repository (`configiq-deploy`). The `/deploy` move makes the site and the MCP gateway call aimanifests, so that repository needs an `aimanifests` quadlet beside `aicostings` (a tag per host, an unprivileged user, a health probe and a metrics scrape), `AIMANIFESTS_GATEWAY_URL` in the site's and the MCP gateway's quadlets, the unit in `deploy.sh` and its CI lists, and the image in its README and agent guide. The service is reached over the host's container network like the others, so no hostname, certificate or domain change is needed, and a hosted user's direct calls to the old `/deploy` host move to the site's `/api/deploy`. **Roll the host first:** a site release that requires the URL must not reach a host with no service, because the host follows the release tag on its own. Decide whether the hosted catalog is refreshed between releases, since the catalog is fixed when the image is built. |
| D4 · Cluster install | Partial | The plugin chart installs the cluster-local recipes service, and the updater's Role and a check cover what it renders. The site chart now renders the instance the site calls for rendering, with `AIMANIFESTS_GATEWAY_URL`, an image entry for the dev channel and the air-gapped notes. Remaining: the same instance for the hosted catalog; deciding whether the updater should follow the recipes image; and verifying on a real cluster, with a restricted user, the service proxy path, the NetworkPolicy peers (including a direct call that must be refused) and the RBAC an administrator has to grant. |

### Security requirements and authorization isolation

| Workstream | Status | Remaining work |
|---|---|---|
| [A1 · Caller identity](open-questions.md#requirements-that-hold-whatever-the-design) | Partial | Operations run on the user's own dashboard session with access reviews at review, submit and status, and no credential reaches a service. Verify audit attribution, denied requests and revocation with a live restricted user. |
| [A3 · Review integrity and recovery](open-questions.md#recovering-from-a-lost-response) | Partial | Recover after a restart or a lost response without duplicating a serving. The proposed approach is a deterministic name with a digest comparison, not a receipt store. |
| [C1 · Inventory permissions](hardware.md#who-may-see-hardware-information) | Outstanding | The manifests ADR decides the direction: approved, sanitized hardware through a read-only service behind the proxy, with no raw node access for ordinary users. The service and its chart exist (no RBAC, a token only for live review, a NetworkPolicy). Verify them with a restricted user, including a direct call that skips the proxy. |

### Advanced deployment capabilities

| Workstream | Status | Remaining work |
|---|---|---|
| [C2 · Inventory publication](hardware.md#inventory-publication) | Outstanding | Publication belongs to the hardware adapter. ConfigIQ consumes its approved snapshot and must suppress stale or partially updated classes. |
| [C3 · Hardware compatibility](hardware.md#hardware-fit) | Outstanding | Match recipes and profiles in both directions and explain placement constraints. The first direction, recipes to hardware, is the manifests service. |
| [N1 · Wide expert parallelism](hardware.md#wide-expert-parallelism) | Outstanding | Map explicit resources and qualify InfiniBand and RoCE transport. |
| [N2 · Separate prefill and decode](hardware.md#prefill-and-decode) | Partial | Verify joint resource allocation and KV transfer for supported layouts. |
| [N3 · Topograph and RHAII](hardware.md#optional-fabric-evidence) | Future | Evaluate topology and measured path evidence with administrator oversight. |

## Delivery order

1. **Restricted-user milestone:** combine A1–A3 with B1–B2 for a manually selected, single-node aggregate
   serving. Make **Download** available without a setting (M1).
2. **Team checkpoint:** add R1, B3, an isolated D1 installation and C3 fixtures based on A2 and C1. Run U1
   while C2 and networking work proceed independently.
3. **Qualification:** verify H1 and the integrated workflow in D2. Record individual network layouts that
   pass. Treat N2 as conditional and N3 as optional.
