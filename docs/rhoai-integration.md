# RHOAI integration mode

> **Status.** The deployment renderer now lives in AISimulators as the
> `llminferenceservice` target: `POST /deploy` returns the object it creates in
> `manifest`, and `services/aisimulators/README.md` is the contract for it. The
> dashboard adapter still assembles its own manifest in the browser; replacing
> that call with this target's `manifest` is the next change, and until it lands
> there are two renderers. The mode switch described below is being replaced by
> an embed-origin allow-list, so treat the configuration section as historical
> until this document is rewritten with the plugin.

Parallelism support decisions and exact combination tracking:
[`rhoai-parallelism-matrix.yaml`](rhoai-parallelism-matrix.yaml).
Future version-scoped metadata tracking:
[`rhoai-versioned-metadata-issue.md`](rhoai-versioned-metadata-issue.md)
(unpublished issue draft).
Catalog request duplication and upstream-error discussion:
[`rhoai-catalog-request-burst-issue.md`](rhoai-catalog-request-burst-issue.md)
(unpublished issue draft).

One ConfigIQ UI codebase serves the public website and RHOAI. Mode is explicit
deployment configuration, not iframe detection, a hostname heuristic, a query
parameter, or a localStorage setting.

## Runtime configuration

```text
CONFIGIQ_MODE=standalone
```

This is the default. To prepare an embedded deployment:

```text
CONFIGIQ_MODE=rhoai
CONFIGIQ_RHOAI_ORIGIN=https://rh-ai.apps.example.com
```

The origin must be an exact HTTPS origin with no trailing slash, path, query,
credentials or fragment. Invalid configuration makes `/api/integration` return
503 and leaves cluster controls absent. It does not prevent sizing.

These are server runtime variables, not `NEXT_PUBLIC_*` build variables.
`/api/integration` is dynamic and non-cacheable. Mode/origin changes take effect
after the server is restarted with the new environment and the browser reloads.

## Capability handshake

The root layout supplies `RhoaiProvider`. In standalone mode it never loads the
bridge or contacts a parent adapter. In RHOAI mode, inside an iframe only, it
loads the bridge and sends a nonce-correlated capability request to the exact
configured dashboard origin.

The child accepts only a versioned response with the current request ID, from
its parent window at that origin. The parent helper in `lib/rhoai/adapter.ts`
likewise accepts only the configured iframe at its exact ConfigIQ origin.
Both schemas reject extra fields. Neither messages nor public configuration
carry tokens, passwords, kubeconfigs or service credentials.

Capabilities refresh every 15 seconds. Failure to answer within 5 seconds
removes deployment controls; replayed and late answers are ignored. Cleanup
removes timers/listeners. Direct top-level visits never enable integration.

`attachConfigiqAdapter` is the parent-side entry point for the RHOAI plugin.
`createDeploymentOperations` discovers v1alpha2 support and projects where the
current user has create/get permissions. An access-review failure returns false.
The helper does not import React. The plugin under `integrations/rhoai-plugin`
imports this implementation directly, avoiding a separately maintained copy.

## Rendering rule

Wrap RHOAI-only deployment controls in:

```tsx
<RhoaiDeploymentControls>
  {/* Project selection/review/deploy controls */}
</RhoaiDeploymentControls>
```

The wrapper returns **null**, not disabled controls, unless a validated adapter
connection advertises deployment capability. Use `useRhoai().canDeploy` where
layout decisions require the same gate. Context defaults to false outside its
provider. Existing “Deploy artifact” export remains a separate standalone
feature and retains its existing Settings toggle.

This is a presentation/capability gate, not an authorization boundary. Cluster
operations use the current dashboard user's `/api/k8s` proxy. Permission checks
are repeated at review, submit and status retrieval; Kubernetes performs final
authorization and admission.

## Aggregated deployment flow

Recommend sizing and Predict performance expose the same `RhoaiDeployButton`,
independently of the artifact-download setting. Standalone renders no button.

1. Opening the dialog automatically loads the projects you are permitted to deploy
   to, showing a loading state while the check runs; select a project once the
   list resolves. There is no manual load button.
2. Supply a new resource name, tagged or digest-pinned image, GPU resource, node selector, CPU
   cores and host memory per replica.
