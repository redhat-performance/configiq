import { describe, expect, it } from 'vitest'

import type { Candidate } from '../types/pareto'
import { COLLAPSE_THRESHOLD, defaultTableRows } from './table-rows'

function candidate(id: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: id,
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1 },
    used_gpus: 1,
    metrics: {},
    objectives: { throughput_per_user: 10, throughput_per_gpu: 10 },
    transfer_delay_modeled: false,
    provenance_sources: ['sweep'],
    simulator: 'sim-a',
    ...overrides,
  }
}

function rows(count: number): Candidate[] {
  return Array.from({ length: count }, (_, index) => candidate(`c${index}`))
}

const none = { frontierIds: new Set<string>(), topIds: null, selectedId: null }

describe('defaultTableRows', () => {
  it('shows a short table whole', () => {
    const feasible = rows(COLLAPSE_THRESHOLD)

    const result = defaultTableRows(feasible, { ...none, frontierIds: new Set(['c0']) })

    expect(result.shown).toEqual(feasible)
    expect(result.hidden).toBe(0)
  })

  it('keeps the frontier and hides the rest of a long table', () => {
    const feasible = rows(40)

    const result = defaultTableRows(feasible, { ...none, frontierIds: new Set(['c3', 'c17', 'c30']) })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c3', 'c17', 'c30'])
    expect(result.hidden).toBe(37)
  })

  it('keeps the service’s best-N as well as the frontier', () => {
    const result = defaultTableRows(rows(40), {
      ...none,
      frontierIds: new Set(['c3']),
      topIds: ['c5', 'c6'],
    })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c3', 'c5', 'c6'])
  })

  it('keeps the recommended row, however the sweep marked it', () => {
    const feasible = rows(40)
    feasible[9] = candidate('c9', { recommended: true })
    feasible[10] = candidate('sizing-recommendation')
    feasible[11] = candidate('c11', { provenance_sources: ['sizing recommendation'] })

    const result = defaultTableRows(feasible, { ...none, frontierIds: new Set(['c0']) })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c0', 'c9', 'sizing-recommendation', 'c11'])
  })

  it('always shows the selected row, so a chart click never selects an unseen row', () => {
    const result = defaultTableRows(rows(40), {
      ...none,
      frontierIds: new Set(['c3']),
      selectedId: 'c25',
    })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c3', 'c25'])
    expect(result.hidden).toBe(38)
  })

  it('keeps the table’s own order', () => {
    const result = defaultTableRows(rows(40), {
      ...none,
      frontierIds: new Set(['c30', 'c2']),
      selectedId: 'c15',
    })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c2', 'c15', 'c30'])
  })

  it('shows everything when nothing qualifies rather than an empty table', () => {
    const feasible = rows(40)

    const result = defaultTableRows(feasible, none)

    expect(result.shown).toHaveLength(40)
    expect(result.hidden).toBe(0)
  })

  it('ignores ids that are not in the table', () => {
    const result = defaultTableRows(rows(40), {
      ...none,
      frontierIds: new Set(['c1', 'missing']),
      topIds: ['also-missing'],
      selectedId: 'gone',
    })

    expect(result.shown.map(row => row.candidate_id)).toEqual(['c1'])
  })
})
