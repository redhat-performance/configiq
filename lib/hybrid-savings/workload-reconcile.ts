import { HYBRID_PLANNING_HORIZON_TOKENS, type HybridWorkload } from './calc'
import { analyzeRequestMix } from './workload-basis'

/**
 * Ways to make a workload's monthly totals and request shape agree.
 *
 * The totals and the average request sizes describe the same traffic. When
 * they disagree the page does not guess which one is wrong: it offers each
 * single-field change that would make them agree, says what that change costs
 * (a different request shape also changes simulated performance; different
 * monthly volume changes the hosted bill), and leaves the choice to the user.
 */

export type ReconcileField =
  | 'averageInputTokens'
  | 'monthlyInputTokens'
  | 'averageOutputTokens'
  | 'monthlyOutputTokens'

export interface ReconcileOption {
  field: ReconcileField
  /** Name of the quantity as the page labels it. */
  label: string
  from: number
  /** Proposed value; null when the change cannot be made, with `reason`. */
  to: number | null
  reason: string | null
  /** What else changes when this option is chosen. */
  effect: string
  unit: 'tokens' | 'tokens per request'
}

const SHAPE_EFFECT = 'Changes the simulated request shape, so latency and the GPUs needed can change. Monthly totals stay as entered, and hosted token charges use them as entered, but a different request length can change which hosted tariff or per-request fee applies.'
const VOLUME_EFFECT = 'Changes monthly volume and so the hosted bill. The request shape and simulated performance stay as they are.'

const OPTIONS: Record<ReconcileField, { label: string, unit: ReconcileOption['unit'], effect: string }> = {
  averageInputTokens: { label: 'Average input length', unit: 'tokens per request', effect: SHAPE_EFFECT },
  monthlyInputTokens: { label: 'Monthly input tokens', unit: 'tokens', effect: VOLUME_EFFECT },
  averageOutputTokens: { label: 'Average output length', unit: 'tokens per request', effect: SHAPE_EFFECT },
  monthlyOutputTokens: { label: 'Monthly output tokens', unit: 'tokens', effect: VOLUME_EFFECT },
}

function propose(workload: HybridWorkload, field: ReconcileField, prefixTokens: number): ReconcileOption {
  const analysis = analyzeRequestMix(workload)
  const meta = OPTIONS[field]
  const base = { field, label: meta.label, unit: meta.unit, effect: meta.effect, from: workload[field] }
  const inputRequests = analysis.inputImpliedRequests!
  const outputRequests = analysis.outputImpliedRequests!
  // Each option moves one side onto the other side's request count.
  const raw = {
    averageInputTokens: analysis.monthlyInputTokens / outputRequests,
    monthlyInputTokens: outputRequests * analysis.averageInputTokens,
    averageOutputTokens: analysis.monthlyOutputTokens / inputRequests,
    monthlyOutputTokens: inputRequests * analysis.averageOutputTokens,
  }[field]
  const to = Math.round(raw)
  const refuse = (reason: string): ReconcileOption => ({ ...base, to: null, reason })

  if (!Number.isFinite(raw) || !Number.isSafeInteger(to)) return refuse('The result is not a whole number this page can use.')
  if (to < 1) return refuse('The result is below one token.')
  if (field === 'averageInputTokens' && to < prefixTokens) {
    return refuse(`The result (${to.toLocaleString('en-US')}) is shorter than the cached prefix (${prefixTokens.toLocaleString('en-US')}).`)
  }
  const revised = analyzeRequestMix({ ...workload, [field]: to })
  if (revised.monthlyInputTokens + revised.monthlyOutputTokens > HYBRID_PLANNING_HORIZON_TOKENS) {
    return refuse('The combined monthly tokens would exceed the 1T planning horizon.')
  }
  if (!revised.aligned) return refuse('Rounding prevents making them agree within tolerance.')
  return { ...base, to, reason: null }
}

/**
 * One option per quantity, or none when the workload already agrees or has
 * only one positive side (there is nothing to compare).
 */
export function reconciliationOptions(workload: HybridWorkload, prefixTokens: number): ReconcileOption[] {
  const analysis = analyzeRequestMix(workload)
  if (!analysis.twoSided || analysis.aligned) return []
  if (analysis.inputImpliedRequests === null || analysis.outputImpliedRequests === null) return []
  return (Object.keys(OPTIONS) as ReconcileField[]).map(field => propose(workload, field, prefixTokens))
}

export interface RequestModeTotals {
  monthlyInputTokens: number
  monthlyOutputTokens: number
}

/**
 * Monthly totals that describe `requests` requests of the given shape. Whole
 * tokens, so a saved view reads back the same number of requests.
 */
export function totalsForRequests(requests: number, averageInputTokens: number, averageOutputTokens: number): RequestModeTotals {
  const safe = Number.isFinite(requests) && requests > 0 ? requests : 0
  return {
    monthlyInputTokens: Math.round(safe * Math.max(averageInputTokens, 0)),
    monthlyOutputTokens: Math.round(safe * Math.max(averageOutputTokens, 0)),
  }
}

/**
 * The request count a workload describes in request mode: the one sizing uses.
 * Totals that disagree describe two counts, and sizing follows the larger, so
 * that is the count carried into request mode.
 */
export function requestsOf(workload: HybridWorkload): number {
  const requests = analyzeRequestMix(workload).sizingRequests ?? 0
  // A positive workload is at least one request, so it never reads as zero
  // requests beside non-zero totals.
  return requests > 0 ? Math.max(1, Math.round(requests)) : 0
}
