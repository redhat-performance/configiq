# Throughput demand sizing

`objective=throughput_demand` answers one question: given a model, a GPU system,
sequence lengths, and a target request rate, what is the smallest deployment
that sustains that rate? It has no latency target. Use it when you know the
traffic you expect and want to know how many GPUs it takes.

This page defines what the result means. The exact request and response fields
are in the [REST API reference](api.md).

## What the goal returns

The service searches candidate deployments, replays open-loop traffic at the
target rate, and reports the smallest one whose sizing estimate passes the target
and completion checks. The result carries a
`demand` block beside the chosen configuration:

| Field | Meaning |
|---|---|
| `demand.target_rps` | The rate you asked for |
| `demand.achieved_rps` | Request rate estimated for demand sizing |
| `demand.met` | Whether the sizing estimate passes the target and completion checks (see below) |
| `demand.best_observed_rps` | Highest sizing rate estimate among the candidates that were measured |
| `demand.window_seconds` | The window used for the sizing estimate |
| `demand.replay_window_seconds` | Measurement window through the final response |
| `demand.replay_completion_rps` | Completed requests per second over the replay measurement window |
| `demand.decode_tokens_per_second_per_request` | Per-request decode speed when reported, independent of replay duration |
| `demand.observed_concurrency` | Average requests in flight, with its source in `demand.concurrency_basis` |
| `demand.completed_requests` | Requests the winning replay served |
| `demand.evaluated_configurations` | Candidates whose replay produced a measurement |

A target the service cannot meet is still a completed answer: the response is
HTTP 200 with `met=false` and the best observed rate. A request where no
candidate could serve its own traffic is HTTP 422, because that is a failed
measurement rather than a shortfall.

## What “met” means

The two simulators model load differently, so the compliance test differs. Do
not read one simulator's predicate into the other.

| | BLIS | AISim |
|---|---|---|
| Offered traffic | Open-loop `--rate` for a 5-second slice, `N = min(max(4, round(rate × 5)), cap)` | Open-loop `constant_rate`, `N = max(1, round(rate × 5))` |
| Can it shed? | Yes — requests can be unservable | No — the waiting queue is unbounded; overload only makes the run longer |
| `met` requires | `achieved × 1.001 ≥ target`, `dropped == 0`, and `completed ≥ N` | `completed ≥ N` (integrity) **and** `sustained + max(target × 0.001, 1e-9) ≥ target` |

The tolerance absorbs floating-point noise in a rate that is exactly served; it
is not a performance allowance. BLIS compares `achieved × 1.001`; AISim adds
`max(target × 0.001, 1e-9)` to its sustained rate. Both accept 99.95 req/s for a
100 req/s target and reject 99.8. `sustained` is `completed / (duration −
mean_e2e)`, defined in the next section.

AISim's completion check is an integrity guard, not a capacity test. AISim
completes every request it generates even when the cluster is too small, so
`completed >= N` only proves the replay served the work it was given. The
sustained-rate term is what distinguishes a correctly sized cluster from an
overloaded one. BLIS genuinely drops work, so a drop vetoes compliance there.

## Why the rate is drain-corrected

A replay is timed from its first arrival to its last completion, so
`completed / duration` includes the final response drain and understates the
rate for a healthy, finite slice. To estimate the arrival window for sizing,
the service subtracts one mean end-to-end latency from the duration.
`demand.window_seconds` reports that window and `demand.achieved_rps` is
`completed / window_seconds`, rounded to three decimals. The throughput tile
labels the replay output rate separately and shows the replay completion rate
on the full window.

When `duration − mean_e2e` is not positive — a very short run, or a burst where
one request completes while the rest are dropped — there is no arrival window to
recover. Both simulators then report the measured duration as `window_seconds`
and use the run's reported response rate for `achieved_rps`. The fallback only
affects a short or drop-heavy replay; it changes the reported rate and the
shortfall ranking, not the rest of the predicate.

The correction assumes the final drain tail is about one mean latency. It is not
a capacity proof: in a short overloaded replay the mean latency is dominated by
queue growth, so subtracting it can shorten the window enough to report a rate at
or above the target while the server's actual capacity is lower. The effect
shrinks as the replay lengthens, because the drain tail becomes a smaller share
of the duration, but it does not vanish: a server just below the target can still
report a rate at the target over a long replay. A longer replay alone is not a
capacity proof. That is why the response reports `demand.window_seconds` and
`demand.completed_requests` beside the rate: prefer a target comfortably inside
the measured rate when the margin matters.

