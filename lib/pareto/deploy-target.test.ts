import { describe, expect, it } from 'vitest'

import type { EngineSection } from '../api/engine'
import type { Candidate } from '../types/pareto'
import { candidateDeployBlock, resolveDeployTarget, type DeployResolveInput } from './deploy-target'

const ENGINE: EngineSection = {
  model: 'org/model',
  backend: 'vllm',
  backend_version: null,
  mode: 'agg',
  agg: null,
  prefill: null,
  decode: null,
  router: null,
}

const PARAMS = {
  system: 'h200_sxm',
  isl: 512,
  osl: 128,
  target_concurrency: 32,
  model_config: { hidden_size: 8 },
}

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1, pp: 1, attention_dp: 1, replicas: 1 },
    used_gpus: 1,
    metrics: {},
    objectives: null,
    transfer_delay_modeled: false,
    provenance_sources: ['sdk'],
    simulator: 'aisimulate',
    engine: ENGINE,
    ...overrides,
  }
}

function input(overrides: Partial<DeployResolveInput> = {}): DeployResolveInput {
  return {
    runMode: 'sizing',
    isLoading: false,
    inputsDirty: false,
    params: PARAMS,
    result: { engine: ENGINE },
    candidates: [],
    selectedCandidateId: null,
    ...overrides,
  }
}

describe('candidateDeployBlock', () => {
  it('lets a feasible row with engine limits through', () => {
    expect(candidateDeployBlock(candidate())).toBeNull()
  })

  it('refuses a row the sweep could not measure', () => {
    expect(candidateDeployBlock(candidate({ status: 'timed_out' })))
      .toContain('Only feasible candidates can be deployed')
  })

  it('refuses a row that reported no engine limits', () => {
    expect(candidateDeployBlock(candidate({ engine: null })))
      .toContain('did not report the engine limits')
  })
})

describe('resolveDeployTarget', () => {
  it('renders a plain sizing answer from its own result', () => {
    const resolved = resolveDeployTarget(input())

    expect(resolved.disabledReason).toBeNull()
    expect(resolved.target).toEqual({
      engine: ENGINE,
      system: 'h200_sxm',
      isl: 512,
      osl: 128,
      concurrency: 32,
      modelConfigData: { hidden_size: 8 },
      accessibleName: null,
    })
  })

  it('withholds the action while a calculation runs', () => {
    expect(resolveDeployTarget(input({ isLoading: true })))
      .toEqual({ target: null, disabledReason: 'A calculation is running; render when it finishes.' })
  })

  it('withholds the action after the inputs move', () => {
    expect(resolveDeployTarget(input({ inputsDirty: true })).disabledReason)
      .toContain('The inputs changed after this result')
  })

  it('withholds the action before a calculation', () => {
    expect(resolveDeployTarget(input({ params: null })).disabledReason)
      .toContain('Run a calculation first')
    expect(resolveDeployTarget(input({ result: null })).disabledReason)
      .toContain('Run a calculation first')
  })

  it('renders the selected sweep row and names it', () => {
    const row = candidate({ candidate_id: 'candidate-000003' })
    const resolved = resolveDeployTarget(input({
      runMode: 'pareto',
      result: null,
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    }))

    expect(resolved.disabledReason).toBeNull()
    expect(resolved.target?.engine).toBe(ENGINE)
    expect(resolved.target?.accessibleName).toBe('candidate-003')
    // A sweep row was measured at a load the sweep chose, not the sizing target.
    expect(resolved.target?.concurrency).toBeNull()
  })

  it('renders the projected recommendation at the sizing target', () => {
    const row = candidate({
      candidate_id: 'sizing-recommendation',
      provenance_sources: ['sizing recommendation'],
    })
    const resolved = resolveDeployTarget(input({
      runMode: 'pareto',
      result: null,
      candidates: [row],
      selectedCandidateId: row.candidate_id,
    }))

    expect(resolved.target?.accessibleName).toBe('Sizing recommendation')
    expect(resolved.target?.concurrency).toBe(32)
  })

  it('asks for a selection before there is a row to render', () => {
    expect(resolveDeployTarget(input({ runMode: 'pareto', result: null })).disabledReason)
      .toContain('Select a candidate in the table')
  })

  it('carries the row reason when the selection cannot deploy', () => {
    const failed = candidate({ status: 'infeasible' })
    const withoutEngine = candidate({ candidate_id: 'candidate-000002', engine: null })

    expect(resolveDeployTarget(input({
      runMode: 'pareto',
      candidates: [failed],
      selectedCandidateId: failed.candidate_id,
    })).disabledReason).toContain('Only feasible candidates can be deployed')

    expect(resolveDeployTarget(input({
      runMode: 'pareto',
      candidates: [withoutEngine],
      selectedCandidateId: withoutEngine.candidate_id,
    })).disabledReason).toContain('did not report the engine limits')
  })
})
