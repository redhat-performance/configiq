# Proposed cluster API and authorization boundaries

[Roadmap](README.md) · [Deployment workflow](deployment.md) · [Inventory](hardware.md)

The [current plugin](../embedded-deployment.md#plugin-layout) uses the dashboard Kubernetes proxy. This proposal adds a cluster-local service for durable review, recovery and authorized inventory. The routes below are design targets, not installed endpoints.

## Caller boundary

Keep the [capability handshake](../embedded-deployment.md#capability-handshake) and shared protocol. Validate the exact origin, source window, version, schema and correlation ID. A valid message identifies the channel, not a Kubernetes principal. Keep credentials out of the iframe, sizing service, receipts and logs.

The dashboard backend must authenticate to the cluster API and convey a verifiable caller credential. Validate scope and audience for each target release. Use a per-request Kubernetes client as that caller. Never accept a browser-supplied username or substitute a service account after denial. Confirm transport and header handling with dashboard maintainers before enabling writes through this path.

Keep the renderer in AISimulators. Bind a review to a trusted evaluated result and validated deployment inputs. Resolve the candidate through a trusted service call or a verifiable artifact; reject arbitrary manifests, URLs and privileged overrides. Decide which inputs may leave the cluster before selecting the transport.

## Proposed operations

Paths are relative to `/v1`; `P` stands for `/projects/{project}`. All operations reauthorize the caller. Project discovery provides hints, not permission for future calls.

| Operation | Result |
|---|---|
| `GET /projects` | Eligible projects and action-specific hints. |
| `GET P/hardware-profiles` | Authorized profiles, hardware facts, sources, units, freshness and unknowns. |
| `POST P/deployment-reviews` | Validate intent, dry-run the candidate as caller and return the exact object, digest, warnings, expiry and review ID. |
| `POST P/deployments` | Accept the acknowledged review ID only. Claim once and return the name, UID and receipt after creation. |
| `GET P/deployments` | List using the [origin selector and receipt checks](deployment.md#deployed-with-configiq). Distinguish denial, unverified results and an empty list. |
| `GET P/deployments/{name}?uid=…` | Return observed conditions and verified identity. Report a conflict for a replacement. |

No lifecycle mutation endpoints follow creation. The plugin and cluster API service identities need no serving write grants.

## Durable submission

The current short-lived review is single-use. To recover across replicas, persist the caller, cluster, project UID, deterministic object name, expiry, exact manifest digest and evaluation revision. Assign an operation ID before dry-run and include it in the reviewed object.

On confirmation, reauthorize, reject stale reviews and atomically claim the operation before dispatch. If the response is lost, reconcile as the caller using the operation ID and admission-aware object comparison. A copied annotation alone is insufficient. Persist the Kubernetes UID on success and require it thereafter. If reads are denied or identity is ambiguous, surface an unresolved outcome rather than retrying or adopting by name.

Choose storage, retention and cleanup before implementation. Short review expiry and longer project-authorized receipt retention serve different purposes. Test concurrent submission, restart before dispatch, response loss, replacement and revocation.

## Inventory authorization

Check project access first. A profile grant does not imply project or Node access. Check each permission independently before serving cached data, conditional responses or reconnects.

| Caller evidence | Visible result |
|---|---|
| No project access | Deny the request before projecting data. |
| Successful, complete and fresh Node list | Allow baseline Node facts. Only complete success establishes zero matching devices. |
| Node list denied or revoked | Omit Node-derived facts and counts, including cached values. Retain independently authorized profiles and manual sizing. |
| Missing, stale, partial or failed list | Explain the state and mark live constraints unknown. Do not reuse stale rows as proof of fit. |

Test project access while independently granting and revoking profile and Node reads. Match audit records to the actual caller. Verify revocation with a warm cache and a pending review, and test expired sessions separately.
