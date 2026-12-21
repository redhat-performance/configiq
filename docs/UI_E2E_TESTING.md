# Tested-model UI regression tests

Playwright covers the browser-to-AISimulators gap in [issue #186](https://github.com/redhat-performance/configiq/issues/186).

## Coverage

Breadth follows the branch, not the release host: the commit-tracking dev
deployment carries the large suites, and the release-tracking production host
gets a small sanity check.

- The dev nightly suite has 507 cases: 470 tested-model cases, the 35 alternate-simulator cases, and the 2 dashboard checks. The tested-model cases are the same 270 baseline cases and 200 extra control cases, using one selected GPU per model. The workflow run number rotates the extra cases through workloads; all shards in a run use the same rotation. The baseline still covers every tested model and workload each run.
- The dev weekly suite runs the full 2,937 scheduled cases: the same 35 alternate-simulator cases and 2 dashboard checks, plus 2,900 tested-model cases. Each of the 10 approved models on all nine workloads and all 10 GPU systems in Predict, KV cache, and Recommend latency sizing at Small (10) concurrency (2,700 baseline cases). Each model also runs the other four concurrency choices on those three paths, all five capacity choices, throughput demand, and both Pareto modes on one rotated workload/GPU pairing per control (200 extra cases).
- The release sanity suite on `https://configiq.io` has 38 cases: the 2 dashboard checks and 36 sanity cases. It runs the built-in Default workload on one sampled GPU per approved model in Predict, KV cache, and Recommend latency sizing, plus one capacity, one throughput-demand, and one Pareto case. It also runs Predict and KV cache once for every other simulator the deployed catalog advertises. It is deliberately small: the heavy matrices belong on dev.
- The full matrices remain available for manual runs: 20,700 release-site cases (all GPU systems) and 2,070 dev cases (one sampled GPU per model). They cross each tested model, workload, and selected GPU with all five concurrency presets where applicable, plus the capacity, demand, and Pareto paths. Each case starts in a new browser context and compares its outgoing request and rendered result or error with the current API response. The tests do not judge the API's sizing accuracy.

Every live workflow resolves the deployed build from `/api/version` before
running any case, then checks out that commit. Specs and deployment therefore
describe the same code even when a host deploys asynchronously; a deployment
that reports no build metadata fails the preflight with one clear message
instead of thousands of assertion differences.

`/api/version` reports `version`, `gitCommit`, `instance`, and `bootedAt`. The
commit names the build; the instance and boot time name the process answering.
A host that follows `main` is replaced by `podman auto-update` without
announcing it — sometimes with a new commit, and sometimes with the same commit
rebuilt and restarted — and a replacement drops the SSE streams and catalog
responses a case depends on. The public name can also resolve to more than one
host of the same build, so the pinned value is the build: two processes serving
the same commit are not a change, and a case that simply lands on the other host
is not either. A commit change, or a case whose after sample came from a process
that started while it ran, is.

- Workload presets set ISL, OSL, and a shared prefix. Predict and KV cache send each concurrency preset as `batch_size` and `max_batch_size` respectively; KV cache sends `max_num_tokens = isl + osl`. These are test inputs for memory estimation, not a claim that the KV page implements the same workload semantics as Predict or Recommend.
- A case runs against the simulator the deployed catalog marks as its default, and checks that both the request and the response name it. The release sanity suite additionally runs Predict and KV cache for each other simulator the catalog advertises, choosing the model and GPU system from that simulator's own catalogue rather than the tested-model matrix: it prefers a model the simulator prices and a GPU system the matrix already covers, then a widely published small model and the largest device, so the case does not depend on a sizing search. A response from another simulator fails; a simulator the deployment does not advertise cannot be selected, so there is nothing to check.
- Recommend compares GPU count, memory, and the goal-specific result tile with the current API response. Throughput-demand requests carry an arrival rate instead of concurrency; capacity requests have no latency target. Pareto sweeps carry neither an arrival rate nor concurrency, and the tests compare the rendered candidate table or error with the response. Capacity and Pareto cases check that the control is unavailable and skip the API comparison when the deployed catalog does not advertise that capability. The release sanity suite fails instead of skipping, because a release that drops a capability is a regression.
- When browser settings explicitly contain a backend version, the tests check that the UI sends that version. Otherwise, they check that the request omits `backend_version` so the API can resolve its default. The live tests do not pin a version such as `0.27.1`.
- The larger tested models use fixed TP and EP test inputs entered through the parallelism controls. Some model/GPU combinations may be unsupported or need different topology settings; the tests check that the UI displays the API's error state for these cases. The test inputs are not sizing formulas or recommendations.

The counts follow the deployed catalog: the alternate-simulator cases exist for each simulator it advertises beyond the default. Confirm them with `npx playwright test <specs> --list` (set `PLAYWRIGHT_BASE_URL` and the matrix variables the workflow sets) rather than trusting this page.

How the assertions find the UI, so a UI change does not break them by accident:

- An error is found by its alert heading, not by loose text. A PatternFly inline alert prefixes its heading with screen-reader text naming the severity (`Warning alert: No valid configuration found`), so `alertTitle` in `e2e/live-ui.ts` matches the title at the end of the heading. Matching the whole text with `getByText(..., { exact: true })` finds nothing.
- A result tile is found by its `data-testid` when its label changes with the request. The Recommend throughput tile is `recommend-throughput`: a demand result labels it "Replay output throughput", the other goals "Throughput", and the value is the same field either way.
- Pages open through `openPage`, which fails on a 5xx from the host with a message naming the cause. See [A page or a whole shard returns 503](#a-page-or-a-whole-shard-returns-503).

The `backend_version` in these requests is the inference backend version (for example, vLLM 0.27.1). The aisimulate SDK version is a separate server dependency pinned in `services/aisimulators/pyproject.toml`.

The live Predict performance tests compare displayed weight, KV cache, TTFT, TPOT, and throughput with the real response; KV cache tests compare displayed byte counts with `/api/memory` when supplied. Recommend sizing checks the streamed sizing response. When the API returns an error, the tests check for the corresponding UI error state. These tests compare against the current response rather than fixed performance numbers. Failed runs retain a screenshot, Playwright trace on retry, and request and response JSON where applicable.

The suite is UI detection infrastructure for issue #186. It does not change calculator behavior or validate AISimulators sizing accuracy. UI mismatches should be filed and fixed separately, with their model, workload, GPU system, request, response, and trace attached.

## Run manually

Install dependencies and the Chromium browser:

```bash
npm ci
npx playwright install chromium
```

Run the scheduled-size suites locally:

```bash
PLAYWRIGHT_BASE_URL=https://configiq.dev npm run test:e2e:scheduled:full
PLAYWRIGHT_BASE_URL=https://configiq.dev npm run test:e2e:scheduled:sample
PLAYWRIGHT_BASE_URL=https://configiq.io npm run test:e2e:sanity
```

Run the full matrices manually, one sampled GPU per model on dev or every GPU
on the release host:

```bash
PLAYWRIGHT_BASE_URL=https://configiq.io npm run test:e2e:live
PLAYWRIGHT_BASE_URL=https://configiq.dev npm run test:e2e:dev-full
```

For a smaller manual check, add a `--grep` filter to either scheduled command:

```bash
PLAYWRIGHT_BASE_URL=https://configiq.dev npm run test:e2e:scheduled:sample -- --grep 'RedHatAI/gemma-4-26B-A4B-it-FP8-dynamic'
```

Local scheduled runs use rotation zero by default. Set `PLAYWRIGHT_MATRIX_ROTATION` to a non-negative integer to rotate the extra pairings; the GitHub workflows set it to their run number.

To split a manual run across machines, run one shard number per machine:

```bash
PLAYWRIGHT_BASE_URL=https://configiq.dev npm run test:e2e:scheduled:full -- --shard=1/12
```

All three live workflows first resolve the deployed build from
`/api/version` and check out that commit, so the specs match the code being
tested. The preflight samples until three consecutive answers report the same
commit, waiting up to five minutes, so a run never starts in the middle of a
rollout. Each shard repeats that check and stops if the build changed before it
began.

While a shard runs, every case samples `/api/version` immediately before and
after it. A case whose after sample came from a process that started while it
ran crossed a restart, and a case that ran across a commit change crossed a
rollout; either way its result describes no single build, and a run that passed
while the build changed did not verify one build either.
`scripts/classify-e2e-drift.mjs` joins those samples with the Playwright JSON
report and reports the shard as **in transit** rather than as a failure. A
failure that completed before the first change stays a real failure, so drift
cannot hide one. When a shard cannot produce that classification — a deployed
build that predates the samples, or a classifier that could not read the
report — a failing shard also stays a real failure, since drift cannot be
attributed without per-case evidence. Release sanity has no per-case
classifier: it checks the build before and after the suite, so a commit change
or an unreachable host fails the run, while a same-commit restart alone neither
aborts nor fails it.

The dev nightly and weekly workflows answer an in-transit run by dispatching a
fresh attempt, reusing the original matrix rotation, and then cancelling the
aborted run; only one retry is dispatched per run. The release sanity workflow
keeps the hard failure: `configiq.io` only moves on release, so a release host
that changes mid-run is an incident, not a scheduling accident. The preflight
also reports when the triggering ref and the deployed commit differ.

- The **dev nightly** workflow runs at 2:00 a.m. every day in `America/New_York` and can also be started manually. It targets `https://configiq.dev` (the `:dev` images) and splits the 507 sampled cases into six Playwright shards, with at most three shard jobs at a time; each job runs two browser workers.
- The **dev weekly** workflow runs at 8:00 a.m. Saturday in `America/New_York` and can also be started manually. It targets `https://configiq.dev` and splits the full 2,937 scheduled cases into 12 Playwright shards, with at most three shard jobs at a time.
- The **release sanity** workflow runs at 6:00 a.m. Saturday in `America/New_York` and can also be started manually. It targets `https://configiq.io` (the `:latest` images) and runs the 38 sanity cases in one job with a single browser worker so the production service sees only light, sequential load. Unlike the matrices, it requires each case to complete: an API error fails the run instead of being accepted as an unsupported pairing. The one exception is a model whose Hugging Face repository is gated for the deployment. That case still checks that the API's error reaches the UI, accepts only the known credential failure (any other error fails the run), and the report marks it `known-unavailable`.

Each nightly shard has a three-hour timeout, each weekly shard six hours, and the release sanity job one hour; every job retries a failed test once in CI. An in-transit shard uploads `test-results/deploy-drift.json`, and the run's `verdict` job merges those shard reports before deciding whether to dispatch a retry. A local scheduled run uses the same selection without sharding. The local Playwright process drives the deployed UI; it does not start a local ConfigIQ server or API.

## When a case fails

Open the `tested-model-ui-dev-<run ID>-<shard>` (nightly), `tested-model-ui-dev-full-<run ID>-<shard>` (weekly), or `release-sanity-ui-<run ID>` (production) artifacts on the GitHub Actions run page. Each contains `test-results/` (failure screenshots, traces on retry, and request/response JSON) and `playwright-report/` (the HTML report). Local runs write these folders at the repository root; they are ignored by Git. The failed test name identifies the model, workload, and GPU system; a case that checks several simulators wraps each in a named step, and its request and response files carry the simulator in the file name. Compare the request JSON with the selected UI values and the response JSON with the visible result or error; the trace shows browser interaction and network calls.

If the preflight fails before any test starts, the deployment is not reporting
the build the specs expect. Check `/api/version` on the host and deploy the
matching image; do not rerun the matrix hoping for a different result.

### A page or a whole shard returns 503

A failure whose screenshot or `error-context.md` shows `503 Service Temporarily
Unavailable` (nginx) is the host refusing the request, not the application. Many
cases failing with "element not found" at once, on pages that render fine by
hand, is the same thing. The hosts limit requests per client address, and a
Playwright run is one address (a GitHub runner) driving a real browser.

Check the host, not the test: the public names resolve to a regional host in
each environment (`us` and `eu` for `.dev` and for `.io`), so check the one that
answered.

```bash
ssh root@us.configiq.dev 'grep limiting /var/log/nginx/error.log | tail'
# limiting requests, excess: 50.290 by zone "webapp_page_limit", client: <runner IP>
```

The `client` and the time identify the run. The zones, their rates, and why
Next.js prefetch requests are not counted are documented in the `configiq-deploy`
repository (`AGENTS.md`, "Request limits"). A page load sends a dozen or more
prefetch requests at once, which exceeded the limit in December 2026 and failed
the dashboard and Predict cases intermittently on both environments; the
prefetch exemption fixed it.

Do not add retries to hide a 503. If the logs show a limit refusing a normal page
load again, fix the limit.

