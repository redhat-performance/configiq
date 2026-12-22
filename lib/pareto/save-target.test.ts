import { describe, expect, it } from 'vitest'

import type { RecommendResult } from '../api/recommend'
import type { Candidate } from '../types/pareto'
import { candidateSaveBlock, resolveSaveTarget } from './save-target'

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1, pp: 1, replicas: 1 },
    used_gpus: 2,
    metrics: {},
    objectives: null,
    transfer_delay_modeled: false,
    provenance_sources: ['sdk'],
    simulator: 'aisim',
    ...overrides,
  }
}

const result = { simulator: 'aisim' } as unknown as RecommendResult

function resolve(overrides: Partial<Parameters<typeof resolveSaveTarget>[0]> = {}) {
  return resolveSaveTarget({
    runMode: 'sizing',
    isLoading: false,
    inputsDirty: false,
    params: { system: 'h200' },
    result,
    candidates: [],
    selectedCandidateId: null,
    ...overrides,
  })
}

describe('candidateSaveBlock', () => {
  it('accepts a feasible candidate that reported a GPU count', () => {
    expect(candidateSaveBlock(candidate())).toBeNull()
  })

  it('refuses a candidate with no GPU count to price or compare', () => {
    expect(candidateSaveBlock(candidate({ used_gpus: null }))).toContain('did not report the GPU count')
    expect(candidateSaveBlock(candidate({ used_gpus: 0 }))).toContain('did not report the GPU count')
  })

  it('refuses a candidate the sweep marked infeasible', () => {
    expect(candidateSaveBlock(candidate({ status: 'timed_out' }))).toBe('Only feasible candidates can be saved.')
  })
})

describe('resolveSaveTarget', () => {
  it('saves a plain sizing result', () => {
    expect(resolve()).toEqual({
      kind: 'result',
      candidate: null,
      disabledReason: null,
      accessibleName: null,
    })
  })

  it('asks for a calculation before offering to save', () => {
    expect(resolve({ result: null }).disabledReason).toContain('Run a calculation first')
  })

  it('does not offer to save a running calculation', () => {
    expect(resolve({ isLoading: true }).disabledReason).toContain('A calculation is running; save when it finishes')
  })

  it('does not save a result the form has moved away from', () => {
    expect(resolve({ inputsDirty: true }).disabledReason).toContain('inputs changed after this result')
  })

  it('follows the selected sweep row', () => {
    const row = candidate()

    expect(resolve({
      runMode: 'pareto',
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    })).toEqual({
      kind: 'candidate',
      candidate: row,
      disabledReason: null,
      accessibleName: 'candidate-001',
    })
  })

  it('saves the sizing result when the selected row is its projection', () => {
    const row = candidate({ provenance_sources: ['sizing recommendation'] })

    expect(resolve({
      runMode: 'pareto',
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    })).toMatchObject({
      kind: 'result',
      disabledReason: null,
      accessibleName: 'candidate-001',
    })
  })

  it('asks for a row while a sweep has no rows', () => {
    expect(resolve({ runMode: 'pareto' }).disabledReason).toContain('Select a candidate in the table')
  })

  it('refuses a selected row that reported no GPU count', () => {
    const row = candidate({ used_gpus: null })

    expect(resolve({
      runMode: 'pareto',
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    }).disabledReason).toContain('did not report the GPU count')
  })

  it('keeps a projected row unavailable when the sizing half failed', () => {
    const row = candidate({ provenance_sources: ['sizing recommendation'] })

    const resolved = resolve({
      runMode: 'pareto',
      result: null,
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    })

    expect(resolved.disabledReason).toContain('sizing recommendation did not complete')
    expect(resolved.accessibleName).toBe('candidate-001')
  })
})
