# ADR: Plan the Pareto sweeps instead of enumerating or sampling them blindly

**Date**: 2026-12-23
**Status**: Accepted

## Context

A Pareto sweep answers "which deployments are worth considering, from the lowest
latency to the best efficiency?". Two sweeps were not answering it.

- **BLIS** enumerated a grid of every topology at seven loads (104 topologies ×
  7 = 728 runs on an eight-GPU node), serially, with load as the outer loop.
  One run takes about 0.3 s on the public host, so the 60 s budget was spent on
  concurrency 1 and 2 and the loads from 4 to 64 never ran. The frontier was the
  low-load edge: five aggregated points, with 195 of the 203 returned rows being
  prefill/decode shapes that cannot win at low load. The decision-stage
  prediction was always skipped for lack of time, and the response took 63 s.
- **AISim** sampled 20 trials and finished in under 20 s. Under a latency goal
  most trials miss the bound: with TTFT and TPOT bounds 6 of 20 were feasible and
  the frontier had two points; with an end-to-end bound, 4 and two.

## Measurements

Every full BLIS grid was run on a real BLIS v0.26.0 build for three models
(dense, mixture-of-experts, and a small dense model). A run costs 0.10 to 0.17 s
and about 125 MiB, almost independent of load, so the grid is affordable if it is
run in parallel and not serially. The true frontier is 12 to 18 points from only
four to seven topologies, spread across every load from 1 to 64, and includes
prefill/decode shapes (small-TP prefill workers feeding one wide decode worker)
at high load.

Two rules are exact on the recorded data. A point with more workers in a pool
than requests in flight has throughput identical to the same topology with the
surplus removed (154 of 154 compared), so it is strictly dominated: 154 of 728
points, none on a frontier. TPOT and end-to-end latency never improve with load;
TTFT dips by at most about 2%, so a margin of 5% makes the rule safe (0 of about
120,000 skipped points would have passed, against 12 to 29 per model without the
margin).

## Decision

**BLIS plans its sweep.** The plan is deterministic and reported:

1. skip idle-worker points (exact);
2. run every remaining topology at two anchor loads, screen out a topology that
   another beats by more than 10% in both objectives at every anchor, and refine
   the rest across the other loads, closest to the frontier first (a heuristic);
3. end a topology's load ladder at a clear SLA miss (exact, with the 5% margin).

Runs go to worker threads, are bounded by a per-process limiter, and the ledger
comes back in the grid's own order. The decision stage gets the last 10% of the
budget. The response reports `algorithm="screened_enumeration"`, the grid size,
what ran, and what was skipped by which rule.

**Parallelism is static.** It is a configured value, lowered to the container's
CPU quota and to what half its memory limit holds, and never derived from the
machine's load or core count, so a request does not plan or run differently
depending on what else the host is doing. Results do not depend on timing either:
the plan and the ledger order are fixed, and the time budget is only a ceiling
that the response reports when it is reached.

**AISim keeps its sampler.** The SDK already reads the CPU quota and memory limit.
The trial count and the load range it samples are set in
[AISim samples a log-scale load under a latency bound](2026-12-24-aisim-pareto-log-load.md).

**Two profiles.** The image defaults suit the public host, which shares 16 vCPUs
among many callers: BLIS 30 s and 8 at once, AISim 30 or 40 trials. The chart's
defaults assume a deployment with more room and customers who want accuracy: BLIS
60 s and 16 at once, AISim 80 trials, and a CPU request of one core (it was
200m). Screening can be switched off; running every point that can be busy then
also needs a run cap of at least 574 and the time to do it, which the chart's
defaults allow.

## Validation

For the three request shapes the sizing goals send (TTFT and TPOT bounds, an
end-to-end bound, and no SLA for throughput demand, at loose and tight settings)
and the three models, the planned sweep returned exactly the frontier of the
exhaustive plan, with no extra points, in 250 to 310 runs against 340 to 574. The
real-binary run on eight workers took about 6 s. A capacity goal offers no
Pareto sweep and the sizing goals' own searches are untouched. The regression
tests replay a recorded grid through the service.

## Consequences

- The BLIS frontier now spans the load range and can contain prefill/decode
  points, so a frontier that was aggregated-only may now show a mix.
- The returned ledger is about 250 rows, not 728 and not 203: a sweep that
  covers the frontier runs more points than the old one did at low load.
  The table shows the frontier first; see the follow-up change.
- A container limited to one CPU cannot finish a plan (about fifty CPU-seconds)
  in 30 s. It returns the anchor loads with `budget_exhausted=true`.
- The anchor screening can in principle drop a topology that would have reached
  the frontier between the anchors. It has not on the recorded grids, and the
  response says how many points it skipped, so a deployment that wants certainty
  turns screening off.
- The decision-stage prediction remains unavailable for models outside the
  pinned build's fitted artifact, whatever the budget; that is reported as
  `front.reason_code = case_not_covered` with a plain `front.reason`, and the
  site shows it as a quiet note under the measured frontier.
