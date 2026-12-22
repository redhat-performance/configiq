import { describe, expect, it } from 'vitest'
import {
  classifySizingFailure,
  evaluationCounts,
  failureCategory,
  FAILURE_CATEGORY_LABELS,
  summarizeSizingFailures,
  type SizingFailure,
} from './sizing-failures'

function failure(code: string | null, message = 'diagnostic'): SizingFailure {
  return { systemId: 'h100_sxm', code, message, model: 'Qwen/Qwen3-8B', backend: 'vllm' }
}

describe('classifySizingFailure', () => {
  it('reads the API error code', () => {
    expect(classifySizingFailure(failure('AISIM_TIMEOUT'))).toBe('timeout')
    expect(classifySizingFailure(failure('AISIM_NO_CONFIGURATION'))).toBe('targets-unmet')
    expect(classifySizingFailure(failure('AISIM_UNAVAILABLE'))).toBe('other')
    expect(classifySizingFailure(failure(null))).toBe('other')
  })

  it('does not infer a category from the wording of the diagnostic', () => {
    const wording = 'The recommendation search reached its time budget without a feasible configuration.'
    expect(classifySizingFailure(failure(null, wording))).toBe('other')
    expect(classifySizingFailure(failure('AISIM_NO_CONFIGURATION', wording))).toBe('targets-unmet')
  })
})

describe('summarizeSizingFailures', () => {
  it('reports a timeout as unverified and offers a target review', () => {
    const summary = summarizeSizingFailures([failure('AISIM_TIMEOUT'), failure('AISIM_NO_CONFIGURATION')], 4)
    expect(summary.summary).toBe(
      'The search timed out on 1 of 4 GPU systems. No configuration was verified for the selected targets.',
    )
    expect(summary.timedOutSystems).toBe(1)
    expect(summary.canReviewTargets).toBe(true)
  })

  it('reports unmet targets only when every failure is one', () => {
    const summary = summarizeSizingFailures([failure('AISIM_NO_CONFIGURATION'), failure('AISIM_NO_CONFIGURATION')], 2)
    expect(summary.summary).toBe('The search did not find a configuration that met the selected targets.')
    expect(summary.timedOutSystems).toBe(0)
    expect(summary.canReviewTargets).toBe(true)
  })

  it('does not suggest changing targets for a service failure', () => {
    const summary = summarizeSizingFailures([failure('AISIM_UNAVAILABLE'), failure('AISIM_NO_CONFIGURATION')], 2)
    expect(summary.summary).toBe('The sizing service did not return a usable configuration. See details or retry.')
    expect(summary.canReviewTargets).toBe(true)
    const outage = summarizeSizingFailures([failure('AISIM_UNAVAILABLE')], 1)
    expect(outage.canReviewTargets).toBe(false)
    expect(outage.timedOutSystems).toBe(0)
  })

  it('handles a run with no recorded failure', () => {
    const summary = summarizeSizingFailures([], 0)
    expect(summary.summary).toBe('The sizing service did not return a usable configuration. See details or retry.')
    expect(summary.canReviewTargets).toBe(false)
  })
})

describe('failureCategory', () => {
  it.each([
    ['AISIM_UNSUPPORTED', 'unsupported'], ['MODEL_NOT_FOUND', 'unsupported'],
    ['AUTH_REQUIRED', 'credentials'], ['INVALID_REQUEST', 'rejected'],
    ['OOM', 'does-not-fit'], ['OOM_KV_CACHE', 'does-not-fit'], ['NO_FIT', 'does-not-fit'],
    ['AISIM_NO_CONFIGURATION', 'targets-unmet'],
  ] as const)('reads %s as %s', (code, category) => {
    expect(failureCategory(failure(code))).toBe(category)
  })

  it.each(['AISIM_TIMEOUT', 'AISIM_BUSY', 'AISIM_UNAVAILABLE', 'NETWORK_ERROR', 'AISIM_INVALID_RESPONSE', 'SIMULATOR_MISMATCH', null])(
    'never reads a service failure (%s) as the hardware being infeasible', code => {
      expect(failureCategory(failure(code))).toBe('unverified')
    })

  it('does not infer a category from the wording', () => {
    expect(failureCategory(failure(null, 'The model does not fit in memory'))).toBe('unverified')
  })

  it('describes every category without implying infeasibility for an unverified one', () => {
    expect(Object.keys(FAILURE_CATEGORY_LABELS).sort()).toEqual(['credentials', 'does-not-fit', 'rejected', 'targets-unmet', 'unsupported', 'unverified'])
    expect(FAILURE_CATEGORY_LABELS.unverified.detail).toContain('does not rule the hardware out')
    expect(FAILURE_CATEGORY_LABELS.credentials.detail).toContain('Hugging Face token')
    expect(FAILURE_CATEGORY_LABELS.credentials.detail).not.toContain('cannot model')
    expect(FAILURE_CATEGORY_LABELS.rejected.detail).toContain('failed validation')
  })
})

describe('evaluationCounts', () => {
  const ids = (...values: string[]) => new Set(values)

  it('keeps attempted, sized, priced and failed apart, and they add up', () => {
    const counts = evaluationCounts({
      evaluatedSystemIds: ['a', 'b', 'c', 'd', 'e'],
      sizedSystemIds: ids('a', 'b', 'c'), pricedSystemIds: ids('a', 'b'), failedSystemIds: ids('d', 'e'),
    })
    expect(counts).toEqual({ evaluated: 5, sized: 3, sizedAndPriced: 2, sizedUnpriced: 1, failed: 2, notFinished: 0 })
    expect(counts.sized + counts.failed + counts.notFinished).toBe(counts.evaluated)
  })

  it('counts systems nobody has answered for after a cancelled run', () => {
    const counts = evaluationCounts({
      evaluatedSystemIds: ['a', 'b', 'c'], sizedSystemIds: ids('a'), pricedSystemIds: ids('a'), failedSystemIds: ids('b'),
    })
    expect(counts).toMatchObject({ sized: 1, failed: 1, notFinished: 1 })
  })

  it('ignores results and failures for systems outside the attempted set', () => {
    const counts = evaluationCounts({
      evaluatedSystemIds: ['a'], sizedSystemIds: ids('a', 'z'), pricedSystemIds: ids('a', 'z'), failedSystemIds: ids('y'),
    })
    expect(counts).toEqual({ evaluated: 1, sized: 1, sizedAndPriced: 1, sizedUnpriced: 0, failed: 0, notFinished: 0 })
  })

  it('does not count a system that failed and later sized as failed', () => {
    const counts = evaluationCounts({
      evaluatedSystemIds: ['a'], sizedSystemIds: ids('a'), pricedSystemIds: ids(), failedSystemIds: ids('a'),
    })
    expect(counts).toMatchObject({ sized: 1, sizedUnpriced: 1, failed: 0 })
  })
})
