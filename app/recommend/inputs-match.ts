import type { RecommendObjective, SizingGoal } from '@/contexts/RecommendContext'

/**
 * The subset of a submitted recommend request that can make the visible form
 * disagree with the result it produced. Kept structural so the provider's
 * `RecommendParams` can be passed without exporting its implementation type.
 */
export interface SubmittedRecommendParams {
  model_path: string
  system: string
  isl: number
  osl: number
  max_seq_len?: number
  prefill_max_seq_len?: number
  decode_max_seq_len?: number
  sla_mode: 'enforce' | 'none'
  objective?: RecommendObjective
  ttft?: number
  tpot?: number
  target_concurrency?: number
  target_request_rate?: number
  request_latency?: number
  prefix?: number
  fabric?: string | null
  /** Serving mode sent on a sizing request. A Pareto sweep omits it. */
  mode?: 'agg' | 'disagg'
  /** The submitted action was a Pareto sweep rather than a sizing run. */
  pareto?: boolean
}

/** The visible form values the dirty check compares against the request. */
export interface CurrentRecommendInputs {
  model: string
  system: string
  isl: number
  osl: number
  objective: RecommendObjective
  ttft: number
  tpot: number
  targetConcurrency: number
  demandRate: number
  requestLatency: number | null
  prefix: number
  maxSeqLen: number | null
  prefillMaxSeqLen: number | null
  decodeMaxSeqLen: number | null
  /** `undefined` means fabric is not required for this goal; `null` means omitted on purpose. */
  effectiveFabric: string | null | undefined
  /**
   * Serving mode the next Calculate would submit: `null` when the page pins no
   * view and leaves the deployment to the service. Pareto omits the field.
   */
  servingMode: 'agg' | 'disagg' | null
}

/**
 * The `fabric` field a request submits, for both Calculate and a Pareto sweep.
 *
 * This is the single place the page decides between the three meanings the
 * contract gives the field:
 *
 * - `undefined` — omit it. Capacity makes no topology claim, a backend that
 *   models no fabric has nothing to name, an untouched demand control keeps
 *   the simulator's documented default, and an unpinned latency mode leaves
 *   the fabric to the service so it can search either deployment.
 * - `null` — ask the service for aggregate candidates only. A backend that
 *   cannot model prefill/decode, an explicitly aggregated mode, or demand's
 *   explicit "None" cannot use a fabric.
 * - a name — the topology the search should model.
 *
 * Demand and the latency goals read the same field through different inputs,
 * so the control, the payload, and the copied link cannot describe different
 * topologies.
 */
export function resolveSearchFabric(
  fabricRequired: boolean,
  goal: SizingGoal,
  disaggSupported: boolean,
  selectedFabric: string | null,
  servingMode: 'agg' | 'disagg' | null,
): string | null | undefined {
  // Capacity is aggregate-only: it makes no topology claim.
  if (!fabricRequired || goal === 'capacity') return undefined
  if (goal === 'demand') {
    // Demand chooses the topology directly. An untouched control keeps the
    // simulator's documented default (field omitted); "None" is an explicit
    // aggregate-only request; a name is the fabric to model. No serving-mode
    // pin is involved.
    if (selectedFabric == null) return undefined
    if (selectedFabric === '') return null
    return selectedFabric
  }
  // No pinned mode: naming a fabric here would settle the deployment the page
  // deliberately left to the service.
  if (servingMode == null) return undefined
  if (!disaggSupported || servingMode === 'agg') return null
  return selectedFabric || null
}

/**
 * Whether the current form still describes the request that produced the
 * displayed result.
 *
 * Only fields the submitted objective actually constrains are compared. In
 * particular, an end-to-end bound replaces TTFT/TPOT, so those two must not
 * mark the form dirty when `request_latency` was what the request sent.
 */
export function submittedInputsMatch(
  params: SubmittedRecommendParams,
  inputs: CurrentRecommendInputs,
): boolean {
  const submittedObjective: RecommendObjective =
    params.objective ?? (params.sla_mode === 'none' ? 'throughput_demand' : 'min_gpus')

  if (submittedObjective !== inputs.objective) return false
  if (params.model_path !== inputs.model) return false
  if (params.system !== inputs.system) return false
  if (params.isl !== inputs.isl) return false
  if (params.osl !== inputs.osl) return false
  if ((params.prefix ?? 0) !== inputs.prefix) return false
  if ((params.max_seq_len ?? null) !== inputs.maxSeqLen) return false
  if ((params.prefill_max_seq_len ?? null) !== inputs.prefillMaxSeqLen) return false
  if ((params.decode_max_seq_len ?? null) !== inputs.decodeMaxSeqLen) return false
  if (params.fabric !== inputs.effectiveFabric) return false
  // A sizing request carries the selected mode. A Pareto sweep omits it and
  // keeps searching both deployments, so a mode change does not stale that result.
  if (params.mode != null && params.mode !== inputs.servingMode) return false

  if (params.pareto) {
    // A Pareto sweep sends the workload, not a load target: the service drives
    // load itself. Only an enforced SLA is still a submitted constraint.
    if (params.sla_mode === 'none') return true
    const submittedLatency = params.request_latency ?? null
    if (submittedLatency != null || inputs.requestLatency != null) {
      return submittedLatency === inputs.requestLatency
    }
    return params.ttft === inputs.ttft && (params.tpot ?? 30) === inputs.tpot
  }

  switch (submittedObjective) {
    case 'throughput_demand':
      return (params.target_request_rate ?? null) === inputs.demandRate
    case 'concurrency_capacity':
      return (params.target_concurrency ?? 32) === inputs.targetConcurrency
    case 'min_gpus': {
      const submittedLatency = params.request_latency ?? null
      // An end-to-end bound replaces the decomposed TTFT/TPOT bounds. Compare
      // the shape that was actually sent, including a switch between the two.
      if (submittedLatency != null || inputs.requestLatency != null) {
        return submittedLatency === inputs.requestLatency &&
          (params.target_concurrency ?? 32) === inputs.targetConcurrency
      }
      return params.ttft === inputs.ttft &&
        (params.tpot ?? 30) === inputs.tpot &&
        (params.target_concurrency ?? 32) === inputs.targetConcurrency
    }
    default:
      return false
  }
}
