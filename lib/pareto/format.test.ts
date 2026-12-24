import { describe, expect, it } from 'vitest'

import { describeCandidateId, displayCandidateName, formatCandidateId } from './format'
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

describe('describeCandidateId', () => {
  it('reads an aggregate id with every segment', () => {
    expect(describeCandidateId('agg-tp2-pp2-dp2-mep4-r8-sstep-c268')).toBe(
      'Aggregate deployment, 2-way tensor-parallel shards, 2-way pipeline stages, '
      + '2-way attention data-parallel width, 4-way expert parallel width, '
      + '8 replicas, step strategy, run at 268 concurrent requests',
    )
  })

  it('reads a prefill/decode id, naming each pool', () => {
    expect(describeCandidateId('pd-p2x1-d4x2-c16')).toBe(
      'Prefill/decode deployment, prefill: 2-way tensor parallel × 1 replica, '
      + 'decode: 4-way tensor parallel × 2 replicas, run at 16 concurrent requests',
    )
  })

  it('names the copy suffix of a repeated shape', () => {
    expect(describeCandidateId('agg-tp1-r1-c4-2')).toBe(
      'Aggregate deployment, 1-way tensor-parallel shards, 1 replica, run at 4 concurrent requests, duplicate shape, copy 2',
    )
  })

  it('says a row without a load segment never recorded one', () => {
    expect(describeCandidateId('pd-p1x1-d1x1')).toBe(
      'Prefill/decode deployment, prefill: 1-way tensor parallel × 1 replica, '
      + 'decode: 1-way tensor parallel × 1 replica, no recorded load',
    )
  })

  it('reads the pool widths a prefill/decode id can carry', () => {
    expect(describeCandidateId('pd-p8x1-mtp8-d4x2-pp2-c16')).toBe(
      'Prefill/decode deployment, prefill: 8-way tensor parallel × 1 replica, '
      + 'prefill 8-way expert tensor shards, decode: 4-way tensor parallel × 2 replicas, '
      + 'decode 2-way pipeline stages, run at 16 concurrent requests',
    )
  })

  it('returns null for ids the sweep grammar did not produce', () => {
    expect(describeCandidateId('candidate-000001')).toBeNull()
    expect(describeCandidateId('sizing-recommendation')).toBeNull()
    expect(describeCandidateId('agg-what-c1')).toBeNull()
  })
})