3. Review: the parent validates the intent, maps the evaluated engine limits,
   and submits `dryRun=All&fieldValidation=Strict`. It returns the manifest,
   warnings and a five-minute, single-use review ID.
4. Explicitly acknowledge the manifest and click **Create deployment**. The
   parent rechecks permissions and POSTs the exact reviewed manifest. It never
   patches an existing resource or automatically retries a create.
5. Creation returns a resource UID, not a Ready claim. Status refresh retrieves
   conditions and rejects a replacement resource with a different UID.

Both directions validate origin, window, schema, version and correlation ID.
Deployment messages carry intent or review/status results, never dashboard
credentials. A timeout after submit is ambiguous: check the named project
resource before opening another review.

The supported mapping is `serving.kserve.io/v1alpha2` **aggregated, single-node
vLLM replicas**, using public Hugging Face models. Replicas and tensor parallelism
are copied from the evaluated result. Pipeline/data/context parallelism beyond
one, arbitrary arguments/environment and evaluated router configurations are
explicitly rejected. The mode field also accepts `disagg` at the protocol
boundary but the operation returns an explicit unimplemented error; it never
substitutes an aggregated deployment.

Expert-parallel fields are mapped by model applicability, not by name:

- The evaluated answer carries the model's architecture facts in a
  `model_info` section (`include=model_info` on `/recommend` and `/predict`).
  The section is classified once, before evaluation, from the same model config
  the run is evaluated with, so it travels with the result and a later input
  change cannot alter it. A bundled model id whose config ships inside the
  service image and a caller-supplied `model_config_data` can be bound that way.
  An id whose config would be fetched at evaluation time, or a local checkpoint
  directory whose files can change before or during the run, reports
  `available: false` with a reason unless the request supplies
  `model_config_data`, rather than resolving it a second time. BLIS is an
  explicit exception: it prices its own catalog graph, so a supplied config is
  not its input and the section is unavailable there. The dashboard
  integration asks for it server-side; a review uses it only when
  the evaluated expert fields would otherwise decide support
  (`moe_tensor_parallel_size` differs from `tensor_parallel_size`, or
  `moe_expert_parallel_size` is not 1).
- If the facts report `is_moe: false`, only the neutral expert state is
  dropped: `moe_expert_parallel_size` absent or 1, and
  `moe_tensor_parallel_size` absent, 1, or equal to tensor parallelism. Tensor
  parallelism is unchanged, so a dense model evaluated at TP=2 with ETP=EP=1
  deploys with TP=2. A non-neutral value (EP>1, or an unrelated ETP) is refused
  as an unproven translation; the adapter does not declare the recommendation
  invalid.
- The SDK's `check_is_moe` verdict is authoritative in both directions. An
  unresolvable model or config, an unsupported architecture, or a missing
  architecture makes the section report `available: false` with a reason
  instead of failing the sizing answer; it never becomes a dense verdict. The
  section does not reinterpret `num_experts`/`topk`/`hybrid_override_pattern` to
  second-guess a successful dense answer. A family whose parser defaults expert
  metadata to zero therefore reports the same dense verdict here that the
  renderer and the scheduler already use, including Qwen3.5. It does not claim
  general completeness validation for metadata the SDK accepts.
- If the facts report `is_moe: true`, the existing limits remain: expert
  tensor parallelism must equal tensor parallelism and expert parallelism must
  be 1. Independent or sharded expert layouts remain explicitly unsupported
  until the team approves and verifies their runtime mapping.
- A review that needs the facts for an ambiguous layout and finds them
  unavailable or absent fails with a diagnostic. It never treats a failed
  lookup, a null expert count, or a model name as evidence that the model is
  dense.
- Facts carry the model id the evaluated run reported. A supplied model config
  is the authority when one was available, so a custom or unresolved id is not
  classified by string heuristics.

