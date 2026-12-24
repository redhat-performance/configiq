# Deployment and native handoff

[Roadmap](README.md) · [Current deployment flow](../embedded-deployment.md#deployment-flow) · [Open questions](open-questions.md)

## Evaluated configuration

Keep the regular ConfigIQ sizing experience. Recommend searches for configurations; Predict evaluates a chosen configuration. Neither a successful prediction nor an accepted request field establishes that the target can run the result.

Carry the evaluated result through selection, review and comparison. Use the [aimanifests contract](../../services/aimanifests/README.md#deployment-artifacts) and [service renderer](../../services/aimanifests/tools/api_service/deploy/llmisvc.py) as the source of truth; the evaluated limits come from the [AISimulators `engine` section](../../services/aisimulators/README.md#engine-limits-includeengine).

| Check | Required behavior |
|---|---|
| Model and engine | Identify model revision where available, simulator, serving backend and modeled version. Show the target image and whether its runtime version is known. Reassess compatibility after a change. |
| Parallelism | Keep independent replicas distinct from attention data parallelism. Compare requested and evaluated workers per role. Do not impose expert constraints on dense models or infer support from an ignored field. |
| Router | Distinguish a platform default from an evaluated policy. Until a policy can be installed faithfully, explain the refusal rather than silently dropping it. |
| Hardware | Show type, per-device memory and placement assumptions. Missing inventory does not invalidate a sizing result. See [hardware fit](hardware.md#hardware-fit). |

## Download and deploy

One vocabulary covers every page that can turn a result into something runnable, and the control follows
what the deployment can do, never where the page is running.

| Where | Control | What it does |
|---|---|---|
| Framed, and the dashboard allows a deployment | **Deploy** | Reviews, then creates the serving resource as the signed-in user. The dialog also offers **Download files**. |
| Otherwise, when a manifest can be downloaded | **Download** | Saves the manifest or bundle: a rendered result, or a recipe's published manifest. |
| No manifest can be downloaded | none | The control is absent, not disabled. |

There is no setting that turns these on. A recipe's published manifest is offered the same way, and a public
page never mentions a create, because it has no cluster. The wording and the accessible names are set out in
[the manifests ADR](../decisions/2026-12-22-aimanifests-service.md).

## Review and create

1. Load permitted projects and let the user select a destination. Show the model source, image, startup assumptions and resources. An unavailable default must not become a selection.
2. Group warnings under **Model**, **Hardware** and **ConfigIQ / Backend**. Explain which change would resolve a refusal. Do not automatically retry a rejected render.
3. Show a YAML view of the exact object submitted to strict server dry-run. The framed dialog shows it as JSON today. Preserve the reviewed object and digest; do not parse the display back into a new manifest. Show material admission changes separately. A recipe and an evaluated configuration use the same [review object](../decisions/2026-12-22-aimanifests-service.md#appendix-api-sketch), so one screen serves both.
4. Require explicit confirmation. Changing the project, image, resources or evaluated configuration invalidates the review. Recheck authorization before creation and handle [uncertain outcomes](open-questions.md#recovering-from-a-lost-response).
5. Distinguish **Submitted**, **Created** (UID received), **Ready** (observed condition) and **Unknown**. If status cannot be read, explain why without implying that creation failed.

## Deployed with ConfigIQ

Show a read-only list in the active project. Include name, creation time and readiness. Editing, scaling, redeployment and deletion stay in RHOAI. Whether a row can open the console's own details page is [an open question](open-questions.md#opening-the-native-deployment-page): a framed page cannot move the console to a page the console did not offer, and the protocol has no message for it.

The rendered object already carries `app.kubernetes.io/managed-by: configiq`. Before review, propose adding `configiq.io/created-by=rhoai-plugin` and an opaque `configiq.io/run-id` annotation to the candidate object. Filter by the exact label on the server. Labels and annotations are editable: verify the project and object UID against the creation receipt before claiming attribution. Do not adopt resources by name or relabel existing deployments.

| Scenario | Expected result |
|---|---|
| Mixed origins | The plugin lists only verified ConfigIQ deployments; native RHOAI continues to show all authorized servings. |
| List denied | Explain missing access. A caller with create and get permissions can still open a verified post-create link. Only a successful empty list invites first creation. |
| Project switch | Clear previous rows and ignore late responses from the previous project. |
| Native change | Refresh reflects the new status or removal. A same-name replacement with another UID does not inherit the previous link. |
| Missing receipt or unavailable verification | Explain that attribution could not be verified. Do not report a verified empty project or link to an unverified object. |
