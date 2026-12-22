import { describe, expect, it } from 'vitest'
import type { RecommendSearchSummary, RecommendSweepMeta } from '@/lib/api/recommend'
import { recommendCoverageLine } from './coverage'

function searchSummary(overrides: Partial<RecommendSearchSummary> = {}): RecommendSearchSummary {
  return {
    strategy: 'aggregate_tp_and_pd_grid',
    candidate_gpus: [1, 2, 4],
    evaluated_gpus: [1],
    max_candidates: 3,
    configured_max_gpus: 1024,
    hardware_max_gpus: 16,
    effective_max_gpus: 16,
    time_budget_seconds: 60,
    budget_exhausted: false,
    evaluated_configurations: 1,
    ...overrides,
  }
}

function sweepMeta(overrides: Partial<RecommendSweepMeta> = {}): RecommendSweepMeta {
  return {
    runId: 'run-1',
    algorithm: 'enumerate',
    seed: null,
    maxTrials: 4,
    evaluated: 2,
    feasible: 1,
    timedOut: 0,
    budgetExhausted: false,
    strictSla: false,
    windowMinGpus: 1,
    windowMaxGpus: 16,
    evaluatedGpus: [1, 2],
    configuredMaxGpus: 1024,
    effectiveMaxGpus: 16,
    modesSearched: ['agg', 'disagg'],
    ...overrides,
  }
}

describe('recommendCoverageLine', () => {
  it('merges the search summary and sweep into one line without repeating facts', () => {
    const line = recommendCoverageLine({ searchSummary: searchSummary(), sweep: sweepMeta({ evaluated: 1, evaluatedGpus: [1] }) })

    expect(line).toBe(
      'Search: window 1–16 GPUs · evaluated 1 configuration on 1 GPU · '
      + 'aggregate tp and pd grid · (configured 1024, hardware 16) · 60s.',
    )
    // The header carries the simulator, and the merged line states each fact once.
    expect(line).not.toContain('blis')
    expect(line?.match(/evaluated/g)).toHaveLength(1)
    expect(line?.match(/16/g)).toHaveLength(2)
  })

  it('names the modes only when the strategy does not already cover them', () => {
    const named = recommendCoverageLine({
      searchSummary: searchSummary({ strategy: 'windowed', evaluated_configurations: 4 }),
      sweep: sweepMeta({ evaluated: 4, evaluatedGpus: [1, 2, 4, 8] }),
    })
    expect(named).toContain('searched aggregated and disaggregated')

    const covered = recommendCoverageLine({
      searchSummary: searchSummary({ strategy: 'aggregate_tp_and_pd_grid' }),
      sweep: sweepMeta(),
    })
    expect(covered).not.toContain('searched aggregated')
  })

  it('pluralizes configurations and GPUs from the reported values', () => {
    const line = recommendCoverageLine({
      searchSummary: searchSummary({ evaluated_configurations: 2, evaluated_gpus: [1, 2] }),
      sweep: sweepMeta({ windowMinGpus: 2, windowMaxGpus: 2, evaluatedGpus: [1, 2] }),
    })

    expect(line).toBe(
      'Search: window 2 GPUs · evaluated 2 configurations on 1, 2 GPUs · '
      + 'aggregate tp and pd grid · (configured 1024, hardware 16) · 60s.',
    )
  })

  it('falls back to the evaluated GPU sizes when no configuration count is reported', () => {
    const line = recommendCoverageLine({
      searchSummary: searchSummary({ evaluated_configurations: undefined }),
      sweep: sweepMeta({ evaluated: null, evaluatedGpus: [4], windowMinGpus: 4, windowMaxGpus: 4 }),
    })

    expect(line).toBe(
      'Search: window 4 GPUs · evaluated 4 GPUs · aggregate tp and pd grid · '
      + '(configured 1024, hardware 16) · 60s.',
    )
  })

  it('states the sweep alone when no search summary is present', () => {
    const line = recommendCoverageLine({ sweep: sweepMeta() })

    expect(line).toBe(
      'Searched 1–16 GPUs · evaluated 2 configurations on 1, 2 GPUs · '
      + 'searched aggregated and disaggregated.',
    )
  })

  it('reports a budget-truncated sweep and its window', () => {
    const line = recommendCoverageLine({
      sweep: sweepMeta({
        evaluated: 1,
        evaluatedGpus: [1],
        windowMinGpus: 1,
        windowMaxGpus: 16,
        budgetExhausted: true,
      }),
    })

    expect(line).toBe(
      'Searched 1–16 GPUs · evaluated 1 configuration on 1 GPU · '
      + 'searched aggregated and disaggregated · time budget reached.',
    )
  })

  it('omits the window when only the search summary is present', () => {
    const line = recommendCoverageLine({
      searchSummary: searchSummary({
        strategy: 'tensor_parallel_only',
        evaluated_configurations: 3,
        evaluated_gpus: [1, 2],
        configured_max_gpus: 16,
        hardware_max_gpus: 8,
        effective_max_gpus: 8,
      }),
    })

    expect(line).toBe(
      'Search: evaluated 3 configurations on 1, 2 GPUs · tensor parallel only · '
      + '(configured 16, hardware 8) · 60s.',
    )
  })

  it('returns null when the response carries neither search fact', () => {
    expect(recommendCoverageLine({})).toBeNull()
  })
})