This makes the AISimulators deployment service a dependency of an ambiguous
RHOAI review. The public `https://aisimulators.configiq.dev` build is not being
updated for this work, so Janus uses a private full copy of AISimulators in
`cp-configiq` instead. The Deployment, ClusterIP Service, rollout and rollback
steps are in
[`integrations/janus-aisimulators/README.md`](../integrations/janus-aisimulators/README.md).
Only the Janus web `AISIMULATORS_GATEWAY_URL` points at that internal Service;
the public simulator and `AICOSTINGS_GATEWAY_URL` remain unchanged. Any other
deployment still talking to the public simulator gets the capability-gap
message until that service is updated.

The standalone `POST /deploy/model-info` endpoint is gone; the facts now come
with the evaluated answer. Roll out the API and web together: a web image that
still calls the removed route cannot obtain the facts, and an older API image
serves no `model_info` section, so a review that needs the facts reports the
capability gap instead of assuming a dense model.

No model credentials, external route, or additional RBAC are created. Image
version compatibility and GPU label selection are explicit review assumptions;
admission does not prove them or guarantee scheduling. Hardware profile, DRA,
multi-node and disaggregated mappings require later implementations.

## Build the thin plugin

From the repository root, with Node 24 and root dependencies installed:

```bash
npm ci --prefix integrations/rhoai-plugin
CONFIGIQ_URL=https://configiq.apps.example.com npm run build --prefix integrations/rhoai-plugin
```

The output is `integrations/rhoai-plugin/dist/remoteEntry.js` plus chunks.
The plugin consumes React 18 and PatternFly 6 from the dashboard; the embedded
Next.js app continues to use its own React 19. The container build context is the
repository root, with `-f integrations/rhoai-plugin/Containerfile`.

## Remaining integration verification

### Team decision pending: align evaluated and deployed vLLM versions

**Status: discussion proposal, not an agreed implementation requirement.**
Defer changes to image defaulting and version-matching behavior until the team
reaches consensus. The current explicit-image implementation remains in place.
Tags are now accepted in the local implementation alongside digest references,
per user request. They are forwarded unchanged, not resolved or version-matched.
This tag-support change has not yet been deployed to Janus.

Leaving the image empty could deploy a different vLLM version from the one used
to evaluate the recipe. The team needs to decide whether the cluster runtime or
the evaluated recipe should drive image selection, what constitutes a sufficient
version match, and how unknown or unsupported versions should be handled.

Proposed considerations for that discussion:

- Show the evaluated serving backend/version from the result's engine section.
  A vLLM version is not itself an image reference: prepopulate an image override
  only when a verified version-to-image mapping is available.
- Discover the image that the selected LLMInferenceService template/configuration
  would resolve to, then establish its embedded vLLM version from authoritative
  release metadata, image provenance or runtime evidence. Do not equate a RHOAI
  or RHOAI Inference Server product version with the embedded upstream vLLM
  version, or infer that version from an opaque image digest.
- Prefer a cluster-aligned flow: resolve the intended runtime first, check the
  simulator service's supported backend versions, and request a fresh sizing
  result for that runtime version. Keep simulator identity separate from the
  serving runtime version.
- For an existing recommendation, compare its evaluated backend/version with
  the template runtime. If they match, allow an empty image field and omit the
  image override. Otherwise offer a verified matching image override or an
  explicit recalculation for the cluster runtime; never silently relabel or
  reuse the old result as though it had been evaluated for another version.
- Preserve unknown and unsupported states. Product patches may mean an upstream
  version match alone does not establish exact runtime equivalence; record the
  mapping evidence and its confidence rather than claiming an exact match.
- Revalidate the resolved runtime at review/submit. Changing the image or target
  runtime invalidates the prior compatibility assessment and deployment review.
- Keep cluster discovery in the dashboard adapter and simulator capability/
  backend-version acceptance in AISimulators. The generic UI displays resolved
  information and forwards explicit user intent.
- Update the dialog, intent contract, mapping, review warnings and tests for
  verified inheritance, explicit overrides, mismatches, unknown versions,
  unsupported backend versions and changed template resolution.

### Pending live checks

1. When GPU capacity is available, verify create, scheduling, runtime readiness
   and inference on Janus. The live dry-run is documented below.
2. Verify full Next.js subpath proxying under the authenticated dashboard origin
   (assets, same-origin API calls/SSE, redirects, links, framing headers).
   Runtime mode alone does not provide base-path support or remove the current
   Route/OAuth proxy.
