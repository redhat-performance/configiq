import { describe, expect, it } from 'vitest'

import type { EngineField, EngineRole, EngineSection } from '../api/engine'
import type { ModelInfo } from '../api/model-info'
import type { Candidate } from '../types/pareto'
import { costingFor } from './__fixtures__/costing'
import { buildCandidateEntry, candidateDeploymentShape } from './candidate-entry'

const evaluated = (value: boolean | number | string): EngineField => ({ value, source: 'evaluated' })
const notModeled = (): EngineField => ({ value: null, source: 'not-modeled' })

function role(overrides: Partial<EngineRole> = {}): EngineRole {
  return {
    replicas: evaluated(1),
    tensor_parallel_size: evaluated(4),
    pipeline_parallel_size: evaluated(1),
    data_parallel_size: evaluated(1),
    context_parallel_size: evaluated(1),
    decode_context_parallel_size: evaluated(1),
    moe_tensor_parallel_size: evaluated(4),
    moe_expert_parallel_size: evaluated(1),
    max_model_len: evaluated(4096),
    max_num_seqs: evaluated(32),
    max_num_batched_tokens: evaluated(8192),
    block_size: evaluated(64),
    gpu_memory_utilization: evaluated(0.9),
    enable_prefix_caching: notModeled(),
    enable_chunked_prefill: evaluated(true),
    kv_cache_dtype: evaluated('fp8'),
    quantization: evaluated('bf16'),
    extra_args: [],
    env: {},
    ...overrides,
  }
}

function engine(overrides: Partial<EngineSection> = {}): EngineSection {
  return {
    model: 'meta-llama/Llama-3.1-70B',
    backend: 'vllm',
    backend_version: '0.9.2',
    mode: 'agg',
    agg: role(),
    prefill: null,
    decode: null,
    router: null,
    ...overrides,
  }
}

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 4, pp: 1, replicas: 1 },
    used_gpus: 4,
    metrics: {
      mean_ttft_ms: 180,
      mean_tpot_ms: 22.5,
      mean_e2e_latency_ms: 3060,
      output_throughput_tok_s: 1600,
    },
    objectives: { throughput_per_user: 50, throughput_per_gpu: 400 },
    transfer_delay_modeled: false,
    provenance_sources: ['sdk'],
    simulator: 'aisim',
    engine: engine(),
    ...overrides,
  }
}

const input = {
  link: '/recommend?v=1&model=meta-llama%2FLlama-3.1-70B&system=h200',
  model: 'meta-llama/Llama-3.1-70B',
  system: 'h200_sxm',
  systemLabel: 'H200',
  backend: 'vllm',
  backendVersion: '0.9.0',
  workload: { isl: 2048, osl: 128 },
  gpus: 4,
  costing: costingFor('h200_sxm', 4, 1),
  now: new Date('2026-11-21T00:00:00.000Z'),
  id: 'entry-1',
}

