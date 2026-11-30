import type { Candidate, CandidateStatus } from '../types/pareto'

/**
 * Statuses a candidate can be read from.
 *
 * A row is feasible when the sweep measured it. Every other status says the
 * run could not produce figures for that configuration, so nothing can be
 * plotted, deployed, or compared from it.
 */
const FEASIBLE_STATUSES: ReadonlySet<CandidateStatus> = new Set(['feasible'])

export function isFeasibleCandidate(candidate: Candidate): boolean {
  return FEASIBLE_STATUSES.has(candidate.status)
}
