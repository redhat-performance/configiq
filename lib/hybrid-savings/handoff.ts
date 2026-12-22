import { buildValidated } from '@/lib/deep-links/common'
import { recommendLink } from '@/lib/deep-links/pages'

export interface HandoffInput {
  model: string
  /** The system the option was sized on, when a self-managed option is being handed off. */
  systemId: string | null
  isl: number
  osl: number
  ttftMs: number
  tpotMs: number
  prefixTokens: number
  /** Peak demand the comparison was priced for. */
  peakRequestsPerSecond: number
  simulator?: string | null
  backend?: string | null
  backendVersion?: string | null
}

export type Handoff =
  | { ok: true, href: string }
  | { ok: false, reason: string }

/**
 * A Recommend sizing link for the workload a comparison priced.
 *
 * Recommend sizes a demand target in requests per second, so the monthly volume
 * becomes the peak rate the comparison already sized for. Serving mode is left
 * out so the service searches both aggregated and disaggregated deployments.
 * Anything the link contract would reject is reported, never rounded into range.
 */
export function recommendHandoff(input: HandoffInput): Handoff {
  const built = buildValidated(recommendLink, {
    model: input.model,
    system: input.systemId ?? undefined,
    goal: 'demand',
    demandRate: Number(input.peakRequestsPerSecond.toFixed(4)),
    isl: input.isl,
    osl: input.osl,
    ttft: input.ttftMs,
    tpot: input.tpotMs,
    prefix: input.prefixTokens > 0 ? input.prefixTokens : undefined,
    simulator: input.simulator ?? undefined,
    backend: input.backend ?? undefined,
    backendVersion: input.backendVersion ?? undefined,
  })
  const rejected = built.ignored.map(item => item.key)
  if (rejected.length > 0) {
    return { ok: false, reason: `Recommend cannot take ${rejected.join(', ')} from this comparison.` }
  }
  if (built.values.demandRate === undefined) {
    return { ok: false, reason: 'The comparison has no request rate to size for.' }
  }
  return { ok: true, href: built.href }
}
