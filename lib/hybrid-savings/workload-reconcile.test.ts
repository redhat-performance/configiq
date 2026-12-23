import { describe, expect, it } from 'vitest'
import type { HybridWorkload } from './calc'
import { analyzeRequestMix, REQUEST_MIX_ALIGNMENT_TOLERANCE } from './workload-basis'
import { reconciliationOptions, requestsOf, totalsForRequests, type ReconcileField } from './workload-reconcile'

function workload(overrides: Partial<HybridWorkload> = {}): HybridWorkload {
  return {
    monthlyInputTokens: 2_000_000_000, monthlyOutputTokens: 500_000_000,
    averageInputTokens: 2_048, averageOutputTokens: 128,
    activeHoursPerMonth: 730, peakToAverage: 1,
    ...overrides,
  }
}

const option = (options: ReturnType<typeof reconciliationOptions>, field: ReconcileField) =>
  options.find(candidate => candidate.field === field)!

// The example in the issue: 100M input at 2,000 tokens/request implies 50,000
// requests; 10M output at 100 tokens/request implies 100,000.
const issueExample = workload({
  monthlyInputTokens: 100_000_000, monthlyOutputTokens: 10_000_000,
  averageInputTokens: 2_000, averageOutputTokens: 100,
})

describe('reconciliationOptions', () => {
  it('offers one change per quantity, each of which makes the totals and shape agree', () => {
    const options = reconciliationOptions(issueExample, 0)
    expect(options.map(o => o.field).sort()).toEqual(
      ['averageInputTokens', 'averageOutputTokens', 'monthlyInputTokens', 'monthlyOutputTokens'])
    expect(option(options, 'averageInputTokens')).toMatchObject({ from: 2_000, to: 1_000 })
    expect(option(options, 'monthlyInputTokens')).toMatchObject({ from: 100_000_000, to: 200_000_000 })
    expect(option(options, 'averageOutputTokens')).toMatchObject({ from: 100, to: 200 })
    expect(option(options, 'monthlyOutputTokens')).toMatchObject({ from: 10_000_000, to: 5_000_000 })
    for (const o of options) {
      expect(analyzeRequestMix({ ...issueExample, [o.field]: o.to! }).aligned).toBe(true)
    }
  })

  it('changes exactly one field', () => {
    for (const o of reconciliationOptions(issueExample, 0)) {
      const revised = { ...issueExample, [o.field]: o.to! }
      const changed = (Object.keys(issueExample) as (keyof HybridWorkload)[]).filter(key => revised[key] !== issueExample[key])
      expect(changed).toEqual([o.field])
    }
  })

  it('says what else each change affects, separating request shape from volume', () => {
    const options = reconciliationOptions(issueExample, 0)
    expect(option(options, 'averageInputTokens').effect).toContain('request shape')
    expect(option(options, 'averageInputTokens').effect).toContain('Monthly totals stay')
    expect(option(options, 'averageInputTokens').effect).toContain('can change which hosted tariff')
    expect(option(options, 'monthlyInputTokens').effect).toContain('hosted bill')
    expect(option(options, 'monthlyInputTokens').effect).toContain('simulated performance stay')
  })

  it('offers nothing when the workload already agrees, at and inside the tolerance', () => {
    expect(reconciliationOptions(workload({ averageInputTokens: 512 }), 0)).toEqual([])
    const exact = workload({ monthlyInputTokens: 1_000_000, averageInputTokens: 1_000, monthlyOutputTokens: 100_000, averageOutputTokens: 100 })
    expect(reconciliationOptions(exact, 0)).toEqual([])
    // Output side exactly at the tolerance boundary is still aligned.
    const atBoundary = workload({ ...exact, monthlyOutputTokens: Math.round(100_000 * (1 - REQUEST_MIX_ALIGNMENT_TOLERANCE)) })
    expect(analyzeRequestMix(atBoundary).aligned).toBe(true)
    expect(reconciliationOptions(atBoundary, 0)).toEqual([])
  })

  it('starts offering once the mismatch is just beyond the tolerance', () => {
    const exact = workload({ monthlyInputTokens: 1_000_000, averageInputTokens: 1_000, monthlyOutputTokens: 100_000, averageOutputTokens: 100 })
    const beyond = workload({ ...exact, monthlyOutputTokens: Math.round(100_000 * (1 - REQUEST_MIX_ALIGNMENT_TOLERANCE * 2)) })
    expect(reconciliationOptions(beyond, 0).length).toBe(4)
  })

  it('offers nothing for a one-sided workload, which has nothing to compare', () => {
    expect(reconciliationOptions(workload({ monthlyOutputTokens: 0 }), 0)).toEqual([])
    expect(reconciliationOptions(workload({ monthlyInputTokens: 0 }), 0)).toEqual([])
    expect(reconciliationOptions(workload({ monthlyInputTokens: Number.POSITIVE_INFINITY }), 0)).toEqual([])
  })

  it('refuses a shorter average input than the cached prefix, and still offers the rest', () => {
    const options = reconciliationOptions(workload(), 600)
    expect(option(options, 'averageInputTokens').to).toBeNull()
    expect(option(options, 'averageInputTokens').reason).toContain('cached prefix')
    expect(option(options, 'monthlyInputTokens').to).not.toBeNull()
  })

  it('refuses results that are not whole tokens this page can use', () => {
    const huge = reconciliationOptions(workload({
      monthlyInputTokens: 9e18, monthlyOutputTokens: 1, averageInputTokens: 1, averageOutputTokens: 1_000,
    }), 0)
    expect(option(huge, 'averageInputTokens').to).toBeNull()
    expect(option(huge, 'averageInputTokens').reason).toContain('not a whole number')

    const tiny = reconciliationOptions(workload({ monthlyInputTokens: 10, averageOutputTokens: 1 }), 0)
    expect(option(tiny, 'averageInputTokens').to).toBeNull()
    expect(option(tiny, 'averageInputTokens').reason).toContain('below one token')
  })

  it('refuses a volume change that would pass the planning horizon', () => {
    const near = workload({
      monthlyInputTokens: 400_000_000_000, monthlyOutputTokens: 700_000_000_000,
      averageInputTokens: 1_000, averageOutputTokens: 100,
    })
    // Input side implies 400M requests, output 7B: raising input tokens to match is 7T.
    const options = reconciliationOptions(near, 0)
    expect(option(options, 'monthlyInputTokens').to).toBeNull()
    expect(option(options, 'monthlyInputTokens').reason).toContain('1T planning horizon')
    expect(option(options, 'monthlyOutputTokens').to).not.toBeNull()
  })

  it('refuses a change that rounding keeps outside the tolerance', () => {
    const options = reconciliationOptions(workload({
      monthlyInputTokens: 1, monthlyOutputTokens: 3, averageInputTokens: 3, averageOutputTokens: 1,
    }), 0)
    expect(option(options, 'averageInputTokens').to).toBeNull()
  })
})

