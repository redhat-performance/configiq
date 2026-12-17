# Deployment and native handoff

[Roadmap](README.md) · [Current deployment flow](../embedded-deployment.md#deployment-flow) · [Proposed cluster API](cluster-api.md)

## Evaluated configuration

Keep the regular ConfigIQ sizing experience. Recommend searches for configurations; Predict evaluates a chosen configuration. Neither a successful prediction nor an accepted request field establishes that the target can run the result.

Carry the evaluated result through selection, review and comparison. Use the [AISimulators contract](../../services/aisimulators/README.md) and [service renderer](../../services/aisimulators/tools/api_service/deploy/llmisvc.py) as the source of truth.

| Check | Required behavior |
|---|---|
| Model and engine | Identify model revision where available, simulator, serving backend and modeled version. Show the target image and whether its runtime version is known. Reassess compatibility after a change. |
| Parallelism | Keep independent replicas distinct from attention data parallelism. Compare requested and evaluated workers per role. Do not impose expert constraints on dense models or infer support from an ignored field. |
| Router | Distinguish a platform default from an evaluated policy. Until a policy can be installed faithfully, explain the refusal rather than silently dropping it. |
| Hardware | Show type, per-device memory and placement assumptions. Missing inventory does not invalidate a sizing result. See [hardware fit](hardware.md#hardware-fit). |

## Review and create

1. Load permitted projects and let the user select a destination. Show the model source, image, startup assumptions and resources. An unavailable default must not become a selection.
2. Group warnings under **Model**, **Hardware** and **ConfigIQ / Backend**. Explain which change would resolve a refusal. Do not automatically retry a rejected render.
3. Show a YAML view of the exact object submitted to strict server dry-run. Preserve the reviewed object and digest; do not parse the display back into a new manifest. Show material admission changes separately.
4. Require explicit confirmation. Changing the project, image, resources or evaluated configuration invalidates the review. Recheck authorization before creation and handle [uncertain outcomes](cluster-api.md#durable-submission).
5. Distinguish **Submitted**, **Created** (UID received), **Ready** (observed condition) and **Unknown**. If status cannot be read, explain why without implying that creation failed.

## Deployed with ConfigIQ

Show a read-only list in the active project. Include name, creation time and readiness. The serving name and **Manage in RHOAI** action open the same native details page as the post-create link. Editing, scaling, redeployment and deletion stay in RHOAI.

Before review, propose setting `configiq.io/created-by=rhoai-plugin` and an opaque `configiq.io/run-id` annotation on the candidate object. Filter by the exact label on the server. Labels and annotations are editable: verify the project and object UID against the creation receipt before claiming attribution. Do not adopt resources by name or relabel existing deployments.

| Scenario | Expected result |
|---|---|
| Mixed origins | The plugin lists only verified ConfigIQ deployments; native RHOAI continues to show all authorized servings. |
| List denied | Explain missing access. A caller with create and get permissions can still open a verified post-create link. Only a successful empty list invites first creation. |
| Project switch | Clear previous rows and ignore late responses from the previous project. |
| Native change | Refresh reflects the new status or removal. A same-name replacement with another UID does not inherit the previous link. |
| Missing receipt or unavailable verification | Explain that attribution could not be verified. Do not report a verified empty project or link to an unverified object. |
