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

/**
 * Why a system is missing from the comparison, in the terms a reader can act on.
 *
 * Only a verdict from the sizing service says the hardware itself cannot do the
 * job. A timeout, a busy or unreachable service or an unreadable reply verifies
 * nothing either way, so those stay "unverified" and never read as infeasible.
 */
export type FailureCategory = 'unsupported' | 'credentials' | 'rejected' | 'does-not-fit' | 'targets-unmet' | 'unverified'

const UNSUPPORTED = new Set(['AISIM_UNSUPPORTED', 'MODEL_NOT_FOUND'])
const DOES_NOT_FIT = new Set(['OOM', 'OOM_MODEL', 'OOM_KV_CACHE', 'NO_FIT'])

export function failureCategory(failure: Pick<SizingFailure, 'code'>): FailureCategory {
  if (failure.code && UNSUPPORTED.has(failure.code)) return 'unsupported'
  if (failure.code === 'AUTH_REQUIRED') return 'credentials'
  if (failure.code === 'INVALID_REQUEST') return 'rejected'
  if (failure.code && DOES_NOT_FIT.has(failure.code)) return 'does-not-fit'
  if (failure.code === 'AISIM_NO_CONFIGURATION') return 'targets-unmet'
  return 'unverified'
}

export const FAILURE_CATEGORY_LABELS: Record<FailureCategory, { title: string, detail: string }> = {
  'unsupported': {
    title: 'Not supported for this request',
    detail: 'The simulator cannot model this model, backend or system combination.',
  },
  'credentials': {
    title: 'Needs a Hugging Face token',
    detail: 'The model could not be read without credentials. Add a Hugging Face token in Settings and retry; this says nothing about the hardware.',
  },
  'rejected': {
    title: 'Request rejected',
    detail: 'The request failed validation, so the system was not evaluated. See the technical details; this says nothing about the hardware.',
  },
  'does-not-fit': {
    title: 'Model does not fit',
    detail: 'The sizing service found no layout that fits the model and its cache in memory.',
  },
  'targets-unmet': {
    title: 'Latency targets not met',
    detail: 'No configuration met the first-token and per-token targets at the requested concurrency.',
  },
  'unverified': {
    title: 'Not verified',
    detail: 'The sizing service timed out, was busy or failed. This does not rule the hardware out; retry it.',
  },
}

export interface EvaluationCounts {
  /** Systems this run set out to size. */
  evaluated: number
  /** Systems that produced a usable sizing result. */
  sized: number
  /** Sized systems with at least one complete rented or purchase price. */
  sizedAndPriced: number
  /** Sized systems with no complete price on either path. */
  sizedUnpriced: number
  /** Systems that returned an error or no feasible configuration. */
  failed: number
  /** Systems with neither a result nor an error, after a cancelled run. */
  notFinished: number
}

/**
 * Four different things get called "systems" on this page, and a system count
 * is not a GPU count. Keep them apart: attempted, sized, sized and priced, and
 * failed always add up to the attempted set.
 */
export function evaluationCounts(input: {
  evaluatedSystemIds: readonly string[]
  sizedSystemIds: ReadonlySet<string>
  pricedSystemIds: ReadonlySet<string>
  failedSystemIds: ReadonlySet<string>
}): EvaluationCounts {
  const evaluated = new Set(input.evaluatedSystemIds)
  const sized = [...evaluated].filter(id => input.sizedSystemIds.has(id))
  const sizedAndPriced = sized.filter(id => input.pricedSystemIds.has(id)).length
  const failed = [...evaluated].filter(id => !input.sizedSystemIds.has(id) && input.failedSystemIds.has(id)).length
  return {
    evaluated: evaluated.size,
    sized: sized.length,
    sizedAndPriced,
    sizedUnpriced: sized.length - sizedAndPriced,
    failed,
    notFinished: evaluated.size - sized.length - failed,
  }
}