3. Extend the resource mapper for hardware profiles and additional aggregated
   topologies before implementing the separately planned disaggregated path.

## Janus live verification

Verified from csb-woowee in Chrome on December 4, 2026 (host date; December 5 UTC).
Both `cp-configiq` Deployments have one updated, available and Ready replica.
The web runtime explicitly sets `CONFIGIQ_MODE=rhoai` and trusts
`https://rh-ai.apps.psap-de-h200-cluster.ibm.rhperfscale.org`.
The existing OAuth protection and external backend URLs remain in use.

Image repository: `quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq`

| Component | Tag | Deployed digest |
| --- | --- | --- |
| Web | `web-rhoai-20261204` | `sha256:b93f5826dde292ca6001eb78ee60d72dc32415c5d87490e3994ca13f26f98d5c` |
| Plugin | `ui-rhoai-20261204-r2` | `sha256:1266657bcb2da5931590e244bac05dd14939d5c92a7233c3cfd1bca60d20a9c9` |

These images include uncommitted work on `feat/rhoai-mode`, based on `a2e71cc`.
The container build cannot resolve the external worktree gitdir, so its version
endpoint reports commit `unknown`; the deployed image digests identify the build.

Chrome verified:

- Validated parent capability discovery and project permission checks.
- A real Predict performance result for `Qwen/Qwen3-8B`, aggregated, TP=1.
- Explicit project `cp-configiq`, one H200 GPU per replica, 8 CPU cores and
  32 GiB host memory supplied to the review.
- Dashboard POST with `dryRun=All&fieldValidation=Strict`; the proxy returned
  HTTP 200 with a `serving.kserve.io/v1alpha2` `LLMInferenceService` body.
- Review manifest and warnings rendered; Create remained disabled without
  acknowledgement.
- No create requests attempted, no observed Authorization headers to the web
  origin, and no browser page errors on the successful run.

The user confirmed Janus has no free GPUs. Verification stopped before submit.
The named preview `cp-configiq/configiq-aggregated-dryrun` was confirmed absent.
Admission does not prove that the selected runtime image matches the evaluated
vLLM version, that resources will schedule, or that inference will succeed.

The initial plugin image failed startup with HTTP 403 because copied local
bundle files were not readable by the arbitrary OpenShift UID. The container
now excludes local plugin output from its build context and explicitly makes
generated static assets readable. Local UID 12345 readability and the subsequent
OpenShift rollout passed.

Observed limitations:

- Recommendations reporting TP=2 and expert TP=1 are rejected by the current
  strict mapper, including the tested dense Qwen recommendations. Mapping
  inactive expert fields requires additional applicability information; the
  adapter does not silently discard them.
- Some catalog requests intermittently returned 502 during verification.
  Explicitly selecting H200 from the loaded catalog allowed the successful
  prediction run. This external-catalog behavior remains unresolved.

Sanitized local evidence on csb-woowee:
`/tmp/opencode/configiq-browser/rhoai-live-result.json` and
`/tmp/opencode/configiq-browser/rhoai-live-review.png`.

### 2026-12-06 private API build

The parent built and pushed three images to
`quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq`:

| Component | Digest |
| --- | --- |
| API, tag `api-rhoai-20261206-model-facts` | `sha256:57aeda948fbb6b686cb9d33421d56428fbaf74b6b4d53ddb801391bf4aa47270` |
| Web, 2026-12-06 build | `sha256:f17d2dda4d2b88b0c8b7914b09d9c570f2b1cc10ecdf4fd7da70173d46a630dd` |
| Plugin, 2026-12-06 build | `sha256:e9f65323f841521be0cd41e15c41adb79104688f1ad62c5470cb2284b7202f2b` |

The API image is a temporary overlay on the published AISimulators 0.5.2 image
`ghcr.io/redhat-performance/aisimulators@sha256:3be1927ade19744998828a5f50f56d9f8ac0ea4b3c7e91c2f837c2f95ccfb451`
(label revision `a2e71cc8f36243add966f73daacff64f1cc2c1cf`, the exact worktree
base). It replaces only `services/aisimulators/tools/api_service`, keeping the
base image's pre-warmed AISim data, released dependencies, BLIS, kustomize, and
llm-d vendor tree. The overlay is valid only while `pyproject.toml`,
`services/configiq-py`, and `services/scripts/install-deps.py` match that base.

