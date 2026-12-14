# Private AISimulators on Janus

The public `https://aisimulators.configiq.dev` service cannot be updated for
this work, so Janus's ConfigIQ web deployment uses a private, CPU-only copy of
AISimulators inside the `cp-configiq` project. Only the web deployment's
`AISIMULATORS_GATEWAY_URL` changes; `AICOSTINGS_GATEWAY_URL` and all public
services remain external.

`aisimulators.yaml` contains the minimal Deployment and ClusterIP Service. It
creates no Route, Ingress, ServiceAccount, Secret, RBAC, or GPU request.

## Current state (2026-12-07)

The parent built and pushed all three images to
`quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq`:

| Component | Digest |
| --- | --- |
| API, tag `api-rhoai-20261206-model-facts` | `sha256:57aeda948fbb6b686cb9d33421d56428fbaf74b6b4d53ddb801391bf4aa47270` |
| Web, 2026-12-06 build | `sha256:f17d2dda4d2b88b0c8b7914b09d9c570f2b1cc10ecdf4fd7da70173d46a630dd` |
| Plugin, 2026-12-06 build | `sha256:e9f65323f841521be0cd41e15c41adb79104688f1ad62c5470cb2284b7202f2b` |

Facts-include pending rollout: current source carries a model's architecture
facts with the evaluated answer as `include=model_info`; there is no separate
facts route. The digest and tag above, and the running Deployment, still expose
the historical `/deploy/model-facts` endpoint and no `model_info` section.
Rebuild and roll out the API and web together; the old and new contracts do not
overlap.

The API image is the temporary overlay described below, built on the published
`ghcr.io/redhat-performance/aisimulators` 0.5.2 digest
`sha256:3be1927ade19744998828a5f50f56d9f8ac0ea4b3c7e91c2f837c2f95ccfb451`
(label revision `a2e71cc8f36243add966f73daacff64f1cc2c1cf`, the exact worktree
base).

Pre-deployment container checks passed with networking disabled and an
arbitrary UID/GID `10001:0`:

- `GET /systems` returned 200.
- `POST /deploy/model-facts` (historical endpoint in this image) for
  `Qwen/Qwen3-32B` returned 200 with a dense verdict.

Server-side dry-run of the Deployment and Service passed before creation. The
parent then created the `configiq-aisimulators` Deployment and Service in
`cp-configiq`, and all three API/web/plugin rollouts succeeded.

The deployed web completed a live recommend dry run (request
`size_ddb7d7f8d585`): `Qwen/Qwen3-32B` sized at 2 GPUs, 1 replica,
TP2/ETP1/EP1; all catalog calls returned 200; the dashboard dry run returned
200 in `thibrahi-dev`; the review rendered. The run produced no page errors, no
web authorization headers, and no creates.

The opt-in UI helper (`CONFIGIQ_CREATE=1`) then created
`cp-configiq/configiq-qwen32b-tp2-smoke` (UID
`bb974cc1-61ae-49fa-88cf-f5508863fc0b`) from a fresh recommend request
`size_fe29255f1f6f`: `Qwen/Qwen3-32B`, TP2/ETP1/EP1, 1 replica, 2 GPUs, with no
page errors, blocked writes, or web Authorization headers. Evidence:
`/tmp/opencode/configiq-browser/rhoai-create-result.json` and
`rhoai-create-receipt.json`.

The first start downloaded the model for 1226 s (~20 min 26 s). The UI/template
default startup probe window (60 × 10 s) expired and killed main while it was
loading 6/17 shards. With explicit user approval, the parent patched only that
test resource's source LLMInferenceService startup probe to HTTPS `/health` on
port 8000, `periodSeconds: 10`, `timeoutSeconds: 1`, `failureThreshold: 240`
(40 minutes); the patch was UID-tested. The replacement pod re-downloaded and
loaded, reached Ready with all conditions true at 2026-12-07T05:28:58Z, and had
zero restarts. The adapter has not gained a startup-probe setting.

