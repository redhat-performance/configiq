# Hardware fit and distributed serving

[Roadmap](README.md) · [Caller permissions](cluster-api.md#inventory-authorization) · [Evaluated configuration](deployment.md#evaluated-configuration)

## Shared hardware adapter

Choose one source for serving behavior:

- **Quick deploy:** preserve the pinned [Inference Playbooks](https://github.com/openshift-psap/inference-playbooks) platform manifest, including the model revision, runtime, arguments and parallelism. A matching recipe requires no ConfigIQ simulation.
- **Size with ConfigIQ:** if no suitable recipe exists or the user wants to customize, pass the model and explicit intent. Ask for service-level objectives in ConfigIQ. Use the selected evaluated result and AISimulators renderer without merging recipe flags or treating benchmark results as targets.

The proposed adapter is a reusable library with a CLI and optional REST wrapper. It checks the artifact against the approved class, substitutes site-specific settings and returns the manifest and diff or specific reasons. Only the dashboard performs server dry-run, confirmation and creation as the caller. A missing site binding is not a reason to change the model or rerun sizing.

### Worked example: two-node Kimi-K3

The [RHOAI 3.6 reference](https://github.com/openshift-psap/inference-playbooks/blob/71f55b0b5dbc51fface35740fcde21e7924fdc2f/models/kimi-k3/recipes/h200-x8-pp2-tp8-8k1k/manifests/rhoai-3.6/llminferenceservice.yaml) uses eight composite GPU–NIC pairs per pod. A manual validation preserved one replica, two pipeline stages, tensor parallelism eight, the checkpoint and the runtime. Both leader and worker used the same approved node selector, eight dedicated H200s, one shared RDMA unit and eight Multus network attachments each.

The service reached Ready and returned a successful inference response. This validates one manual binding, not an automated adapter, an equivalent ConfigIQ prediction or a portable resource ratio. A shared RDMA unit exposes devices; it does not reserve exclusive interfaces or enforce GPU–NIC pairing. This substitution requires whole-node GPU use and exclusive access to the participating interfaces.

## Inventory publication

Start with static administrator-approved mappings. A later passive discovery path in [RHAII Cluster Validation](https://github.com/opendatahub-io/rhaii-cluster-validation) could supply local device and topology observations. Kubernetes describes requestable resources and network attachments. Support ordinary device plugins without requiring Dynamic Resource Allocation (DRA).

Compose a hardware profile with a network profile and, for distributed RDMA, one fabric group. A node can belong to at most one group. Require every participating port to reach every participating port on every other member, in both directions. Accept administrator attestation initially. A known failed pair invalidates that grouping. Do not impose RDMA on independent single-node replicas.

Publish a timestamped snapshot. Rerun after cluster changes; require approval for material changes to membership, capabilities or bindings. Suppress affected classes during partial publication. Initial operation requires neither a continuous watcher nor active benchmarking.

For RoCE, require an approved Multus network attachment for each participating interface. Distinguish shared RDMA slots from SR-IOV virtual functions. Eight virtual functions from a pooled resource do not guarantee coverage of eight physical ports. Check per-port demand and use one resource writer per container and key: explicit requests or verified admission injection.

## Hardware fit

Start with manual selection. Use the simulator catalog's exact system ID, simulator and per-device `memory_bytes`. Keep observed memory distinct from nominal specifications. Rounded display units, ambiguous variants and full-device memory inferred for a partition are not matching evidence.

| User question | How to answer |
|---|---|
| Which profiles match my recipe? | Compare the evaluated shape against authorized profiles. Explain matched constraints, exclusions and missing evidence. |
| What can I run with this profile? | Identify compatible system specifications and let the user size against them. Preserve the selected workload and assumptions. |
| Does the layout fit? | Check constraints together per node and across all roles. Installed capacity is not free capacity or a scheduling guarantee. |

Match the accelerator variant and required network capabilities. A lower comparable link speed alone warrants a warning and an offer to explore ConfigIQ. Display conflicting evidence prominently and block only the configurations that depend on it. A larger requested layout goes to sizing rather than silently changing the recipe.

For example, two nodes with one GPU each cannot host a single-node tensor-parallel worker requiring two GPUs. They might host two independent one-GPU replicas. A change in fleet counts or readiness updates the availability explanation without rerunning sizing, reranking results or replacing the selection.

## Wide expert parallelism

Proposed first-release target: wide expert parallelism over InfiniBand and RDMA over Converged Ethernet (RoCE). The current renderer refuses expert widths it cannot map. Qualification requires:

1. An administrator approves the participating interfaces, NetworkAttachmentDefinitions and resource requests.
2. The renderer can express the evaluated rank layout. Every participating pod receives its full required interface set. The application selects paths.
3. Tests verify generated pod attachments and actual collective transport on each supported runtime and fabric. A valid manifest alone does not qualify a layout.

## Prefill and decode

Separate prefill and decode (P/D) is conditional. Verify the supported shape for each role and the simultaneous allocation of both pools. Count each physical GPU and virtual function only once. Do not infer cross-node support from aggregate cluster totals.

Distinguish automatic search from explicit prediction: a simulator may evaluate a layout its search never proposes. Neither makes the deployment renderer support that layout. Verify key/value cache transfer between pools independently of collective communication within each role. Record unsupported shapes explicitly.

## Optional fabric evidence

For a replica spanning nodes, Topograph can describe structure and administrator-published RHAII measurements can provide directional path evidence. Match endpoints, transport, measurement age and thresholds. A local port capability is not a measured pair, and a successful pair test proves neither placement nor future throughput.

Keep raw topology and validator data private. Treat missing or stale evidence as unknown. Future automation could propose per-node NIC–GPU affinity mappings for administrator approval of an exact revision. Neither automatic mapping nor active probing is required for baseline inventory.
