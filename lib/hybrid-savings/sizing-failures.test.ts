import { describe, expect, it } from 'vitest'
import {
  classifySizingFailure,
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