## Coverage, not capability

A search can stop before it reaches the ceilings you configured. The
`sweep.evaluated_gpus` field lists the GPU sizes the run actually measured,
ascending, and `sweep.budget_exhausted` says whether a wall-clock stop ended it
early. An unmet result from a truncated search is not a proven ceiling: it is
the best rate among the configurations evaluated, and the next step is to raise
the GPU ceiling or lower the target rate and run again. The result tile says
“search incomplete” in that case.

`sweep.window_min_gpus` and `sweep.window_max_gpus` describe the search range
the run used, not the sizes it reached. Coverage comes from the work that
actually ran, so a skipped band or a cut-short grid is visible.

## How the search runs

The two simulators expose different search shapes, and the service adapts to
each rather than forcing one contract onto both.

**AISim.** The service owns the GPU ladder because the pinned SDK rejects a
minimum-GPU search without an SLA and only computes goodput metrics when an SLA
exists. Demand sizing therefore drives the simulator with `throughput_per_gpu`
and selects from the candidate ledger itself.

The ladder is contiguous, with each next band's upper bound doubling: `1–8`,
`9–16`, `17–32`, and so on up to the effective ceiling. Each band widens only
when the rate is still unmet, so a small answer is found near the floor instead
of sampling the whole range. A band that cannot hold the model is skipped, and
each band's trial and timeout budgets shrink to the time remaining.

These settings control the AISim ladder:

| Setting | Default | Purpose |
|---|---|---|
| `DEMAND_MAX_TRIALS` | 16 | Trial budget for each demand ladder band, not the whole ladder |
| `DEMAND_PARALLELISM` | 4 | Concurrent candidate evaluations |
| `DEMAND_CANDIDATE_TIMEOUT_S` | 15 | Per-candidate wall budget |
| `DEMAND_REQUESTS_PER_LOAD_UNIT` | 5 | Requests per load unit for the constant-rate stop rule |
| `DEMAND_SEARCH_BUDGET_S` | 50 | Whole-ladder wall budget |
| `DEMAND_WINDOW_START_GPUS` | 8 | Width of the first band; each next upper bound doubles until the rate is met or the ceiling is reached |

**BLIS.** BLIS enumerates its own aggregate TP and P/D grid. When the grid
includes P/D, it finishes the GPU group that sustains the rate and stops there,
because a later group is larger and selection prefers the fewest GPUs. An
aggregate-only grid measures every candidate so the reported shortfall is
honest.

Selection prefers the fewest GPUs that sustain the rate, then the highest
sustained rate, then the lowest end-to-end latency. A compliant result is always
preferred over a non-compliant one, however fast the latter measures.

When nothing complies, the ordering changes: the highest sustained rate wins
first, then the fewest GPUs, so the reported shortfall is the closest miss rather
than the smallest cluster. For a 100 req/s target, an 8-GPU candidate sustaining
80 req/s is reported ahead of a 2-GPU candidate sustaining 40 req/s, and both
carry `met=false`.

## Which deployments are searched

Demand sizing covers both aggregated and prefill/decode (P/D) candidates when
the serving engine models both roles and the request does not pin `mode=agg`.
A simulator that prices the P/D KV transfer through a network fabric also needs
a resolved fabric; a simulator that models no fabric searches P/D on the same
grid as aggregated candidates. The P/D result names the fabric it was simulated
over in `configs[].fabric`, so a topology assumption is visible rather than
inferred.

A request stays aggregate-only, with a warning that names the cause, when:

- `mode` is `agg`;
- `mode` is unpinned and the serving engine does not model separate prefill and
  decode roles; or
- the request selects a simulator that prices P/D over a fabric but resolves no
  fabric (an explicit `fabric: null`), while `mode` is unpinned.

Pinning `mode=disagg` together with a topology the simulator cannot run is
rejected instead: `fabric: null` where P/D needs a fabric, or an engine that does
not model both roles. The UI's demand fabric control never sends a mode, so its
"None" choice is the warning case, not the rejected one.

An unknown fabric name is rejected even when the search would be aggregate-only,
because naming one is a topology assumption. `sweep.modes_searched` reports what
the run covered, which can include both modes even when the recommended
deployment is aggregated.

## Shedding

BLIS can mark a request unservable, and a run with a drop is not compliant. AISim
has no load-shedding path: an undersized cluster queues the work and finishes
later, which the drain-corrected rate captures. Each simulator's result is
reported as measured. The service never substitutes one simulator's answer, or
another deployment, to make an unmet result look uniform.
