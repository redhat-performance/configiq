import { describe, expect, it } from 'vitest'

import { displayCandidateName, formatCandidateId } from './format'
import type { Candidate } from '../types/pareto'

function candidate(id: string): Candidate {
  return {
    candidate_id: id,
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1, pp: 1, attention_dp: 1, replicas: 1 },
    used_gpus: 1,
    metrics: {},
    objectives: null,
    transfer_delay_modeled: false,
    provenance_sources: [],
    simulator: 'aisimulate',
  }
}

describe('formatCandidateId', () => {
  it('collapses AISim six-digit sequences to three digits', () => {
    expect(formatCandidateId('candidate-000001')).toBe('candidate-001')
    expect(formatCandidateId('candidate-000042')).toBe('candidate-042')
    expect(formatCandidateId('candidate-000999')).toBe('candidate-999')
  })

  it('keeps numbers above three digits intact', () => {
    expect(formatCandidateId('candidate-001234')).toBe('candidate-1234')
  })

  it('leaves non-AISim identifiers unchanged', () => {
    expect(formatCandidateId('agg-tp1-c1')).toBe('agg-tp1-c1')
  })
})

describe('displayCandidateName', () => {
  it('names a sweep row after its formatted identifier', () => {
    expect(displayCandidateName(candidate('candidate-000002'))).toBe('candidate-002')
  })

  it('names the projected row after where it came from', () => {
    expect(displayCandidateName(candidate('sizing-recommendation'))).toBe('Sizing recommendation')
  })
})
