import type { Candidate } from '../types/pareto'
import { RECOMMENDED_CANDIDATE_ID, isSizingProjection } from './recommendation'

/**
 * A table with this many feasible rows or fewer is shown whole: collapsing a
 * dozen rows saves nothing and hides what a reader came to compare.
 */
export const COLLAPSE_THRESHOLD = 12

export interface TableRows {
  /** The rows the table shows by default. */
  shown: Candidate[]
  /** How many feasible rows the default view leaves out. */
  hidden: number
}

export interface TableRowInput {
  /** The frontier the chart draws. */
  frontierIds: ReadonlySet<string>
  /** The service's own best-N view, when it reported one. */
  topIds?: readonly string[] | null
  /** The row the panel has selected. */
  selectedId: string | null
}

function isRecommended(candidate: Candidate): boolean {
  return (
    candidate.recommended === true
    || candidate.candidate_id === RECOMMENDED_CANDIDATE_ID
    || isSizingProjection(candidate)
  )
}

/**
 * The rows of the feasible-candidates table that are worth reading first.
 *
 * A sweep returns every point it measured, and most of them are dominated. The
 * default view keeps the frontier, the service's best-N, the recommendation,
 * and the row the reader has selected, so selecting a point on the chart never
 * selects something the table does not show. The rest are one click away and
 * are never dropped from the response or the chart.
 *
 * A short table, or one where nothing qualifies, is returned whole.
 */
export function defaultTableRows(
  feasible: readonly Candidate[],
  { frontierIds, topIds, selectedId }: TableRowInput,
): TableRows {
  if (feasible.length <= COLLAPSE_THRESHOLD) {
    return { shown: [...feasible], hidden: 0 }
  }
  const top = new Set(topIds ?? [])
  const shown = feasible.filter(
    candidate =>
      frontierIds.has(candidate.candidate_id)
      || top.has(candidate.candidate_id)
      || isRecommended(candidate)
      || candidate.candidate_id === selectedId,
  )
  if (shown.length === 0) {
    return { shown: [...feasible], hidden: 0 }
  }
  return { shown, hidden: feasible.length - shown.length }
}
