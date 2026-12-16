# Embedded deployment verification

Open checks and dated live-run records for the channel described in
[embedded deployment](embedded-deployment.md). This is evidence, not the
contract; the behaviour is in that document.

## Remaining integration verification

### Team decision pending: align evaluated and deployed vLLM versions

**Status: discussion proposal, not an agreed implementation requirement.**
Defer changes to image defaulting and version-matching behavior until the team
reaches consensus. The current explicit-image implementation remains in place.
Tags are now accepted in the local implementation alongside digest references,
per user request. They are forwarded unchanged, not resolved or version-matched.
This tag support has not yet been exercised in a live cluster.

Leaving the image empty deploys whatever the platform's serving template
selects, which may be a different vLLM version from the one used to evaluate the
recipe; the review states that the runtime version is unknown at render time.
The team needs to decide whether the cluster runtime or the evaluated recipe
should drive image selection, what constitutes a sufficient version match, and
how unknown or unsupported versions should be handled.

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
- Update the dialog, deploy request contract, renderer, review warnings and
  tests for verified inheritance, explicit overrides, mismatches, unknown
  versions, unsupported backend versions and changed template resolution.

### Pending live checks

1. When GPU capacity is available, verify create, scheduling, runtime readiness
   and inference on a real cluster. The live dry-run is automated in
   `e2e/embedded/embedded-live.spec.ts`, and the review it exercises is described
   in [the deployment flow](embedded-deployment.md#deployment-flow); create is
   not.
2. Extend the resource mapper for hardware profiles and topologies beyond the
   tensor-parallel aggregated and disaggregated layouts it renders today.
3. Verify the framed site under the dashboard's real OAuth session: login
   redirects, third-party cookie policy, and assets loading from the site's own
   origin rather than the dashboard's.

## Verification record

The records below describe the earlier browser-rendered review and the images
that carry it, in a private registry that is not published. Digests are kept so
a holder of those images can identify the build; the registry path is not part
of the record. They remain valid as evidence for the handshake,
`dryRun=All&fieldValidation=Strict` review, RBAC projection and live lifecycle
they describe; the review payload has since moved to the object the service
renders.

### 2026-12-14 embedded review against the live CRD

`e2e/embedded/embedded-live.spec.ts` ran in Chromium through `kubectl proxy`
against a development cluster as `system:admin`:

- The capability probe read discovery, the project list and the per-project
  access reviews, and answered `deploy: true` in about a second.
- Review posted the object the renderer produced to the create collection of a
  project the caller could create in, as
  `.../llminferenceservices?dryRun=All&fieldValidation=Strict`, and the API
  server accepted it, so the rendered object is admissible under the installed
  `serving.kserve.io/v1alpha2` CRD with the calling user's permissions.
- The target project held no `LLMInferenceService` before or after the run. The
  proxy forwards only reads, access reviews and dry runs.
- The adapter's posts were exactly one dry run plus access reviews; nothing was
  persisted.

### 2026-12-04 live verification

Verified in Chrome on December 4, 2026 (host date; December 5 UTC). Both
`configiq` Deployments had one updated, available and Ready replica. The web
runtime then used the superseded `CONFIGIQ_MODE` configuration and trusted
`https://rh-ai.apps.example.com`. The existing OAuth protection and external
backend URLs remain in use.

| Component | Tag | Deployed digest |
| --- | --- | --- |
| Web | `web-rhoai-20261204` | `sha256:b93f5826dde292ca6001eb78ee60d72dc32415c5d87490e3994ca13f26f98d5c` |
| Plugin | `ui-rhoai-20261204-r2` | `sha256:1266657bcb2da5931590e244bac05dd14939d5c92a7233c3cfd1bca60d20a9c9` |

These images include uncommitted work on the adopted branch, based on `a2e71cc`.
The container build cannot resolve the external worktree gitdir, so its version
endpoint reports commit `unknown`; the deployed image digests identify the build.

Chrome verified:

- Validated parent capability discovery and project permission checks.
- A real Predict performance result for `Qwen/Qwen3-8B`, aggregated, TP=1.
- Explicit project `configiq`, one H200 GPU per replica, 8 CPU cores and
  32 GiB host memory supplied to the review.
- Dashboard POST with `dryRun=All&fieldValidation=Strict`; the proxy returned
  HTTP 200 with a `serving.kserve.io/v1alpha2` `LLMInferenceService` body.
- Review manifest and warnings rendered; Create remained disabled without
  acknowledgement.
- No create requests attempted, no observed Authorization headers to the web
  origin, and no browser page errors on the successful run.

The cluster had no free GPUs. Verification stopped before submit.
The named preview `configiq/configiq-aggregated-dryrun` was confirmed absent.
Admission does not prove that the selected runtime image matches the evaluated
vLLM version, that resources will schedule, or that inference will succeed.

The initial plugin image failed startup with HTTP 403 because copied local
bundle files were not readable by the arbitrary OpenShift UID. The container
now excludes local plugin output from its build context and explicitly makes
generated static assets readable. Local UID 12345 readability and the subsequent
OpenShift rollout passed.

Observed limitations:

- Recommendations reporting TP=2 and expert TP=1 were rejected by the then-strict
  mapper, including the tested dense Qwen recommendations. The mapper has since
  moved into the service, which refuses a layout it cannot express and reports
  the reason.
- Some catalog requests intermittently returned 502 during verification.
  Explicitly selecting H200 from the loaded catalog allowed the successful
  prediction run. This external-catalog behavior remains unresolved.

Sanitized local evidence:
`/tmp/opencode/configiq-browser/rhoai-live-result.json` and
`/tmp/opencode/configiq-browser/rhoai-live-review.png`.

### 2026-12-06 private API build

The parent built and pushed three images to the same private registry:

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
UID/GID `10001:0` passed: `GET /systems` returned 200. The facts the review used
now arrive with the evaluated answer as `include=model_info`. Server-side
dry-run of the Deployment and Service also passed.

The `configiq-aisimulators` Deployment and ClusterIP Service, the web image and
the plugin image all rolled out successfully. The deployed web completed a live
recommend dry run (request `size_ddb7d7f8d585`): `Qwen/Qwen3-32B` sized at
2 GPUs, 1 replica, TP2/ETP1/EP1; all catalog calls returned 200; the dashboard
dry run returned 200 in a developer project; the review rendered. The run produced no
page errors, no web authorization headers, and no creates.

This confirmed the sizing, catalog, model-facts and review dry-run path on
2026-12-06.

### 2026-12-07 live lifecycle

The opt-in UI helper (`CONFIGIQ_CREATE=1`) then created
`configiq/configiq-qwen32b-tp2-smoke` (UID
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
at 2026-12-07T05:28:58Z, and had zero restarts. The renderer now derives that
budget from the model source and weight size instead of waiting for the default
to expire.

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
pending. No cluster-action record was made (the user declined); this is
integration verification documentation only.

The December 4 digests above remain the rollback baseline for the web and
plugin.