Runtime reported vLLM `0.31.0+rhaiv.8`; the image digest matched the documented
`6685c...` reference. The rendered arguments were preserved: TP2,
max-model-len 2176, max-num-seqs 256, max-num-batched-tokens 8192, block-size
64, GPU utilization 0.9, and prefix caching on. Inference for `Qwen/Qwen3-32B`
from the `main` container through the actual internal Service over HTTPS on port
8000, with TLS verified against `service-ca.crt`, sent
`POST /v1/chat/completions` with `temperature: 0`, `max_tokens: 64`,
`chat_template_kwargs.enable_thinking: false` and the prompt
"Reply with exactly: TP2 inference works"; it returned HTTP 200 with content
"TP2 inference works" and usage `prompt_tokens: 20`, `completion_tokens: 5`,
`total_tokens: 25`. The first attempt on the default 443 timed out; selecting
port 8000 succeeded.

Cleanup used the verified UID: a normal `oc delete` of the LLMInferenceService
completed, the generated Deployment and Service were gone, and
`oc wait --for=delete` for the replacement pod succeeded. The private API, web
and plugin remain running.

This is a completed smoke lifecycle, not proof of performance accuracy or of
all serving modes. The runtime-versus-evaluated vLLM version policy remains
pending. The UI's 10-minute default startup failure is distinct from the
successful runtime after the manual, user-authorized 40-minute override. No
cluster-action record was made (the user declined); this is integration
verification documentation only.

## Build

The normal build is the full service image from
`services/aisimulators/Containerfile`. That build pre-warms the AISim dataset
from Hugging Face. When that fetch is rate-limited, use the temporary overlay
instead; it starts from the published 0.5.2 image and replaces only the Python
API package. The 2026-12-06 API image was built this way:

```bash
podman build -f integrations/janus-aisimulators/Containerfile \
  -t quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq:api-rhoai-20261206-model-facts .
podman push \
  quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq:api-rhoai-20261206-model-facts
```

Build context is the repository root. The overlay base is
`ghcr.io/redhat-performance/aisimulators@sha256:3be1927ade19744998828a5f50f56d9f8ac0ea4b3c7e91c2f837c2f95ccfb451`
(`0.5.2`, revision `a2e71cc8f36243add966f73daacff64f1cc2c1cf`, the exact
worktree base). It already contains the pre-warmed dataset, released Python
dependencies, BLIS, kustomize, the llm-d vendor tree, environment, and `CMD`;
the overlay copies only `services/aisimulators/tools/api_service`.

The overlay is valid only while `services/aisimulators/pyproject.toml`,
`services/configiq-py`, and `services/scripts/install-deps.py` are unchanged
from that base. They currently have no diff from
`a2e71cc8f36243add966f73daacff64f1cc2c1cf`. If any of them changes, the full
build is required.

## Runtime shape

- Image: `quay.io/rh-ee-thibrahi/rhoai-community-plugin-configiq@sha256:57aeda948fbb6b686cb9d33421d56428fbaf74b6b4d53ddb801391bf4aa47270`
  (`api-rhoai-20261206-model-facts`), the overlay built above. The manifest pins
  this digest, not the tag.
