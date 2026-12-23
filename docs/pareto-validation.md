# Pareto frontier — AISim and BLIS validation

Validation of the `objective=pareto` topology-design feature against the real
aisimulate SDK (v0.13.0 wheel). The goal was not "does it run" but "are the
numbers physically correct" — every output was checked against a known physical
expectation. BLIS is validated on its own measured runs and reports
`sweep.algorithm="screened_enumeration"`; see [BLIS sweeps](#blis-sweeps) below.

**How it was run:** the aisimulators service was run locally in an x86 container
with the pinned aisimulate wheel; requests went through `POST /recommend` with
`objective=pareto`. (Apple Silicon runs the wheel under x86 emulation, so wall
times below are emulation-slow and not representative of production.)

## Matrix sweep — scaling laws

Seven model × GPU × workload cells, loose SLA so throughput (not feasibility)
is the comparison axis. `maxTPG` = best throughput per GPU, `maxTPU` = best
throughput per user, both from the feasible set.

| Model | GPU | Workload | maxTPG (tok/s/GPU) | maxTPU (tok/s/user) |
|---|---|---|---|---|
| Qwen3-0.6B | H200 | chat | 22,207 | 214 |
| Qwen3-8B | H200 | chat | 6,513 | 182 |
| Qwen3-30B-A3B (MoE) | H200 | chat | 7,689 | 80 |
| Qwen3-8B | B200 | chat | 12,214 | 209 |
| Qwen3-8B | H100 | chat | 5,568 | 153 |
| Qwen3-8B | H200 | RAG (ISL 8k) | 1,286 | 172 |
| Qwen3-8B | H200 | coding (ISL 4k) | 3,233 | 144 |

Checks, all passing:

- **Model scaling** (H200/chat): 0.6B (22.2k) ≫ 8B (6.5k) tok/s/GPU. Larger dense
  model → lower per-GPU throughput.
- **MoE sparsity captured**: 30B-A3B (7.7k) beats dense 8B (6.5k) — correct,
  because the MoE activates ~3B params/token, so per-token compute is near a 3B
  dense model, not a 30B one. The simulator is not treating it as 30B dense.
- **Hardware ordering**: B200 (12.2k) > H200 (6.5k) > H100 (5.6k); B200 ≈ 1.9× H200.
- **Context scaling** (8B/H200): chat ISL1024 (6.5k) > coding ISL4096 (3.2k) >
  RAG ISL8192 (1.3k). Monotonic with prefill work.
- **The frontier is a real trade-off**: in every cell the max-per-GPU config
  sits at low per-user throughput and vice-versa (e.g. 8B/H200: max-TPG at 29
  tok/s/user, max-TPU at 2.3k tok/s/GPU). That anti-correlation is the actual
  batching-vs-interactivity tension a Pareto frontier should show.

## Heavy regime — disagg emergence

Large models + long context + 16-GPU budget push disaggregated (P/D) topologies
onto the frontier:

| Scenario | Frontier points | agg | disagg |
|---|---|---|---|
| 32B / H200 / RAG | 7 | 3 | 4 |
| 30B-A3B / H200 / RAG | 11 | 7 | 4 |
| 32B / H200 / coding | 5 | 2 | 3 |

Disagg points use 6–15 GPUs — the scale where splitting prefill and decode pools
pays off. For 32B/RAG, disagg e2e latency (24.1s) is well below agg (38.1s),
which is exactly why disagg wins a frontier region here.

## P/D transfer-delay modeling

The decisive test: sweep `kv_transfer_bandwidth` on the disagg-heavy 32B/RAG
scenario. If transfer is truly modeled, **disagg** latency responds to bandwidth
while **agg** (no P/D transfer) stays invariant.

| bw (GB/s) | AGG e2e (control) | DISAGG e2e | DISAGG TTFT |
|---|---|---|---|
| 5 | 38,132 | 24,293 | 12,450 |
| 25 | 38,132 | 24,165 | 12,296 |
| 200 | 38,132 | 24,139 | 12,265 |

- **Control holds**: AGG e2e and TTST are byte-identical across all bandwidths —
  bandwidth never leaks into aggregated serving.
- **Disagg responds monotonically** in the correct direction: more bandwidth →
  lower e2e and TTFT.
- **Magnitude matches `transfer_time ∝ 1/bandwidth`** (the real physics): the
  latency drop from 5→25 is ~5× the drop from 25→200. Predicted ratio
  (1/5−1/25)/(1/25−1/200) = 4.57; observed e2e 4.92, TTFT 4.97. Near-match to
  the 1/bw curve is strong evidence the SDK computes transfer time as
  `KV_bytes / bandwidth`, not a flat penalty.

Absolute magnitude is small (hundreds of ms over a 40× bandwidth range) because
Qwen3-32B's GQA keeps the KV cache small (~0.25 MB/token, ~2 GB for 8K context)
and transfer partially overlaps compute — physically consistent.

**Metric note for future tests:** transfer delay under `timing_mode:
destination_missing` shows up in **TTFT / e2e latency**, not in steady-state
`throughput_per_user` (a one-time transfer amortizes over the output length) and
not cleanly in `mean_ttst_ms`. Use `mean_e2e_latency_ms` / `mean_ttft_ms` as the
transfer-sensitive signal.

## ConfigIQ Pareto contract

The Pareto action answers two questions for one workload. It submits the sizing
recommendation and the frontier sweep concurrently and keeps both answers:

- the **sizing recommendation** (`objective=min_gpus`, or the visible goal's
  objective) names the configuration to deploy;
- the **sweep** (`objective=pareto`) reports how that workload trades
  throughput per user against throughput per GPU.

The sizing recommendation is collated into the sweep's candidate list. When the
sweep evaluated the same deployment (same mode, GPU count, and parallelism
widths), that row is marked as the recommendation. Otherwise the recommendation
is added as a row projected from the sizing response, using the GPU count,
topology, latency, and throughput the response reported. Either way it appears
once in the chart and once in the list, and its numbers are the sizing
response's numbers rather than a second prediction. Its frontier label follows
those displayed numbers (see Dominance authority). A sizing response that does
not report per-user or per-GPU throughput lists the recommendation without
plotting a point rather than plotting zero.

`Calculate` remains a sizing-only action and clears a displayed frontier.
Retrying the frontier panel re-runs both halves. When the sizing half fails, the
sweep still displays and no recommendation is marked; when the sweep fails, a
successful sizing result stays on the page.

Each evaluated candidate carries its own recorded command and input files in the
response's replay record, tagged with the candidate identifier. The **Save**
column in a candidate row copies that command and its input files as a
self-contained script, so the row's figures can be reproduced on a machine with
the simulator installed, and the package can be kept for later comparisons or
export. A row that matched the
sizing recommendation displays the sizing response's figures but keeps the
sweep's command; its control is labelled as the sweep command, because that
command reproduces the sweep evaluation, not the sizing numbers. The Debug
panel's Replay run lists the request-level commands; per-candidate commands are
reproduced from their candidate row instead of appearing in that list. A row the
service did not record a command for, including a row projected from the sizing
response, says so rather than copying a different command.

The contract below is what the UI and service rely on.

### Availability

Both simulators advertise `pareto` in `GET /backends`. AISim samples the
frontier with the SDK. BLIS has no native Pareto command, so the service
enumerates topology and closed-loop concurrency combinations, runs each through
BLIS, and computes the non-dominated set itself. Each result reports the
simulator that produced it; the UI surfaces an explicit unsupported/error
response rather than substituting the other simulator. There is no
cross-simulator frontier.

### Deployment modes

An AISim sweep searches both aggregated and disaggregated deployments (when
the window can hold more than one GPU). A workload may legitimately have no
feasible disaggregated point; that absence is reported, not hidden. Both modes
contribute candidates and frontier points when they are feasible.

A BLIS sweep searches disaggregated topologies only when the request names a
supported `fabric`; without one it is aggregate-only, even when the window holds
multiple GPUs. Absence of P/D points in that case is a deployment-mode
restriction, not a measured infeasibility.

### Automatic GPU window

The request has no GPU window fields; the service owns the range. For
AISim, a Pareto sweep resolves a model-aware window before sampling:

- **Floor** — the smallest aggregated worker shape that holds one full-context
  sequence (`min(shape.gpus_per_worker)` from the KV-feasibility enumeration).
  Aggregated is a valid floor for both modes because a disaggregated deployment
  replicates the full weights in both pools.
- **Ceiling** — `max(AISIMULATORS_MAX_CANDIDATE_GPUS, floor × 2)`. The
  configured value (default 1024) is a soft budget: it rises only when the fit
  floor needs the headroom.
- **First window end** — `min(ceiling, max(16, floor × 2))`, so a small model
  starts at the historical 16-GPU sweep while a large one starts at its own
  scale.

The resolved window is reported as `sweep.window_min_gpus` /
`sweep.window_max_gpus`, with `sweep.configured_max_gpus` and
`sweep.effective_max_gpus` alongside it; there is no user-facing window control.

Fit-floor discovery is bounded by `FIT_DISCOVERY_BUDGET_S` (default 15
seconds), independent of the GPU count. If no shape fits within that budget, or
the preflight estimate fails, the service logs the failure and uses the wide
`1 .. min(ceiling, 16)` fallback window rather than returning an early error.
BLIS uses the service candidate ceiling, further limited by its hardware
maximum; it does not resolve a model-aware floor.

### Budgets and sampler

| Setting | Default | Purpose |
|---|---|---|
| `PARETO_MAX_TRIALS` | 30 with a latency bound, 40 without | Total trial budget, split across searched deployment modes. A value set here applies to both |
| `PARETO_PARALLELISM` | 8 | Concurrent candidate evaluations. The SDK lowers it to the container's CPU quota and memory limit. |
| `PARETO_CANDIDATE_TIMEOUT_S` | 8 | Per-wave wall budget (applied per evaluation wave, not per candidate) |
| `PARETO_MAX_CONCURRENCY` | 2 | Concurrent sweeps per worker; excess returns 429 |
| `PARETO_ALGORITHM` | `random` | `random` or `bayesian` |
| `FIT_DISCOVERY_BUDGET_S` | 15 | Wall-clock budget for fit-floor discovery |
| `SWEEP_SEED` | 42 | Reproducible sampling and optimizer seed |

`bayesian` maps to `SeededBayesianBranchSampler`, which flips `jax_enable_x64`
process-wide. At the default budget of ~40 trials it gets only a few GPU
optimization rounds, so it is not the default. The trial budget is split across
aggregated and disaggregated modes via `divmod`, so `max_trials` is a total, not
a per-mode count.

For AISim's sampled sweep, `sweep.budget_exhausted` is a wall-clock
signal only. Pareto sampling has no wall-clock budget, so trial spend is
reported by `max_trials` and `evaluated` instead; `evaluated >= max_trials`
means the trial budget was spent, never that the search enumerated every
configuration. For BLIS's planned sweep, `budget_exhausted` reports whether the
wall-clock search time budget stopped the plan before it finished, independently
of `evaluated` and `max_trials`. The UI caption reads "sampled — not
exhaustive" for a sampled sweep and, for BLIS, says how many of the grid's
points ran and why the others did not, downgraded to the matching time-budget
warning when the search stopped early. The sizing goals' own searches still
enumerate their candidates and report `enumerate`.

### BLIS sweeps

BLIS drives closed-loop concurrency, so a sweep covers topologies at a ladder of
loads (`BLIS_PARETO_CONCURRENCY_LEVELS`, default `1,2,4,8,16,32,64`). For one
eight-GPU node and a two-node window that is 104 topologies (four aggregated TP
widths and 100 prefill/decode pool pairs) at seven loads: a grid of 728 runs.
Running all of it takes about three times the default time budget, and the
frontier is made of four to seven topologies, so the service plans which points
to run, deterministically, and computes `views.pareto_front` over throughput per
user and throughput per GPU from what ran.

1. **Idle workers (exact).** A pool cannot be busier than the requests in
   flight, so a point with more workers than concurrent requests measures the
   same throughput as the same topology without the surplus, on more GPUs. It is
   strictly dominated and is not run. On the recorded grids this is 154 of 728
   points, and none of them is on the true frontier.
2. **Anchors, then refinement (heuristic).** Every remaining topology runs at
   two anchor loads (the third and sixth of the ladder, 4 and 32 by default). A
   topology that another topology beats by more than 10% in both objectives at
   every anchor is screened out; the rest run the other loads, closest to the
   frontier first.
3. **SLA ladder.** With a strict SLA, a topology that clearly misses a latency
   bound at one load (by 5% or more) is not run at higher loads. TPOT and
   end-to-end latency never improve with load in BLIS's output; TTFT can dip by
   up to about 2%, which the margin absorbs.

Everything is a function of the grid and of the measured results, not of load or
timing, so the same request runs the same points. Runs go to worker threads and
the ledger is returned in the grid's order whatever order they finish in. Each
sweep takes simulator slots from one limiter per worker process, so two sweeps at
once share the same slots.

**Validation against the exhaustive grid.** Each full grid was run on a real
BLIS v0.26.0 build for a dense model (Qwen3-VL-32B on H200), a mixture-of-experts
model (Qwen3-30B-A3B on H100) and gpt-oss-20b on H100, and the planned sweep was
compared with the exhaustive plan under each request shape a sizing goal sends:
TTFT and TPOT bounds (loose and tight), an end-to-end bound (loose and tight),
and no SLA (the throughput-demand goal). In all 15 cases it returned exactly the
same frontier with no point that the full grid does not have, in 250 to 310 runs
against 340 to 574. A capacity goal offers no Pareto sweep. The regression tests
replay a recorded grid to keep this true.

The response reports `sweep.algorithm="screened_enumeration"`, `max_trials` (the
grid), `evaluated`, and why the rest did not run: `skipped_exact` (idle workers
and SLA ladder), `skipped_screened` (the heuristic), and `skipped_unrun` (the run
cap or time budget stopped the plan). `sweep.budget_exhausted=true` means the
time budget stopped it, so the frontier may be partial: on one core a plan of
about 250 runs does not fit in 30 seconds, and the sweep then reports a frontier
over the anchor loads only.

| Setting | Default | Purpose |
|---|---|---|
| `BLIS_PARETO_BUDGET_SECONDS` | 30 | Time budget; the smaller of this, the request's `search_budget_seconds` and 60 applies |
| `BLIS_PARETO_PARALLELISM` | 8 | Simulator processes at once, lowered to the container's CPU quota and to what half its memory limit holds at `BLIS_RUN_PEAK_BYTES` each |
| `BLIS_PARETO_MAX_RUNS` | 400 | Most runs one sweep starts; the plan is normally about 250 |
| `BLIS_PARETO_SCREENING` | `on` | `off` stops screening topologies out. The run cap and time budget still apply, so running every point that can be busy (574 of 728 on this grid, fewer under a strict SLA) also needs `BLIS_PARETO_MAX_RUNS` of at least that and time for it |
| `BLIS_PARETO_SCREEN_TOLERANCE` | 0.10 | How far a topology must be beaten in both objectives to be screened out |
| `BLIS_RUN_PEAK_BYTES` | 268435456 | Memory one simulator process may use (measured peaks are about 125 MiB) |

The last 10% of the time budget is kept for the decision-stage prediction. That
prediction is a separate limit: the pinned build's fitted artifact covers a small
set of models, and for a model outside it the response says so with
`front.reason_code = case_not_covered` and a plain `front.reason`. The covered
models are listed in the service README.

- BLIS includes P/D topologies only when the request names a supported `fabric`.
  The web client sends the simulator's announced default fabric. Without one,
  the sweep is aggregate-only.
- `target_request_rate` and `target_concurrency` are rejected: the sweep owns
  its load. `kv_transfer_bandwidth_gb_per_second` is also rejected, because BLIS
  models transfer through the fabric.
- Each candidate records `simulator="blis"` and its measured metrics. Failed and
  timed-out runs stay in the ledger with an explicit status; no values are
  synthesized.
- The service is the only Pareto implementation for BLIS; the browser never
  recomputes `views.pareto_front` for the served objective pair.

### Candidate presentation

The chart plots feasible, measured candidates only. Failed, timed-out,
infeasible, and unsupported attempts remain in the response for transparency but
are collapsed behind `Show failed attempts (N)` in the UI, with a status summary
(evaluated, feasible, timed out, …) visible above the chart. A sweep with no
feasible candidate shows the same summary plus a retry action instead of an
empty chart.

A sweep returns every point it measured and most are dominated, so a table of
more than twelve feasible rows opens on the frontier, the service's best-N
(`views.top_n`), the recommendation, and the row the reader has selected, and
says how many of the feasible rows that is. `Show N other evaluated candidates`
lists the rest. The chart always plots every feasible point, selecting a point
adds its row to the collapsed table, and the response is unchanged.

### Dominance authority

`views.pareto_front` is computed by the simulator and is authoritative for the
sweep's own measurements: maximize `throughput_per_user` and
`throughput_per_gpu`. The browser uses that view unchanged while every plotted
objective is a sweep measurement.

Collation can break that premise: a matched row displays the sizing response's
objectives, and a projected recommendation row has no sweep measurement at all.
Those values are not part of the sweep, so keeping the server's verdict would
label a point using numbers the chart no longer shows. When a sizing projection
with objectives is on screen, the panel therefore recomputes membership over the
displayed objectives so the chart, table, and frontier labels agree. This is a
display overlay only: the server's `views.pareto_front` stays in the response
and is what the panel uses for an ordinary sweep.

When the user flips the x-axis to TTFT, the orientation changes (minimize TTFT,
maximize throughput per GPU), so the browser recomputes the non-dominated set
locally and labels the view as client-recomputed. It does not overwrite or
replace the server's view.

The served objective pair is fixed to (`throughput_per_user`,
`throughput_per_gpu`) because `pareto_objectives` is not reachable through
`run_recommendation`. A native SLA-free demand frontier (`min_gpus` +
`min_goodput_rps`) is blocked upstream: `goodput_*` metrics are only emitted
when an SLA exists, and the validators require an SLA for `min_gpus`.

### Demand-mode budgets

Throughput-demand sizing has its own page: [Throughput demand sizing](demand-sizing.md).

### Timing

The sizing recommendation and the sweep are separate requests in flight
together, so each must fit the gateway timeout on its own; the action is
bounded by the slower of the two rather than their sum. The auto window keeps
the search near the model's fit floor, which materially reduces sparse curves
and timeout noise compared with a one-GPU-to-ceiling sweep. Measured wall times
against the deployed service (then at `aisimulators.dev`) for 0.6B/8B/32B
sweeps over 1–16 GPUs were 20–29 seconds with 20/20 feasible candidates; a
Qwen3-235B-A22B sweep from its 4-GPU floor over 4–16 GPUs took 21 seconds with
10 aggregated and 10 disaggregated candidates. The frontend shows elapsed time
and the gateway limit while the sweep runs, and a timeout degrades only the
frontier panel; a failed sizing half leaves a successful frontier on screen.

## Conclusion

Across model size, MoE sparsity, GPU class, context length, the Pareto trade-off,
disagg emergence under load, and P/D transfer bandwidth, every output moves the
way the physics demands. The feature emits genuine, correctly-behaving AISim
output — not cached or constant values.

## Note on running heavy sweeps

The pareto per-candidate wall budget is env-configurable:
`PARETO_CANDIDATE_TIMEOUT_S` (default 8, which fits the production gateway) and
`PARETO_MAX_TRIALS` (default 30 with a latency bound, 40 without). Raise them for slow hosts (e.g. the emulated
local container used here) so heavy candidates complete instead of being marked
`resource_limited`. Production behavior is unchanged at the defaults.