Pre-deployment container checks with networking disabled and an arbitrary
UID/GID `10001:0` passed: `GET /systems` returned 200, and
`POST /deploy/model-facts` for `Qwen/Qwen3-32B` returned 200 with a dense
verdict. This evidence records a historical endpoint that current source no
longer serves; the facts now arrive with the evaluated answer as
`include=model_info`. Server-side dry-run of the Deployment and Service also
passed.

The `configiq-aisimulators` Deployment and ClusterIP Service, the web image and
the plugin image all rolled out successfully. The deployed web completed a live
recommend dry run (request `size_ddb7d7f8d585`): `Qwen/Qwen3-32B` sized at
2 GPUs, 1 replica, TP2/ETP1/EP1; all catalog calls returned 200; the dashboard
dry run returned 200 in `thibrahi-dev`; the review rendered. The run produced no
page errors, no web authorization headers, and no creates.

This confirmed the sizing, catalog, model-facts and review dry-run path on
2026-12-06.

### 2026-12-07 live lifecycle

The opt-in UI helper (`CONFIGIQ_CREATE=1`) then created
`cp-configiq/configiq-qwen32b-tp2-smoke` (UID
`bb974cc1-61ae-49fa-88cf-f5508863fc0b`) from a fresh recommend request
`size_fe29255f1f6f`: `Qwen/Qwen3-32B`, TP2/ETP1/EP1, 1 replica, 2 GPUs. The run
had no page errors, blocked writes, or web Authorization headers. Evidence:
`/tmp/opencode/configiq-browser/rhoai-create-result.json` and
`rhoai-create-receipt.json`.

The first start downloaded the model for 1226 s (~20 min 26 s). The UI/template
default startup probe window (60 × 10 s) expired and killed the main container
while it was loading 6/17 shards, before it became ready. With explicit user
approval, the parent extended only that test resource's startup window to 40
minutes by patching its source LLMInferenceService: `main.startupProbe` HTTPS
`/health` on port 8000, `periodSeconds: 10`, `timeoutSeconds: 1`,
`failureThreshold: 240`; the patch was UID-tested. The controller's replacement
pod re-downloaded and loaded the model, reached Ready with all conditions true
at 2026-12-07T05:28:58Z, and had zero restarts. The adapter has not gained a
startup-probe setting.

Runtime reported vLLM `0.31.0+rhaiv.8`; the image digest matched the documented
`6685c...` reference. The rendered arguments were preserved: TP2,
max-model-len 2176, max-num-seqs 256, max-num-batched-tokens 8192, block-size
64, GPU utilization 0.9, and prefix caching on.

Inference was verified with `python urllib` from the `main` container through
the actual internal Service over HTTPS on port 8000, with TLS verified against
`service-ca.crt`: `POST /v1/chat/completions` for `Qwen/Qwen3-32B` with
`temperature: 0`, `max_tokens: 64`,
`chat_template_kwargs.enable_thinking: false` and the prompt
"Reply with exactly: TP2 inference works" returned HTTP 200 with content
"TP2 inference works" and usage `prompt_tokens: 20`,
`completion_tokens: 5`, `total_tokens: 25`. The first attempt on the default
443 timed out; inspecting the Service identified port 8000, and the retry
succeeded.

Cleanup used the verified UID: a normal `oc delete` of the
LLMInferenceService completed, the generated Deployment and Service were gone,
and `oc wait --for=delete` for the replacement pod succeeded. The private API,
web and plugin remain running.

This is a completed smoke lifecycle, not proof of performance accuracy or of
all serving modes. The runtime-versus-evaluated vLLM version policy remains
pending. The UI's 10-minute default startup failure is distinct from the
successful runtime after the manual, user-authorized 40-minute override. No
cluster-action record was made (the user declined); this is integration
verification documentation only.

The December 4 digests above remain the rollback baseline for the web and
plugin. Deployment and rollback commands are in
[`integrations/janus-aisimulators/README.md`](../integrations/janus-aisimulators/README.md).