- Replicas: 1 pod, 2 uvicorn workers (the image's own `CMD`).
- Port: `7860`.
- Probes: `/systems`, the same endpoint the image's `HEALTHCHECK` uses. The API
  has no dedicated readiness route, and `/systems` reads the pre-warmed local
  catalog rather than calling Hugging Face.
- Security: arbitrary OpenShift UID (`runAsNonRoot`, no fixed UID), `DROP ALL`
  capabilities, no privilege escalation, `RuntimeDefault` seccomp, and no
  mounted service-account token.
- Pull credentials: the pod reuses the existing `configiq-web` ServiceAccount,
  which already references the namespace's `configiq-quay-pull` secret. No
  credential is copied into this manifest.

## Resources

| | CPU | Memory |
| --- | --- | --- |
| Requests | `500m` | `1Gi` |
| Limits | `2` | `4Gi` |

`/tmp` is an emptyDir with a `1Gi` limit. The image pre-warms its AISim data
under `/app/.cache/aisim/data` and sets `AISIM_DATA_OFFLINE=1`; do not override
either variable. The emptyDir is for Python/uvicorn temp files and deployment
artifact rendering, including the llm-d bundle. The memory limit matches the
image's `AISIM_DATA_MAX_BYTES` cap; raise the limit if worker RSS approaches it.

## Deploy (parent)

Prerequisite: the API image is built and pushed, and the manifest's digest
matches it. The manifest already pins the 2026-12-06 digest above; confirm it
before applying or re-applying.

```bash
oc apply -f integrations/janus-aisimulators/aisimulators.yaml
oc rollout status deployment/configiq-aisimulators -n cp-configiq
```

Check the service locally without exposing it:

```bash
oc port-forward -n cp-configiq svc/configiq-aisimulators 7860:7860
curl -fsS http://127.0.0.1:7860/systems >/dev/null && echo ready
```

Then switch only the web backend URL:

```bash
oc set env deployment/configiq-web -n cp-configiq \
  AISIMULATORS_GATEWAY_URL=http://configiq-aisimulators.cp-configiq.svc.cluster.local:7860
oc rollout status deployment/configiq-web -n cp-configiq
```

Verify the web pod received it:

```bash
oc exec -n cp-configiq deploy/configiq-web -c web -- \
  printenv AISIMULATORS_GATEWAY_URL
```

In the dashboard, load the catalog and run one prediction so the catalog path
and `/predict` are both exercised against the internal service.

## Rollback

Revert the web backend first, and wait for that rollout before deleting
anything:

```bash
oc set env deployment/configiq-web -n cp-configiq \
  AISIMULATORS_GATEWAY_URL=https://aisimulators.configiq.dev
oc rollout status deployment/configiq-web -n cp-configiq
```

Only after the web deployment is ready on the external URL may the private copy
be removed:

```bash
oc delete deployment/configiq-aisimulators service/configiq-aisimulators \
  -n cp-configiq
```

Deleting the private Deployment and Service has no effect on the public
`https://aisimulators.configiq.dev` service or on `AICOSTINGS_GATEWAY_URL`.

## Gotchas

- The image must include the build-time AISim data pre-warm. Running the
  service from a bare Python environment instead asks Hugging Face for the
  op-latency dataset on first use; that path is rate-limited and can stall
  startup or requests. The manifest keeps the image's `AISIM_DATA_OFFLINE=1`
  and `AISIM_DATA_CACHE` values.
- `HOME`, `TMPDIR`, and `XDG_CACHE_HOME` point into the writable `/tmp`
  emptyDir because the pod runs under an arbitrary UID.
- Bundled catalog model configs ship in the SDK, so normal catalog and
  prediction requests do not need internet egress. A run that asks for a model
  id for a model that is not bundled and supplies no config still fetches
  `huggingface.co` for the evaluation itself; `include=model_info` then reports
  the facts as unavailable with a reason, because the fetched config cannot be
  pinned to the run. A local checkpoint directory is likewise unavailable:
  its files can change before or during the run. ConfigIQ web normally supplies
  the config for custom models; on BLIS that supplied config is not the
  simulator's input, so the facts are explicitly unavailable there too. No
  Hugging Face token is configured here, so gated models depend on the caller
  supplying config metadata.
- `/deploy` renders artifacts under `/tmp`; the llm-d target is the largest
  writer. If artifact creation is used heavily, watch the emptyDir and its
  `1Gi` limit.
- No Route or Ingress is created. Reach the API only from inside the cluster or
  through a local `oc port-forward`.
