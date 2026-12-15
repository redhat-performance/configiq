# Hardware fit and distributed serving

[Roadmap](README.md) · [Caller permissions](cluster-api.md#inventory-authorization) · [Evaluated configuration](deployment.md#evaluated-configuration)

## Live inventory

A proposed controller with a separate read identity watches Nodes and HardwareProfiles. Publish bounded, private snapshots to the cluster API. The controller has no user-facing endpoint, serving permissions or active probing duties. Its broader view never grants the caller additional access.

Track readiness, cordons, allocatable resources and approved accelerator and topology labels. Keep installed hardware distinct from eligible hardware. Allocatable resources are not free capacity. Relist after an expired watch and remove vanished objects. Track each source's last successful confirmation separately from the last change; a heartbeat cannot refresh stale data.

## Hardware fit

Start with manual selection. Use the simulator catalog's exact system ID, simulator and per-device `memory_bytes`. Keep observed memory distinct from nominal specifications. Rounded display units, ambiguous variants and full-device memory inferred for a partition are not matching evidence.

| User question | How to answer |
|---|---|
| Which profiles match my recipe? | Compare the evaluated shape against authorized profiles. Explain matched constraints, exclusions and missing evidence. |
| What can I run with this profile? | Identify compatible system specifications and let the user size against them. Preserve the selected workload and assumptions. |
| Does the layout fit now? | Check constraints together on each candidate node. Report topology and availability separately from specification fit. Do not promise scheduling. |

For example, two nodes with one GPU each cannot host a single-node tensor-parallel worker requiring two GPUs. They might host two independent one-GPU replicas. A change in fleet counts or readiness updates the availability explanation without rerunning sizing, reranking results or replacing the selection.

## Wide expert parallelism

Proposed first-release target: wide expert parallelism over InfiniBand and RDMA over Converged Ethernet (RoCE). The current renderer refuses expert widths it cannot map. Qualification requires:

1. An administrator or user supplies the participating interfaces, NetworkAttachmentDefinitions and resource requests.
2. The renderer can express the evaluated rank layout. Every participating pod receives its full required interface set. The application selects paths.
3. Tests verify generated pod attachments and actual collective transport on each supported runtime and fabric. A valid manifest alone does not qualify a layout.

## Prefill and decode

Separate prefill and decode (P/D) is conditional. Verify the supported shape for each role and the simultaneous allocation of both pools. Count each physical GPU and virtual function only once. Do not infer cross-node support from aggregate cluster totals.

Distinguish automatic search from explicit prediction: a simulator may evaluate a layout its search never proposes. Neither makes the deployment renderer support that layout. Verify key/value cache transfer between pools independently of collective communication within each role. Record unsupported shapes explicitly.

## Optional fabric evidence

For a replica spanning nodes, Topograph can describe structure and administrator-published RHAII measurements can provide directional path evidence. Match endpoints, transport, measurement age and thresholds. A local port capability is not a measured pair, and a successful pair test proves neither placement nor future throughput.

Keep raw topology and validator data private. Treat missing or stale evidence as unknown. Future automation could propose per-node NIC–GPU affinity mappings for administrator approval of an exact revision. Neither automatic mapping nor active probing is required for baseline inventory.
