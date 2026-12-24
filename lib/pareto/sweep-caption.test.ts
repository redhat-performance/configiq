import { describe, it, expect } from 'vitest'
import { describeFrontierDeployments, describeSweepCoverage } from './sweep-caption'

const feasible = { status: 'feasible' as const }
const infeasible = { status: 'infeasible' as const }
const timedOut = { status: 'timed_out' as const }

describe('describeSweepCoverage', () => {
  it('calls an enumerated sweep exhaustive only when the grid finished', () => {
    expect(
      describeSweepCoverage(
        { algorithm: 'enumerate', evaluated: 14, budgetExhausted: false },
        [feasible, feasible, infeasible, timedOut],
      ),
    ).toBe('14 evaluated · 2 feasible · 1 timed out · 1 infeasible — exhaustive over the enumerated grid.')
  })

  it('reports budget exhaustion instead of claiming an exhaustive enumeration', () => {
    expect(
      describeSweepCoverage(
        { algorithm: 'enumerate', evaluated: 6, budgetExhausted: true },
        [feasible],
      ),
    ).toBe('6 evaluated · 1 feasible — the search time budget stopped the enumeration before every grid point ran.')
  })

  it('does not call a sampled sweep exhaustive', () => {
    expect(
      describeSweepCoverage(
        { algorithm: 'random', evaluated: 20, budgetExhausted: false },
        [feasible],
      ),
    ).toBe('20 sampled · 1 feasible — not exhaustive.')
  })

  it('reports a wall-clock budget stop for a sampled sweep', () => {
    expect(
      describeSweepCoverage(
        { algorithm: 'random', evaluated: 20, budgetExhausted: true },
        [feasible],
      ),
    ).toBe('20 sampled · 1 feasible — not exhaustive: the search time budget was reached.')
  })

  describe('a planned sweep', () => {
    const planned = {
      algorithm: 'screened_enumeration',
      evaluated: 252,
      maxTrials: 728,
      budgetExhausted: false,
      skippedExact: 165,
      skippedScreened: 311,
      skippedUnrun: 0,
      anchorConcurrency: [4, 32],
    }

    it('says what it chose from, what ran, and what it left out', () => {
      expect(describeSweepCoverage(planned, [feasible, feasible, infeasible])).toBe(
        '252 of 728 grid points evaluated · 2 feasible · 1 infeasible — screened, not exhaustive: ' +
          '165 points that cannot change the frontier and 311 points of topologies beaten at the anchor loads ' +
          'at 4 and 32 concurrent requests were not run.',
      )
    })

    it('does not call a sweep with nothing screened out screened', () => {
      expect(
        describeSweepCoverage({ ...planned, evaluated: 574, skippedExact: 154, skippedScreened: 0 }, [feasible]),
      ).toBe(
        '574 of 728 grid points evaluated · 1 feasible — 154 points that cannot change the frontier were not run; every other point ran.',
      )
    })

    it('reports the time budget stopping the plan', () => {
      expect(
        describeSweepCoverage({ ...planned, budgetExhausted: true, skippedUnrun: 109 }, [feasible]),
      ).toBe(
        '252 of 728 grid points evaluated · 1 feasible — the search time budget stopped it before the plan finished (109 planned points did not run).',
      )
    })

    it('reports the time budget even when it cut a run short and left no point unrun', () => {
      expect(
        describeSweepCoverage({ ...planned, budgetExhausted: true, skippedUnrun: 0 }, [feasible]),
      ).toBe(
        '252 of 728 grid points evaluated · 1 feasible — the search time budget stopped it before the plan finished.',
      )
    })

    it('reports the run limit stopping the plan, which is not the time budget', () => {
      expect(
        describeSweepCoverage({ ...planned, skippedUnrun: 1 }, [feasible]),
      ).toBe(
        '252 of 728 grid points evaluated · 1 feasible — the run limit stopped it before the plan finished (1 planned point did not run).',
      )
    })

    it('never calls a planned sweep exhaustive', () => {
      for (const sweep of [planned, { ...planned, skippedScreened: 0 }]) {
        expect(describeSweepCoverage(sweep, [feasible])).not.toMatch(/exhaustive over/)
      }
    })
  })

  it('falls back to the ledger length when the sweep did not report a count', () => {
    expect(describeSweepCoverage(null, [feasible, feasible])).toBe(
      '2 sampled · 2 feasible — not exhaustive.',
    )
  })
})

describe('describeFrontierDeployments', () => {
  it('names only the deployments the sweep reported searching', () => {
    expect(describeFrontierDeployments({ modesSearched: ['agg'] })).toBe(
      'Efficiency trade-off across aggregated deployments',
    )
    expect(describeFrontierDeployments({ modesSearched: ['disagg'] })).toBe(
      'Efficiency trade-off across disaggregated deployments',
    )
  })

  it('names both deployments when the sweep covered both', () => {
    expect(describeFrontierDeployments({ modesSearched: ['agg', 'disagg'] })).toBe(
      'Efficiency trade-off across aggregated and disaggregated deployments',
    )
  })

  it('does not read a repeated mode as coverage of both', () => {
    // The contract keeps order and does not forbid repeats, so list length is
    // not evidence: two aggregate entries describe one deployment.
    expect(describeFrontierDeployments({ modesSearched: ['agg', 'agg'] })).toBe(
      'Efficiency trade-off across aggregated deployments',
    )
  })

  it('does not promise a search space the response did not report', () => {
    // No sweep yet, or a report with no usable mode facts: the header cannot
    // claim which deployments were compared.
    expect(describeFrontierDeployments(null)).toBe(
      'Efficiency trade-off for this workload',
    )
    expect(describeFrontierDeployments({ modesSearched: null })).toBe(
      'Efficiency trade-off for this workload',
    )
    expect(describeFrontierDeployments({ modesSearched: [] })).toBe(
      'Efficiency trade-off for this workload',
    )
  })
})
