/** Why one GPU system did not produce a usable sizing result. */
export interface SizingFailure {
  systemId: string
  /** The API's error code when it sent one. */
  code: string | null
  /** The backend diagnostic, kept verbatim for the technical-details view. */
  message: string
  /** Model submitted for this run, so later form edits cannot re-attribute it. */
  model: string
  /** Backend requested for this run (catalog id). */
  backend: string
}

export type SizingFailureKind = 'timeout' | 'targets-unmet' | 'other'

/** What a stable API error code says about a failed system. */
export function classifySizingFailure(failure: Pick<SizingFailure, 'code'>): SizingFailureKind {
  if (failure.code === 'AISIM_TIMEOUT') return 'timeout'
  if (failure.code === 'AISIM_NO_CONFIGURATION') return 'targets-unmet'
  return 'other'
}

export interface SizingFailureSummary {
  /** One sentence that says what happened to the run as a whole. */
  summary: string
  /** Systems whose search ran out of time. A timeout verifies nothing either way. */
  timedOutSystems: number
  /** Whether loosening the targets could change the outcome. */
  canReviewTargets: boolean
}

/**
 * Summarize a run that produced no usable configuration.
 *
 * Classification reads the API's error code, never its wording, so a changed
 * diagnostic cannot move a system between categories.
 */
export function summarizeSizingFailures(
  failures: readonly SizingFailure[],
  totalSystems: number,
): SizingFailureSummary {
  const kinds = failures.map(classifySizingFailure)
  const timedOutSystems = kinds.filter(kind => kind === 'timeout').length
  const targetsUnmet = kinds.filter(kind => kind === 'targets-unmet').length
  const summary = timedOutSystems > 0
    ? `The search timed out on ${timedOutSystems} of ${totalSystems} GPU systems. No configuration was verified for the selected targets.`
    : failures.length > 0 && targetsUnmet === failures.length
      ? 'The search did not find a configuration that met the selected targets.'
      : 'The sizing service did not return a usable configuration. See details or retry.'
  return { summary, timedOutSystems, canReviewTargets: timedOutSystems + targetsUnmet > 0 }
}