describe('request mode', () => {
  it('derives whole-token totals for a request count and shape', () => {
    expect(totalsForRequests(50_000, 2_000, 100)).toEqual({ monthlyInputTokens: 100_000_000, monthlyOutputTokens: 5_000_000 })
    expect(totalsForRequests(1_234_567, 2_048, 128)).toEqual({
      monthlyInputTokens: 1_234_567 * 2_048, monthlyOutputTokens: 1_234_567 * 128,
    })
  })

  it('treats invalid requests as none', () => {
    expect(totalsForRequests(Number.NaN, 1, 1)).toEqual({ monthlyInputTokens: 0, monthlyOutputTokens: 0 })
    expect(totalsForRequests(-5, 1, 1)).toEqual({ monthlyInputTokens: 0, monthlyOutputTokens: 0 })
  })

  it('reads the request count back from totals it produced, so a link restores it', () => {
    for (const requests of [1, 7, 1_171_875, 123_456_789]) {
      const totals = totalsForRequests(requests, 2_048, 128)
      expect(requestsOf(workload({ ...totals }))).toBe(requests)
    }
  })

  it('carries the larger count when totals disagree, as sizing does', () => {
    expect(requestsOf(issueExample)).toBe(100_000)
    expect(requestsOf(workload({ monthlyInputTokens: 0, monthlyOutputTokens: 0 }))).toBe(0)
  })

  it('never reads a positive workload as zero requests', () => {
    expect(requestsOf(workload({ monthlyInputTokens: 1, monthlyOutputTokens: 1 }))).toBe(1)
    expect(requestsOf(workload({ monthlyInputTokens: 1, monthlyOutputTokens: 0 }))).toBe(1)
    expect(requestsOf(workload({ monthlyInputTokens: 0, monthlyOutputTokens: 0 }))).toBe(0)
  })
})
