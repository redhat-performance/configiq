# ADR: AISim samples a log-scale load under a latency bound

**Date**: 2026-12-24
**Status**: Accepted

## Context

[Planned Pareto sweeps](2026-12-23-planned-pareto-sweeps.md) left AISim on its
random sampler and raised its default from 20 trials to 40, because a 20-trial
latency sweep returned a frontier of two points. On the public site 40 trials
took about 28 s instead of about 19 s and the frontier barely changed (3, 2 and
8 points). More samples were not the problem; where they landed was.

An AISim Pareto trial draws its load as a fraction of the candidate's KV
capacity, uniformly from 0.1 to 0.9. For a 16-GPU candidate that is hundreds to
thousands of concurrent requests. A candidate meets a TTFT/TPOT bound only at a
few tens, so most trials queue for seconds and miss the bound.

## Measurements

A local pool of 120 uniform trials on two 32B models on `h200_sxm` (TTFT 1000 ms,
TPOT 30 ms, 2048 in / 128 out) made 10 to 11% of trials feasible, all at a
concurrency below 256, and found 3 frontier points. Drawing a random subset of
that pool, 20 trials give 1.4 frontier points on average and 40 give 2.0.

Each setting below ran 40 trials with seeds 1 to 3 (seeds 1 and 2 where only two
are listed) and the default sampler. "Front" is the number of non-dominated
points in throughput per GPU and throughput per user, "area" is the area they
dominate.

| Case | Load | Feasible of 40 | Front | Area |
|---|---|---|---|---|
| Qwen3-32B, TTFT 1000 / TPOT 30 | uniform 0.1–0.9 | 1.7 | 1.7 | 14.5k |
| | log 0.002–0.9 | 21.3 | 5.3 | 33.5k |
| | log 0.005–0.5 | 20.0 | 4.3 | 36.5k |
| | uniform 0.01–0.3 | 9.0 | 3.3 | 28.6k |
| Qwen3-VL-32B, same bounds | uniform 0.1–0.9 | 2.5 | 2.0 | 17.2k |
| | log 0.002–0.9 | 21.0 | 6.0 | 47.8k |
| Qwen3-32B, TTFT 500 / TPOT 20 | uniform 0.1–0.9 | 0 | 0 | 0 |
| | log 0.002–0.9 | 9.0 | 3.0 | 23.9k |
| Qwen3-32B, TTFT 5000 / TPOT 100 | uniform 0.1–0.9 | 12.5 | 7.0 | 29.5k |
| | log 0.002–0.9 | 33.0 | 8.0 | 46.9k |

Trial count with the log load:

| Case | 20 trials | 30 trials | 40 trials |
|---|---|---|---|
| Qwen3-32B, TTFT 1000 / TPOT 30 | 3.7 | 5.0 | 5.3 |
| Qwen3-VL-32B, same bounds | 4.0 | 6.0 | 6.0 |
| Qwen3-32B, TTFT 500 / TPOT 20 | 2.0 | | 3.0 |

Front points are shown. Twenty log trials beat 40 uniform ones in about half
the time; thirty reach the frontier forty find. None of the 850 trials in the log-load sweeps failed or timed out, and the
lowest concurrency was one request.

Without a latency bound every trial is feasible and a uniform draw is better:
the front was 11 points at 40 trials uniform, 8 at 40 log and 8 at 20 uniform.

## Decision

- A sweep that enforces a latency bound draws its load on a log scale from 0.002
  to 0.9 of KV capacity, and defaults to 30 trials.
- A sweep with no latency bound keeps the uniform 0.1–0.9 load and 40 trials.
- `PARETO_MAX_TRIALS`, when set, applies to both.

The range lives in the service, so the frontend sends nothing new and stays
simulator-generic. The sampler, seed and per-trial timeout are unchanged, so a
request still gives the same result every time.

## Limits

The runs used the SDK from source (0.16.0, a few commits past the pinned build)
on one laptop. Wall time there is two to three times the public host's, so trial
counts, not seconds, carry the comparison. Four cases and two models are a small
sample; the live site is the check. The lowest loads replay five requests per
concurrent slot, so a one-request point is a short run. It is still the load the
point reports.
