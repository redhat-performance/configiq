import type { ScorecardSource } from './types';

/**
 * TPOT is not one quantity across the measured sources, so a prediction is
 * put in the definition of the source it is compared with.
 *
 * Red Hat rows (GuideLLM). `tpot_median` is GuideLLM's `time_per_output_token_ms`,
 * which counts the first token: 1000 * (last token - request start) / output
 * tokens (guidellm 0.8.1, `schemas/base/request_stats.py`, "Average time per
 * output token in milliseconds including first token"). For a run of fixed
 * output length that is the request latency over the output length; on the
 * published rows `tpot_median * osl` equals `request_latency_median` to three
 * digits.
 *
 * InferenceX rows. `tpot_median` is the snapshot's `median_tpot`
 * (`scripts/update-inferencex-snapshot.mjs`). The benchmark client's TPOT is
 * vLLM bench's: (request latency - TTFT) / (output tokens - 1), which leaves
 * out the first token (`vllm/benchmarks/serve.py`, `calculate_metrics`).
 *
 * Both are formed from the simulator's medians of end-to-end latency and TTFT,
 * which every simulator that reports medians reports, so no simulator is read
 * in a way another is not. A difference of medians is not the median of the
 * differences; where a simulator reports the median TPOT itself, the two agree
 * to 0.2%.
 *
 * Every point is derived here, including the mean fallback, rather than read
 * from the response's `tpot_p50`. That field is the simulator's own TPOT
 * definition (inter-token latency), which need not match the measured source's;
 * taking it for one source or one statistic would score two different
 * quantities under one label. Latency and TTFT name the same quantity in both
 * statistics, so the definition is what changes between them.
 */
export interface PredictedMedians {
  ttftMs: number;
  requestLatencyMs: number;
}

/** The TPOT, in the source's definition, or null when the output length cannot give one. */
export function predictedTpotMs(
  source: ScorecardSource,
  medians: PredictedMedians,
  osl: number,
): number | null {
  if (!Number.isFinite(osl) || osl <= 0) return null;
  const { ttftMs, requestLatencyMs } = medians;
  if (!Number.isFinite(ttftMs) || !Number.isFinite(requestLatencyMs)) return null;
  if (source === 'redhat') return requestLatencyMs / osl;
  if (osl < 2) return null;
  const tpot = (requestLatencyMs - ttftMs) / (osl - 1);
  return tpot > 0 ? tpot : null;
}
