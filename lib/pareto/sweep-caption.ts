import type { Candidate, FrontierSweep } from '@/lib/types/pareto'

const NON_FEASIBLE_STATUSES = [
  'timed_out',
  'infeasible',
  'failed',
  'unsupported',
  'resource_limited',
] as const

type CoverageSweep = Pick<FrontierSweep, 'algorithm' | 'evaluated' | 'budgetExhausted'> &
  Partial<Pick<FrontierSweep, 'maxTrials' | 'skippedExact' | 'skippedScreened' | 'skippedUnrun' | 'anchorConcurrency'>>

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * Describe how much of the search space a Pareto sweep covered.
 *
 * An enumerated sweep evaluates a known grid, so it can be called exhaustive;
 * a sampled sweep cannot. A planned sweep chose which points of a grid to run
 * and says what it left out and why. The caption must not confuse the three,
 * and a spent budget always makes the result non-exhaustive.
 */
export function describeSweepCoverage(
  sweep: CoverageSweep | null | undefined,
  candidates: Pick<Candidate, 'status'>[],
): string {
  const evaluated = sweep?.evaluated ?? candidates.length
  const planned = sweep?.skippedScreened != null
  const enumerated = sweep?.algorithm === 'enumerate'
  const budgetExhausted = sweep?.budgetExhausted === true
  const feasible = candidates.filter(candidate => candidate.status === 'feasible').length

  const parts = [
    planned && sweep?.maxTrials != null
      ? `${evaluated.toLocaleString('en-US')} of ${plural(sweep.maxTrials, 'grid point')} evaluated`
      : enumerated || planned
        ? `${evaluated} evaluated`
        : `${evaluated} sampled`,
    `${feasible} feasible`,
  ]
  for (const status of NON_FEASIBLE_STATUSES) {
    const count = candidates.filter(candidate => candidate.status === status).length
    if (count > 0) parts.push(`${count} ${status.replace('_', ' ')}`)
  }

  if (planned) {
    return `${parts.join(' · ')} — ${describePlan(sweep, budgetExhausted)}`
  }

  // An enumerated sweep is bounded by wall-clock search time, while a
  // sampled sweep is bounded by its trial count. Trial spend is
  // already visible in the counts above, so `budgetExhausted` means a
  // wall-clock budget stopped the search; say that rather than calling both a
  // "trial" budget.
  const coverage = enumerated
    ? budgetExhausted
      ? 'the search time budget stopped the enumeration before every grid point ran.'
      : 'exhaustive over the enumerated grid.'
    : budgetExhausted
      ? 'not exhaustive: the search time budget was reached.'
      : 'not exhaustive.'

  return `${parts.join(' · ')} — ${coverage}`
}

function describePlan(sweep: CoverageSweep | null | undefined, budgetExhausted: boolean): string {
  const exact = sweep?.skippedExact ?? 0
  const screened = sweep?.skippedScreened ?? 0
  const unrun = sweep?.skippedUnrun ?? 0
  if (budgetExhausted) {
    // A run the budget cut short is in the ledger as timed out, so no planned
    // point may be left unrun and the sweep is still unfinished.
    return unrun > 0
      ? `the search time budget stopped it before the plan finished (${plural(unrun, 'planned point')} did not run).`
      : 'the search time budget stopped it before the plan finished.'
  }
  if (unrun > 0) {
    return `the run limit stopped it before the plan finished (${plural(unrun, 'planned point')} did not run).`
  }
  const anchors = sweep?.anchorConcurrency?.length ? ` at ${sweep.anchorConcurrency.join(' and ')} concurrent requests` : ''
  if (screened > 0) {
    return `screened, not exhaustive: ${plural(exact, 'point')} that cannot change the frontier and ${plural(screened, 'point')} of topologies beaten at the anchor loads${anchors} were not run.`
  }
  return `${plural(exact, 'point')} that cannot change the frontier were not run; every other point ran.`
}

/**
 * Describe the deployments a frontier sweep reported covering.
 *
 * A sweep can be asked for aggregated candidates only, and a decomposed sweep
 * can still stop before reaching its P/D half, so the header must not promise
 * both deployments until the response says what ran.
 */
export function describeFrontierDeployments(
  sweep: Pick<FrontierSweep, 'modesSearched'> | null | undefined,
): string {
  const modes = sweep?.modesSearched
  if (modes?.includes('agg') && modes.includes('disagg')) {
    return 'Efficiency trade-off across aggregated and disaggregated deployments'
  }
  if (modes?.includes('agg')) {
    return 'Efficiency trade-off across aggregated deployments'
  }
  if (modes?.includes('disagg')) {
    return 'Efficiency trade-off across disaggregated deployments'
  }
  // No sweep yet, or a report with no usable mode facts: describe the workload
  // instead of claiming which deployments were compared.
  return 'Efficiency trade-off for this workload'
}