describe('buildCandidateEntry', () => {
  it('records the figures the sweep reported and leaves unreported ones null', () => {
    const entry = buildCandidateEntry({ ...input, candidate: candidate() })

    expect(entry.kind).toBe('candidate')
    expect(entry.candidateId).toBe('candidate-000001')
    expect(entry.name).toBe('Llama-3.1-70B · H200 · candidate-001')
    expect(entry.mode).toBe('agg')
    expect(entry.workload).toEqual({
      isl: 2048,
      osl: 128,
      concurrency: null,
      weightPrecision: 'FP16',
      kvPrecision: 'FP8',
    })
    expect(entry.topology).toEqual({ tp: 4, pp: 1, replicas: 1, prefill: null, decode: null })
    expect(entry.figures).toMatchObject({
      gpus: 4,
      ttftMs: 180,
      tpotMs: 22.5,
      requestLatencyMs: 3060,
      tokensPerSecond: 1600,
      tokensPerSecondPerGpu: 400,
      tokensPerSecondPerUser: 50,
      // A sweep has no memory block and did not report the load it chose.
      weightMemoryGb: null,
      kvCachePerRequestMb: null,
      kvCacheUsedGb: null,
      totalVramGb: null,
    })
  })

  it('records the cost the caller priced for the candidate’s own deployment', () => {
    const entry = buildCandidateEntry({ ...input, candidate: candidate() })

    expect(entry.figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(entry.figures.cloudFiveYearUsd).toBe(40 * 730 * 60)
    expect(entry.figures.selfHostedMonthlyUsd).toBeGreaterThan(0)
    expect(entry.costBasis?.rented).toMatchObject({ status: 'priced', billedGpus: 8 })
  })

  it('has no cost when none was priced', () => {
    const entry = buildCandidateEntry({ ...input, costing: null, candidate: candidate() })
    expect(entry.figures.cloudMonthlyUsd).toBeNull()
    expect(entry.costBasis).toBeNull()
  })

  it('derives the deployment shape from the topology the sweep reported', () => {
    expect(candidateDeploymentShape(candidate(), 'h200_sxm', 4)).toEqual({ systemId: 'h200_sxm', gpusPerReplica: 4, replicas: 1 })
    const replicated = candidate({ topology: { ...candidate().topology, replicas: 2, tp: 2 } })
    expect(candidateDeploymentShape(replicated, 'h200_sxm', 4)).toEqual({ systemId: 'h200_sxm', gpusPerReplica: 2, replicas: 2 })
    const unevenReplicas = candidate({ topology: { ...candidate().topology, replicas: 3 } })
    expect(candidateDeploymentShape(unevenReplicas, 'h200_sxm', 4)).toEqual({ systemId: 'h200_sxm', gpusPerReplica: 4, replicas: 1 })
  })

  it('accepts the metric spellings the services publish', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate({
        metrics: {
          ttft_ms: 90,
          itl_ms: 11,
          request_latency_ms: 1500,
          tokens_per_second: 900,
        },
      }),
    })

    expect(entry.figures).toMatchObject({
      ttftMs: 90,
      tpotMs: 11,
      requestLatencyMs: 1500,
      tokensPerSecond: 900,
    })
  })

  it('keeps per-pool precision and topology for a disaggregated candidate', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate({
        mode: 'disagg',
        topology: {
          deployment_mode: 'disagg',
          prefill_tp: 2,
          prefill_pp: 1,
          prefill_replicas: 2,
          decode_tp: 8,
          decode_pp: 2,
          decode_replicas: 3,
        },
        engine: engine({
          mode: 'disagg',
          agg: null,
          prefill: role({ tensor_parallel_size: evaluated(2), quantization: evaluated('fp8') }),
          decode: role({ tensor_parallel_size: evaluated(8), kv_cache_dtype: evaluated('bf16') }),
        }),
      }),
    })

    expect(entry.mode).toBe('disagg')
    expect(entry.topology).toEqual({
      tp: null,
      pp: null,
      replicas: null,
      prefill: { tp: 2, pp: 1, workers: 2 },
      decode: { tp: 8, pp: 2, workers: 3 },
    })
    expect(entry.workload.weightPrecision).toBe('FP8 · FP16')
    expect(entry.workload.kvPrecision).toBe('FP8 · FP16')
  })

  it('reports precision as unavailable rather than guessing without engine limits', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate({ engine: null }),
    })

    expect(entry.workload.weightPrecision).toBe('not reported')
    expect(entry.workload.kvPrecision).toBe('not reported')
    expect(entry.deployment).toBeNull()
    expect(entry.engineVersion).toBeNull()
  })

  it('keeps a mode the build does not translate verbatim', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate({ mode: 'elastic' }),
    })

    expect(entry.mode).toBe('elastic')
  })

  it('records no mode when the sweep reported none', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate({ mode: '' }),
    })

    expect(entry.mode).toBeNull()
  })

  it('carries the evaluated engine and the supplied model config for deployment', () => {
    const entry = buildCandidateEntry({
      ...input,
      candidate: candidate(),
      deploymentModelConfigData: { hidden_size: 8192 },
    })

    expect(entry.engineVersion).toBe('0.9.2')
    expect(entry.backend).toBe('vllm')
    expect(entry.deployment).toEqual({
      engine: engine(),
      modelConfigData: { hidden_size: 8192 },
    })
  })

  it('records the sweep\'s own architecture facts when it reported them', () => {
    const modelInfo: ModelInfo = {
      model: 'meta-llama/Llama-3.1-70B',
      available: false,
      isMoe: null,
      architecture: null,
      source: null,
      reason: 'The model config could not be pinned.',
    }
    const entry = buildCandidateEntry({ ...input, candidate: candidate(), modelInfo })

    expect(entry.modelInfo).toEqual(modelInfo)
  })
})
