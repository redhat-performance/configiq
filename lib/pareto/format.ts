import type { Candidate } from '../types/pareto'
import { RECOMMENDED_CANDIDATE_ID } from './recommendation'

/**
 * Render an AISim candidate identifier with a three-digit sequence.
 *
 * The SDK numbers candidates with six digits (`candidate-000001`). A Pareto
 * sweep never approaches 1,000 candidates, so the display form drops the
 * surplus zero padding. Non-AISim identifiers (for example BLIS
 * `agg-tp1-c1`) pass through unchanged, and numbers above 999 keep all of
 * their digits rather than being truncated.
 */
const CANDIDATE_ID_PATTERN = /^candidate-0*(\d+)$/

export function formatCandidateId(id: string): string {
  const match = CANDIDATE_ID_PATTERN.exec(id)
  if (!match) return id
  return `candidate-${String(Number(match[1])).padStart(3, '0')}`
}

/**
 * The name a row is shown and announced by.
 *
 * A projected row has no sweep identifier, so it is named after where it came
 * from. The table and the page-level actions read this one function, so a
 * control never names a configuration differently from the row it acts on.
 */
export function displayCandidateName(candidate: Candidate): string {
  return candidate.candidate_id === RECOMMENDED_CANDIDATE_ID
    ? 'Sizing recommendation'
    : formatCandidateId(candidate.candidate_id)
}
