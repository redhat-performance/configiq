import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RecommendRequestSchema } from '../schemas'
import { callPareto, callRecommend, generateRequestId } from '../recommend'
import type { RecommendResult, RecommendErrorResponse } from '../recommend'

// ─── Fixtures ────────────────────────────────────────────────────────────────

const VALID_REQUEST = {
  model_path: 'meta-llama/Llama-3.1-70B-Instruct',
  system: 'h200_sxm',
  backend: 'vllm',
  isl: 2048,
  osl: 128,
  ttft: 1000,
  tpot: 30,
  target_concurrency: 32,
  prefix: 0,
  database_mode: 'HYBRID' as const,
  top_n: 5,
  simulator: 'aisim' as const,
}

const EXTERNAL_RESPONSE = {
  configs: [{
    total_gpus_needed: 4,
    replicas_needed: 1,
    num_total_gpus: 4,
    ttft: 599.81,
    concurrency: 128,
    tpot: 25.95,
    request_latency: 19643.78,
    tokens_per_second: 846.93,
    tokens_per_second_per_gpu: 211.73,
    tokens_per_second_per_user: 6.67,
    memory: 58.61,
    tp: 4,
    pp: 1,
    dp: 1,
  }],
  chosen_mode: 'agg',
}

const CAPACITY_OUTCOME = {
  target_concurrency: 64,
  context_per_sequence_tokens: 2176,
  shared_prefix_tokens: 2048,
  capacity_tokens: 150000,
  capacity_sequences: 68,
  fits: true,
  shortfall_sequences: null,
  shortfall_tokens: null,
  minimum_gpus: 2,
  per_rank_tokens: 75000,
  replicas: 2,
  attention_dp: 1,
  evaluated_shapes: 5,
  feasible_shapes: 5,
  exhaustive: true,
  performance_available: true,
  performance_unavailable_reason: null,
  simulator: 'aisim',
}

const CAPACITY_OPTION_OUTCOME = {
  ...CAPACITY_OUTCOME,
  mode: 'disagg',
  prefill_replicas: 1,
  decode_replicas: 2,
  prefill_gpus: 2,
  decode_gpus: 4,
  replicas: 2,
}

const CAPACITY_OPTIONS_RESPONSE = {
  ...EXTERNAL_RESPONSE,
  capacity: CAPACITY_OUTCOME,
  capacity_options: [
    {
      option_id: 'agg-t2-d1-mt2-me1-r2',
      rank: 1,
      role: 'minimum',
      gpus_over_minimum: 0,
      config: { ...EXTERNAL_RESPONSE.configs[0] },
      capacity: CAPACITY_OUTCOME,
    },
    {
      option_id: 'disagg-pt2-pd1-pr1-dt2-dd1-dr2-me1',
      rank: 2,
      role: 'disaggregated',
      gpus_over_minimum: 2,
      config: {
        total_gpus_needed: 6,
        replicas_needed: 1,
        num_total_gpus: 6,
        bs: 64,
        ttft: 700,
        tpot: 20,
        request_latency: 1980,
        concurrency: 64,
        tokens_per_second: 1200,
        tokens_per_second_per_gpu: 200,
        tokens_per_second_per_user: 18.75,
        memory: 50,
        mode: 'disagg',
        prefill_config: { tp: 2, pp: 1, dp: 1, num_workers: 1, batch_size: 64 },
        decode_config: { tp: 2, pp: 1, dp: 1, num_workers: 2, batch_size: 32 },
      },
      capacity: CAPACITY_OPTION_OUTCOME,
    },
  ],
}

const BLIS_EXTERNAL_RESPONSE = {
  ...EXTERNAL_RESPONSE,
  simulator: 'blis',
  search_summary: {
    strategy: 'tensor_parallel_only',
    candidate_gpus: [1, 2, 4],
    evaluated_gpus: [1, 2],
    max_candidates: 3,
    configured_max_gpus: 16,
    hardware_max_gpus: 8,
    effective_max_gpus: 8,
    time_budget_seconds: 60,
    budget_exhausted: false,
  },
  configs: [{
    ...EXTERNAL_RESPONSE.configs[0],
    simulator: 'blis',
    provenance: {
      simulator: 'blis',
      requested_model: 'meta-llama/Llama-3.1-70B-Instruct',
      resolved_model: 'llama-3.1-70b-instruct',
      model_source: 'upstream',
      system: 'h200_sxm',
      hardware: 'h200',
      model_config_relation: 'different_quantization',
      engine_version: '0.31.0',
    },
    warnings: ['The selected simulator uses a model configuration marked different_quantization.'],
    memory: null,
    memory_breakdown: null,
  }],
}

const BLIS_PD_EXTERNAL_RESPONSE = {
  ...BLIS_EXTERNAL_RESPONSE,
  chosen_mode: 'disagg',
  search_summary: {
    ...BLIS_EXTERNAL_RESPONSE.search_summary,
    strategy: 'aggregate_tp_and_pd_grid',
    modes_searched: ['agg', 'disagg'],
    candidate_configurations: 32,
    evaluated_configurations: 10,
  },
  sweep: {
    algorithm: 'enumerate',
    evaluated: 10,
    feasible: 2,
    budget_exhausted: false,
    window_min_gpus: 1,
    window_max_gpus: 8,
    evaluated_gpus: [4, 6],
    modes_searched: ['agg', 'disagg'],
  },
  configs: [{
    ...BLIS_EXTERNAL_RESPONSE.configs[0],
    total_gpus_needed: 6,
    num_total_gpus: 6,
    mode: 'disagg',
    fabric: 'ib-400g',
    tp: null,
    pp: null,
    dp: null,
    prefill_config: { tp: 4, pp: 1, dp: 1, num_workers: 1, batch_size: 32 },
    decode_config: { tp: 2, pp: 1, dp: 1, num_workers: 1, batch_size: 32 },
    memory: null,
    memory_breakdown: null,
  }],
}

function mockFetchOk(data: unknown) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  })
}

// ─── Schema Tests ────────────────────────────────────────────────────────────

describe('RecommendRequestSchema', () => {
  it('accepts a valid request', () => {
    const result = RecommendRequestSchema.safeParse(VALID_REQUEST)
    expect(result.success).toBe(true)
  })

  it('rejects when both target_request_rate and target_concurrency are set', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      target_request_rate: 10,
      target_concurrency: 32,
    })
    expect(result.success).toBe(false)
  })

  it('rejects when neither target_request_rate nor target_concurrency is set', () => {
    const { target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('accepts a throughput-demand request without latency bounds', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
    })
    expect(result.success).toBe(true)
  })

  it('rejects a demand request that enforces a latency SLA', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'enforce',
      target_request_rate: 10,
      ttft: 1000,
      tpot: 30,
    })
    expect(result.success).toBe(false)
  })

  it('rejects a demand request that carries a latency bound', () => {
    const { target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
      ttft: 1000,
    })
    expect(result.success).toBe(false)
  })

  it('accepts a concurrency-capacity request without latency bounds', () => {
    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
    })
    expect(result.success).toBe(true)
  })

  it('rejects a capacity request that enforces a latency SLA', () => {
    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'enforce',
      ttft: 1000,
      tpot: 30,
      target_concurrency: 64,
    })
    expect(result.success).toBe(false)
  })

  it('rejects a capacity request that carries an arrival rate', () => {
    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
      target_request_rate: 10,
    })
    expect(result.success).toBe(false)
  })

  it('rejects a capacity request with a fractional sequence target', () => {
    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64.5,
    })
    expect(result.success).toBe(false)
  })

  it('rejects a capacity request that carries a latency bound', () => {
    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
      ttft: 1000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects a pareto sweep that asks for a load target', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      objective: 'pareto',
    })
    expect(result.success).toBe(false)
  })

  it('accepts a demand-mode pareto sweep without latency bounds', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'pareto',
      sla_mode: 'none',
    })
    expect(result.success).toBe(true)
  })

  it('rejects an enforced pareto sweep with no latency bound', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'pareto',
      sla_mode: 'enforce',
    })
    expect(result.success).toBe(false)
  })

  it('rejects an aggregated mode that carries per-pool context limits', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      mode: 'agg',
      prefill_max_seq_len: 8192,
    })
    expect(result.success).toBe(false)
  })

  it('accepts an explicit null serving mode, the shape the contract documents', () => {
    // The OpenAPI field is `nullable` as well as optional, so a caller copying
    // the contract must not be rejected for "not chosen".
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, mode: null })
    expect(result.success).toBe(true)
  })

  it('rejects a serving mode on a pareto sweep', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'pareto',
      sla_mode: 'none',
      mode: 'agg',
    })
    expect(result.success).toBe(false)
  })

  it('rejects disaggregated serving for a capacity run', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    // A valid capacity request, so the mode guard — not a missing field — is
    // what decides this: the aggregated form must pass and the P/D form fail.
    const capacity = {
      ...rest,
      objective: 'concurrency_capacity' as const,
      sla_mode: 'none' as const,
      target_concurrency: 64,
    }

    expect(RecommendRequestSchema.safeParse({ ...capacity, mode: 'agg' }).success).toBe(true)
    expect(RecommendRequestSchema.safeParse({ ...capacity, mode: 'disagg' }).success).toBe(false)
  })

  it('rejects P/D transfer bandwidth outside a pareto sweep', () => {
    const minGpus = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      kv_transfer_bandwidth_gb_per_second: 50,
    })
    expect(minGpus.success).toBe(false)

    const demand = RecommendRequestSchema.safeParse({
      model_path: 'meta-llama/Llama-3.1-70B-Instruct',
      system: 'h200_sxm',
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
      kv_transfer_bandwidth_gb_per_second: 50,
    })
    expect(demand.success).toBe(false)
  })

  it('accepts P/D transfer bandwidth for a pareto sweep', () => {
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({
      ...rest,
      objective: 'pareto',
      sla_mode: 'none',
      kv_transfer_bandwidth_gb_per_second: 50,
    })
    expect(result.success).toBe(true)
  })

  it('accepts a model_config object', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      model_config: { hidden_size: 8192, architectures: ['LlamaForCausalLM'] },
    })
    expect(result.success).toBe(true)
  })

  it('accepts context window limits', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      max_seq_len: 64000,
      prefill_max_seq_len: 128000,
      decode_max_seq_len: 64000,
    })
    expect(result.success).toBe(true)
  })

  it('accepts simulator', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      simulator: 'blis',
      fabric: 'ib-400g',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toMatchObject({ simulator: 'blis', fabric: 'ib-400g' })
  })

  it('accepts a fabric for any simulator; the simulator API decides support', () => {
    const result = RecommendRequestSchema.safeParse({
      ...VALID_REQUEST,
      fabric: 'ib-400g',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.fabric).toBe('ib-400g')
  })

  it('defaults simulator to aisim', () => {
    const { simulator: _omit, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse(rest)
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.simulator).toBe('aisim')
  })

  it('accepts target_request_rate instead of target_concurrency', () => {
    const { target_concurrency, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse({ ...rest, target_request_rate: 10 })
    expect(result.success).toBe(true)
  })

  it('rejects missing model_path', () => {
    const { model_path, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects empty model_path', () => {
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, model_path: '' })
    expect(result.success).toBe(false)
  })

  it('rejects missing system', () => {
    const { system, ...rest } = VALID_REQUEST
    const result = RecommendRequestSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects zero isl', () => {
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, isl: 0 })
    expect(result.success).toBe(false)
  })

  it('rejects negative osl', () => {
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, osl: -1 })
    expect(result.success).toBe(false)
  })

  it('rejects zero ttft', () => {
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, ttft: 0 })
    expect(result.success).toBe(false)
  })

  it('rejects unknown fields (strict mode)', () => {
    const result = RecommendRequestSchema.safeParse({ ...VALID_REQUEST, extra: 'nope' })
    expect(result.success).toBe(false)
  })
})

// ─── Service Tests ───────────────────────────────────────────────────────────

describe('callRecommend', () => {
  beforeEach(() => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('does not forward a null serving mode upstream', async () => {
    // `null` and "omitted" both mean the user chose no mode; only an explicit
    // mode may narrow the service's own search.
    vi.stubGlobal('fetch', mockFetchOk(EXTERNAL_RESPONSE))

    await callRecommend({ ...VALID_REQUEST, mode: null })

    const [, init] = vi.mocked(fetch).mock.calls[0]
    const body = JSON.parse(String(init?.body))
    expect(body.mode).toBeUndefined()
  })

  it('returns a normalized response on success', async () => {
    vi.stubGlobal('fetch', mockFetchOk(EXTERNAL_RESPONSE))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    const r = result as RecommendResult
    expect(r.requestId).toMatch(/^size_/)
    expect(r.recommendation.gpusNeeded).toBe(4)
    expect(r.recommendation.totalGpus).toBe(4)
    expect(r.recommendation.replicasNeeded).toBe(1)
    expect(r.recommendation.tensorParallelSize).toBe(4)
    expect(r.recommendation.pipelineParallelSize).toBe(1)
    expect(r.recommendation.dataParallelSize).toBe(1)
    expect(r.performance.ttftLatencyMs).toBe(599.81)
    expect(r.performance.tpotMs).toBe(25.95)
    expect(r.performance.concurrency).toBe(128)
    expect(r.throughput.tokensPerSecond).toBe(846.93)
    expect(r.throughput.tokensPerSecondPerGpu).toBe(211.73)
    expect(r.throughput.tokensPerSecondPerUser).toBe(6.67)
    expect(r.memory).toEqual({ value: 58.61, unit: 'GB', breakdown: null })
    expect(r.metadata.modelPath).toBe('meta-llama/Llama-3.1-70B-Instruct')
    expect(r.metadata.system).toBe('h200_sxm')
    expect(r.metadata.durationMs).toBeGreaterThanOrEqual(0)
    expect(r.warnings).toEqual([])
  })

  it('normalizes cluster-wide GPU and throughput metrics to one scalable replica', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        total_gpus_needed: 8,
        // Legacy gateways exposed the cluster total in this field too.
        num_total_gpus: 8,
        replicas_needed: 4,
        tp: 2,
        concurrency: 128,
        tokens_per_second: 4_000,
        tokens_per_second_per_gpu: 500,
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    const recommendation = result as RecommendResult
    expect(recommendation.recommendation.gpusNeeded).toBe(8)
    expect(recommendation.recommendation.gpusPerReplica).toBe(2)
    expect(recommendation.recommendation.replicasNeeded).toBe(4)
    expect(recommendation.throughput.tokensPerSecond).toBe(4_000)
    expect(recommendation.performance.concurrency).toBe(128)
    expect(recommendation.warnings).toEqual([])
  })

  it('normalizes a disaggregated prefill/decode topology without multiplying it twice', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        total_gpus_needed: 6,
        replicas_needed: 1,
        tp: null,
        pp: null,
        dp: null,
        prefill_config: {
          tp: 2,
          pp: 1,
          dp: 1,
          cp: 1,
          num_workers: 1,
          batch_size: 32,
        },
        decode_config: {
          tp: 1,
          pp: 1,
          dp: 1,
          cp: 1,
          num_workers: 4,
          batch_size: 32,
        },
      }],
      chosen_mode: 'disagg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    const recommendation = result as RecommendResult
    expect(recommendation.mode).toBe('disagg')
    expect(recommendation.recommendation.gpusNeeded).toBe(6)
    expect(recommendation.recommendation.gpusPerReplica).toBe(6)
    expect(recommendation.recommendation.replicasNeeded).toBe(1)
    expect(recommendation.phases.prefill?.gpusPerWorker).toBe(2)
    expect(recommendation.phases.decode?.workers).toBe(4)
  })

  it('derives a missing replica count from the cluster GPU total and topology', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        total_gpus_needed: 8,
        replicas_needed: null,
        tp: 2,
        tokens_per_second: 4_000,
        tokens_per_second_per_gpu: 500,
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    const recommendation = result as RecommendResult
    expect(recommendation.recommendation.gpusPerReplica).toBe(2)
    expect(recommendation.recommendation.replicasNeeded).toBe(4)
  })

  it('rejects an incomplete recommendation instead of inventing one-token capacity', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        tokens_per_second: null,
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_INVALID_RESPONSE' },
    })
  })

  it('rejects a recommendation that misses the requested latency target', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        tpot: 31,
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_NO_CONFIGURATION' },
    })
  })

  it('reads the concurrency the service measured against the target', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      concurrency_target: { requested: 128, achieved: 126, met: true },
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    expect((result as RecommendResult).concurrencyTarget).toEqual({
      requested: 128,
      achieved: 126,
      met: true,
    })
  })

  it('rejects a response whose replay did not fill the requested concurrency', async () => {
    // The service rejects this shape itself; a response that still carries it
    // must not be rendered as a sizing answer for the stated target.
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      concurrency_target: { requested: 128, achieved: 64, met: false },
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_NO_CONFIGURATION' },
    })
  })

  it('calls /recommend at the configured API URL', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend(VALID_REQUEST)

    expect(mockFetch.mock.calls[0][0]).toBe('https://aisimulators.dev/recommend?include=memory,engine,debug')
  })

  it('asks for model facts only when the integration requests them', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend(VALID_REQUEST, { includeModelInfo: true })

    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://aisimulators.dev/recommend?include=memory,engine,debug,model_info',
    )
  })

  it('carries the model facts beside the evaluated result', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      model_info: {
        model: 'Qwen/Qwen3-32B',
        available: true,
        is_moe: false,
        architecture: 'Qwen3ForCausalLM',
        source: 'resolved',
        reason: null,
      },
    }))

    const result = await callRecommend(VALID_REQUEST, { includeModelInfo: true })

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') return
    expect(result.modelInfo).toEqual({
      model: 'Qwen/Qwen3-32B',
      available: true,
      isMoe: false,
      architecture: 'Qwen3ForCausalLM',
      source: 'resolved',
      reason: null,
    })
  })

  it('leaves an unavailable answer explicit instead of treating it as dense', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      model_info: {
        model: 'Unknown/Model',
        available: false,
        is_moe: null,
        architecture: null,
        source: null,
        reason: 'config.json could not be downloaded',
      },
    }))

    const result = await callRecommend(VALID_REQUEST, { includeModelInfo: true })

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') return
    expect(result.modelInfo?.available).toBe(false)
    expect(result.modelInfo?.isMoe).toBeNull()
    expect(result.modelInfo?.reason).toContain('could not be downloaded')
  })

  it('keeps the replay record the API returned beside the result', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      simulator: 'aisim',
      debug: {
        endpoint: '/recommend',
        simulator: 'aisim',
        execution: 'in_process',
        created_at: 1730000000,
        versions: { aisim: '0.14.0' },
        selection: '4 GPUs, agg',
        notes: [],
        invocations: [{
          id: 'recommend',
          label: 'Recommendation',
          command: 'aisimulate recommend -c recommend.yaml',
          execution: 'in_process',
          group: null,
          candidate_id: null,
          notes: [],
          files: [{ path: 'recommend.yaml', contents: 'engine: {}\n' }],
        }],
        script: '#!/usr/bin/env bash\naisimulate recommend -c recommend.yaml\n',
      },
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('expected a result')
    expect(result.debug?.invocations[0].command).toBe('aisimulate recommend -c recommend.yaml')
    expect(result.debug?.script).toContain('aisimulate recommend')
  })

  it('normalizes native memory breakdown bytes when the candidate has no memory metric', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        memory: null,
        memory_breakdown: {
          weights_bytes: 4 * 1024 ** 3,
          activations_bytes: 1 * 1024 ** 3,
          runtime_overhead_bytes: 0.5 * 1024 ** 3,
          comm_overhead_bytes: 0,
          kv_cache_bytes: 2 * 1024 ** 3,
        },
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    expect((result as RecommendResult).memory).toEqual({
      value: 7.5,
      unit: 'GB',
      breakdown: { weightsGb: 4, kvCacheGb: 2, overheadGb: 1.5 },
    })
  })

  it('reports the engine release and resolved quantization of the chosen configuration', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        backend_version: '0.9.2',
        gemm: 'fp8',
        kvcache: 'fp8_e5m2',
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('expected a result')
    expect(result.engineVersion).toBe('0.9.2')
    expect(result.precision).toEqual({ weights: 'fp8', kvCache: 'fp8_e5m2' })
  })

  it('falls back to the reported provenance engine release', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        backend_version: null,
        provenance: { simulator: 'aisimulate', engine_version: '0.10.1' },
      }],
      chosen_mode: 'agg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('expected a result')
    expect(result.engineVersion).toBe('0.10.1')
  })

  it('leaves an unreported engine release and quantization null', async () => {
    vi.stubGlobal('fetch', mockFetchOk(EXTERNAL_RESPONSE))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('expected a result')
    expect(result.engineVersion).toBeNull()
    expect(result.precision).toEqual({ weights: null, kvCache: null })
  })

  it('sends correct fields in the upstream request', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend(VALID_REQUEST)

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody.model_path).toBe('meta-llama/Llama-3.1-70B-Instruct')
    expect(sentBody.system).toBe('h200_sxm')
    expect(sentBody.backend).toBe('vllm')
    expect(sentBody.target_concurrency).toBe(32)
    expect(sentBody.tpot).toBe(30)
    expect(sentBody.database_mode).toBe('HYBRID')
    expect(sentBody.top_n).toBe(5)
    expect(sentBody).not.toHaveProperty('username')
    expect(sentBody).not.toHaveProperty('password')
  })

  it('omits top_n when the caller did not choose one', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)
    const { top_n, ...request } = VALID_REQUEST

    await callRecommend(request)

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody).not.toHaveProperty('top_n')
  })

  it('forwards model_config to the upstream request when present', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    const model_config = { hidden_size: 8192, architectures: ['LlamaForCausalLM'] }
    await callRecommend({ ...VALID_REQUEST, model_config })

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody.model_config).toEqual(model_config)
  })

  it('forwards simulator to the upstream request', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend({ ...VALID_REQUEST, simulator: 'blis', search_strategy: 'single', fabric: 'ib-400g' }, { timeoutSeconds: 45 })

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody.simulator).toBe('blis')
    expect(sentBody.fabric).toBe('ib-400g')
    expect(sentBody.search_budget_seconds).toBe(40)
  })

  it('forwards an aggregated serving mode', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend({ ...VALID_REQUEST, mode: 'agg' })

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody.mode).toBe('agg')
  })

  it('preserves an explicit aggregate-only fabric opt-out', async () => {
    const mockFetch = mockFetchOk(BLIS_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend({ ...VALID_REQUEST, simulator: 'blis', fabric: null })

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody).toHaveProperty('fabric', null)
  })

  it('rejects a request when the API confirms a different simulator', async () => {
    vi.stubGlobal('fetch', mockFetchOk({ ...EXTERNAL_RESPONSE, simulator: 'aisim' }))

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis' })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') expect(result.error.code).toBe('SIMULATOR_MISMATCH')
  })

  it('returns BLIS provenance, memory availability, and actual search summary', async () => {
    vi.stubGlobal('fetch', mockFetchOk(BLIS_EXTERNAL_RESPONSE))

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis' })

    expect(result.status).toBe('completed')
    if (result.status === 'completed') {
      expect(result.simulator).toBe('blis')
      expect(result.memoryAvailable).toBe(false)
      expect(result.warnings[0]?.message).toContain('different_quantization')
      expect(result.searchSummary?.evaluated_gpus).toEqual([1, 2])
    }
  })

  it('normalizes a BLIS P/D recommendation and its searched modes', async () => {
    vi.stubGlobal('fetch', mockFetchOk(BLIS_PD_EXTERNAL_RESPONSE))

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis', fabric: 'ib-400g' })

    expect(result.status).toBe('completed')
    if (result.status === 'completed') {
      expect(result.mode).toBe('disagg')
      expect(result.recommendation.gpusNeeded).toBe(6)
      expect(result.phases.prefill?.tensorParallelSize).toBe(4)
      expect(result.phases.decode?.tensorParallelSize).toBe(2)
      expect(result.searchSummary?.modes_searched).toEqual(['agg', 'disagg'])
      expect(result.searchSummary?.evaluated_configurations).toBe(10)
      // The resolved fabric and the sizes the grid reached are reported facts,
      // not values the client infers from the request.
      expect(result.fabric).toBe('ib-400g')
      expect(result.sweep?.evaluatedGpus).toEqual([4, 6])
    }
  })

  it('reports no fabric and no evaluated sizes when the API omits them', async () => {
    vi.stubGlobal('fetch', mockFetchOk(BLIS_EXTERNAL_RESPONSE))

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis' })

    expect(result.status).toBe('completed')
    if (result.status === 'completed') {
      expect(result.fabric).toBeNull()
      expect(result.sweep).toBeUndefined()
    }
  })

  it('parses an empty evaluated-GPU report as no coverage rather than an empty claim', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...BLIS_PD_EXTERNAL_RESPONSE,
      sweep: { ...BLIS_PD_EXTERNAL_RESPONSE.sweep, evaluated_gpus: null },
    }))

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis', fabric: 'ib-400g' })

    expect(result.status).toBe('completed')
    if (result.status === 'completed') expect(result.sweep?.evaluatedGpus).toBeNull()
  })

  it('sends one request without GPU bounds for a single-search simulator', async () => {
    const fetchMock = mockFetchOk(BLIS_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    const result = await callRecommend({ ...VALID_REQUEST, simulator: 'blis', search_strategy: 'single' })

    expect(result.status).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(body).not.toHaveProperty('min_candidate_gpus')
    expect(body).not.toHaveProperty('max_candidate_gpus')
  })

  it.each([9.8, null])('runs a demand request without forwarding GPU bounds and preserves decode speed %s', async (decodeSpeed) => {
    const fetchMock = mockFetchOk({
      ...EXTERNAL_RESPONSE,
      demand: {
        target_rps: 10,
        achieved_rps: 12,
        met: true,
        decode_tokens_per_second_per_request: decodeSpeed ?? undefined,
        best_observed_rps: 12,
        evaluated_configurations: 3,
        simulator: 'aisim',
      },
      sweep: {
        algorithm: 'random',
        seed: 42,
        max_trials: 16,
        evaluated: 3,
        budget_exhausted: false,
        strict_sla: false,
      },
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST

    const result = await callRecommend({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
    })

    expect(result.status).toBe('completed')
    expect((result as RecommendResult).demand?.replayWindowSeconds).toBeNull()
    expect((result as RecommendResult).throughput.tokensPerSecondPerUser).toBe(decodeSpeed)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(body.objective).toBe('throughput_demand')
    expect(body.target_request_rate).toBe(10)
    expect(body).not.toHaveProperty('min_candidate_gpus')
    expect(body).not.toHaveProperty('max_candidate_gpus')
  })

  it('runs a capacity request once without forwarding GPU bounds', async () => {
    const fetchMock = mockFetchOk({
      ...EXTERNAL_RESPONSE,
      capacity: CAPACITY_OUTCOME,
      sweep: {
        algorithm: 'enumerate',
        max_trials: 5,
        evaluated: 5,
        feasible: 5,
        budget_exhausted: false,
        strict_sla: false,
      },
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST

    const result = await callRecommend({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
    })

    expect(result.status).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(body.objective).toBe('concurrency_capacity')
    expect(body.sla_mode).toBe('none')
    expect(body.target_concurrency).toBe(64)
    expect(body).not.toHaveProperty('target_request_rate')
    expect(body).not.toHaveProperty('ttft')
    expect(body).not.toHaveProperty('tpot')
    expect(body).not.toHaveProperty('min_candidate_gpus')
    expect(body).not.toHaveProperty('max_candidate_gpus')
  })

  it('parses ranked capacity options and their promotable configs', async () => {
    vi.stubGlobal('fetch', mockFetchOk(CAPACITY_OPTIONS_RESPONSE))
    const { ttft, tpot, ...rest } = VALID_REQUEST

    const result = await callRecommend({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
    })

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') return
    expect(result.capacity?.sharedPrefixTokens).toBe(2048)
    expect(result.capacityOptions?.every(option => option.capacity.sharedPrefixTokens === 2048)).toBe(true)
    expect(result.capacityOptions?.map(option => [
      option.optionId,
      option.rank,
      option.role,
      option.gpusOverMinimum,
    ])).toEqual([
      ['agg-t2-d1-mt2-me1-r2', 1, 'minimum', 0],
      ['disagg-pt2-pd1-pr1-dt2-dd1-dr2-me1', 2, 'disaggregated', 2],
    ])

    const disagg = result.capacityOptions?.[1]
    expect(disagg?.capacity.mode).toBe('disagg')
    expect(disagg?.capacity.prefillGpus).toBe(2)
    expect(disagg?.capacity.decodeGpus).toBe(4)
    expect(disagg?.result.mode).toBe('disagg')
    expect(disagg?.result.recommendation.gpusNeeded).toBe(6)
    expect(disagg?.result.capacityOptions).toBeUndefined()
  })

  it('does not parse capacity options for a non-capacity request', async () => {
    vi.stubGlobal('fetch', mockFetchOk(CAPACITY_OPTIONS_RESPONSE))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') return
    expect(result.capacityOptions).toBeUndefined()
  })

  it('forwards context window limits to the upstream request', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend({
      ...VALID_REQUEST,
      max_seq_len: 64000,
      prefill_max_seq_len: 128000,
      decode_max_seq_len: 64000,
    })

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody.max_seq_len).toBe(64000)
    expect(sentBody.prefill_max_seq_len).toBe(128000)
    expect(sentBody.decode_max_seq_len).toBe(64000)
  })

  it('omits model_config from the upstream request when absent', async () => {
    const mockFetch = mockFetchOk(EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', mockFetch)

    await callRecommend(VALID_REQUEST)

    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
    expect(sentBody).not.toHaveProperty('model_config')
  })

  it('treats a legacy NoViableParallelConfig 500 as an empty search window', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({
        detail: "NoViableParallelConfig: no deployment_mode has a viable parallel config (skipped ['agg'])",
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_NO_CONFIGURATION' },
    })
  })

  it('returns AISIM_NOT_CONFIGURED when API URL is missing', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', '')

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_NOT_CONFIGURED')
  })

  it('returns AISIM_TIMEOUT on fetch timeout', async () => {
    const timeoutError = new Error('signal timed out')
    timeoutError.name = 'TimeoutError'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeoutError))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_TIMEOUT')
  })

  it('returns AISIM_UNAVAILABLE on network error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_UNAVAILABLE')
  })

  it('returns AISIM_UNAVAILABLE on 500', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ detail: 'internal error' }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_UNAVAILABLE')
  })

  it('returns AISIM_NO_CONFIGURATION on 422', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ detail: 'No configuration meets the specified requirements.' }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_NO_CONFIGURATION')
  })

  it('treats a model-memory refusal as an actionable memory limit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({
        detail: 'sweep_agg: no results — model does not fit in GPU memory for any parallel config.',
        code: 'INSUFFICIENT_MEMORY',
        gpu_retriable: true,
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('OOM_MODEL')
  })

  it('reads a KV-cache refusal code without matching its wording', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({
        detail: 'sweep_agg: no results — requested batch_size exceeds KV cache capacity for all configs.',
        code: 'KV_CACHE_CAPACITY',
        gpu_retriable: true,
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('OOM_KV_CACHE')
  })

  it('reads the code from a normalized gateway error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({
        status: 'failed',
        error: {
          code: 'INSUFFICIENT_MEMORY',
          message: 'The model does not fit in GPU memory for any parallel config.',
        },
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('OOM_MODEL')
    expect((result as RecommendErrorResponse).error.message).toBe(
      'The model does not fit in GPU memory for any parallel config.',
    )
  })

  it('keeps a capability 422 distinct from a no-fit answer', async () => {
    const detail = 'BLIS cannot represent a fully cached prompt: prefix must be shorter than isl'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ detail }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    // The service explained a constraint; it did not report an empty search.
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_UNSUPPORTED')
    expect((result as RecommendErrorResponse).error.message).toBe(detail)
  })

  it('reads a normalized error.message body', async () => {
    const message = 'ValueError: unsupported model/backend/GPU for KV-cache estimation: gpu_sku=h200_sxm'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({
        status: 'failed',
        error: { code: 'AISIM_UNSUPPORTED', message },
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.message).toBe(message)
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_UNSUPPORTED')
  })

  it('maps a Pydantic validation detail on 422 to INVALID_REQUEST', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({
        detail: [{
          loc: ['body', 'model_path'],
          msg: 'Field required',
          type: 'missing',
        }],
      }),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('INVALID_REQUEST')
    expect((result as RecommendErrorResponse).error.message).toContain('body.model_path')
  })

  it('returns AISIM_INVALID_RESPONSE on non-JSON response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error('invalid json')),
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_INVALID_RESPONSE')
  })

  it('returns AISIM_NO_CONFIGURATION when configs array is empty', async () => {
    vi.stubGlobal('fetch', mockFetchOk({ configs: [], chosen_mode: 'agg' }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result.status).toBe('failed')
    expect((result as RecommendErrorResponse).error.code).toBe('AISIM_NO_CONFIGURATION')
  })

  it('rejects an aggregate topology that does not match the cluster GPU total', async () => {
    const mismatchResponse = {
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        tp: 2,
        pp: 1,
        dp: 1,
        num_total_gpus: 4,
      }],
      chosen_mode: 'agg',
    }
    vi.stubGlobal('fetch', mockFetchOk(mismatchResponse))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_INVALID_RESPONSE' },
    })
  })

  it('rejects a disaggregated topology that does not match the cluster GPU total', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        total_gpus_needed: 7,
        replicas_needed: 1,
        prefill_config: { tp: 2, pp: 1, dp: 1, cp: 1, num_workers: 1 },
        decode_config: { tp: 1, pp: 1, dp: 1, cp: 1, num_workers: 4 },
      }],
      chosen_mode: 'disagg',
    }))

    const result = await callRecommend(VALID_REQUEST)

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_INVALID_RESPONSE' },
    })
  })

  it('includes durationMs in metadata', async () => {
    vi.stubGlobal('fetch', mockFetchOk(EXTERNAL_RESPONSE))

    const result = await callRecommend(VALID_REQUEST) as RecommendResult

    expect(result.metadata.durationMs).toBeTypeOf('number')
    expect(result.metadata.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('parses a throughput-demand outcome and does not require a latency bound', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      demand: {
        target_rps: 10,
        achieved_rps: 12.5,
        met: true,
        observed_concurrency: 20.8,
        concurrency_basis: 'estimated_in_flight',
        window_seconds: 10,
        replay_window_seconds: 12,
        replay_completion_rps: 125 / 12,
        completed_requests: 125,
        evaluated_configurations: 4,
        best_observed_rps: 12.5,
        simulator: 'aisim',
      },
      sweep: {
        algorithm: 'random',
        seed: 42,
        max_trials: 16,
        evaluated: 4,
        budget_exhausted: false,
        strict_sla: false,
        modes_searched: ['agg', 'disagg'],
      },
    }))

    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = await callRecommend({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
    }) as RecommendResult

    expect(result.demand).toMatchObject({
      targetRps: 10,
      achievedRps: 12.5,
      met: true,
      observedConcurrency: 20.8,
      concurrencyBasis: 'estimated_in_flight',
      windowSeconds: 10,
      replayWindowSeconds: 12,
      replayCompletionRps: 125 / 12,
      evaluatedConfigurations: 4,
      simulator: 'aisim',
    })
    expect(result.sweep).toMatchObject({
      evaluated: 4,
      strictSla: false,
      budgetExhausted: false,
      // The recommendation is one mode, but the search covered both.
      modesSearched: ['agg', 'disagg'],
    })
  })

  it('reports an unmet demand target as a completed 200 result', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      demand: {
        target_rps: 10,
        achieved_rps: 4,
        met: false,
        best_observed_rps: 4,
        evaluated_configurations: 2,
        simulator: 'aisim',
      },
    }))

    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = await callRecommend({
      ...rest,
      objective: 'throughput_demand',
      sla_mode: 'none',
      target_request_rate: 10,
    }) as RecommendResult

    expect(result.status).toBe('completed')
    expect(result.demand).toMatchObject({ met: false, achievedRps: 4, bestObservedRps: 4 })
  })

  it('parses a concurrency-capacity outcome without requiring timing values', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      configs: [{
        ...EXTERNAL_RESPONSE.configs[0],
        tokens_per_second: null,
        tokens_per_second_per_gpu: null,
        tokens_per_second_per_user: null,
        ttft: null,
        tpot: null,
        request_latency: null,
      }],
      capacity: CAPACITY_OUTCOME,
      sweep: {
        algorithm: 'enumerate',
        max_trials: 5,
        evaluated: 5,
        feasible: 5,
        budget_exhausted: false,
        strict_sla: false,
      },
    }))

    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    const result = await callRecommend({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
    }) as RecommendResult

    expect(result.status).toBe('completed')
    expect(result.capacity).toMatchObject({
      targetConcurrency: 64,
      contextPerSequenceTokens: 2176,
      capacitySequences: 68,
      fits: true,
      shortfallSequences: null,
      minimumGpus: 2,
      replicas: 2,
      attentionDp: 1,
      exhaustive: true,
      performanceAvailable: true,
      simulator: 'aisim',
    })
    expect(result.sweep).toMatchObject({ algorithm: 'enumerate', evaluated: 5 })
  })

  it('reports an unmet capacity target as a completed 200 result', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...EXTERNAL_RESPONSE,
      capacity: {
        ...CAPACITY_OUTCOME,
        capacity_tokens: 87040,
        capacity_sequences: 40,
        fits: false,
        shortfall_sequences: 24,
        shortfall_tokens: 52224,
        performance_available: false,
        performance_unavailable_reason: 'no timing coverage',
      },
    }))

    const { ttft, tpot, ...rest } = VALID_REQUEST
    const result = await callRecommend({
      ...rest,
      objective: 'concurrency_capacity',
      sla_mode: 'none',
      target_concurrency: 64,
    }) as RecommendResult

    expect(result.status).toBe('completed')
    expect(result.capacity).toMatchObject({
      fits: false,
      capacitySequences: 40,
      shortfallSequences: 24,
      shortfallTokens: 52224,
      performanceAvailable: false,
      performanceUnavailableReason: 'no timing coverage',
    })
  })
})

// ─── callPareto Tests ────────────────────────────────────────────────────────

const PARETO_EXTERNAL_RESPONSE = {
  simulator: 'aisim',
  chosen_mode: 'agg',
  configs: EXTERNAL_RESPONSE.configs,
  candidates: [{
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 2 },
    used_gpus: 2,
    metrics: { mean_ttft_ms: 400, mean_tpot_ms: 20 },
    objectives: { throughput_per_user: 30, throughput_per_gpu: 50 },
    transfer_delay_modeled: false,
    provenance_sources: ['perf_db'],
  }],
  views: { pareto_front: ['candidate-000001'], top_n: ['candidate-000001'] },
  sweep: {
    max_trials: 20,
    evaluated: 1,
    budget_exhausted: false,
    strict_sla: true,
    algorithm: 'random',
    seed: 42,
    window_min_gpus: 1,
    window_max_gpus: 32,
  },
}

describe('callPareto', () => {
  beforeEach(() => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('strips the sizing load target and asks for the pareto objective', async () => {
    const fetchMock = mockFetchOk(PARETO_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    const result = await callPareto({
      ...VALID_REQUEST,
      objective: 'pareto',
      simulator: 'aisim',
    })

    expect(result.status).toBe('completed')
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://aisimulators.dev/recommend?include=engine,debug',
    )
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(body.objective).toBe('pareto')
    expect(body.simulator).toBe('aisim')
    expect(body).not.toHaveProperty('target_concurrency')
    expect(body).not.toHaveProperty('target_request_rate')
    expect(body.ttft).toBe(1000)
    expect(body.tpot).toBe(30)
  })

  it('asks for model facts only when the integration requests them', async () => {
    const fetchMock = mockFetchOk(PARETO_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    await callPareto(
      { ...VALID_REQUEST, objective: 'pareto', simulator: 'aisim' },
      { includeModelInfo: true },
    )

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://aisimulators.dev/recommend?include=engine,debug,model_info',
    )
  })

  it('carries the sweep model facts the service returned', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...PARETO_EXTERNAL_RESPONSE,
      model_info: {
        model: 'Qwen/Qwen3-32B',
        available: true,
        is_moe: true,
        architecture: 'Qwen3MoeForCausalLM',
        source: 'resolved',
        reason: null,
      },
    }))

    const result = await callPareto({ ...VALID_REQUEST, objective: 'pareto' })

    if (result.status !== 'completed') throw new Error('expected a Pareto result')
    expect(result.modelInfo).toEqual({
      model: 'Qwen/Qwen3-32B',
      available: true,
      isMoe: true,
      architecture: 'Qwen3MoeForCausalLM',
      source: 'resolved',
      reason: null,
    })
  })

  it('drops every latency bound for a demand-mode sweep', async () => {
    const fetchMock = mockFetchOk(PARETO_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    const { ttft, tpot, target_concurrency, ...rest } = VALID_REQUEST
    await callPareto({
      ...rest,
      objective: 'pareto',
      sla_mode: 'none',
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(body.sla_mode).toBe('none')
    expect(body).not.toHaveProperty('ttft')
    expect(body).not.toHaveProperty('tpot')
    expect(body).not.toHaveProperty('request_latency')
  })

  it('returns the ledger, simulator views, and sweep facts', async () => {
    vi.stubGlobal('fetch', mockFetchOk(PARETO_EXTERNAL_RESPONSE))

    const result = await callPareto({ ...VALID_REQUEST, objective: 'pareto' })

    if (result.status !== 'completed') throw new Error('expected a Pareto result')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]).toMatchObject({
      candidate_id: 'candidate-000001',
      status: 'feasible',
      used_gpus: 2,
      simulator: 'aisim',
    })
    expect(result.views?.pareto_front).toEqual(['candidate-000001'])
    expect(result.sweep).toMatchObject({ evaluated: 1, windowMaxGpus: 32, strictSla: true })
  })

  it('keeps the replay record that reproduces the sweep', async () => {
    vi.stubGlobal('fetch', mockFetchOk({
      ...PARETO_EXTERNAL_RESPONSE,
      debug: {
        endpoint: '/recommend',
        simulator: 'aisim',
        execution: 'in_process',
        created_at: 1730000000,
        versions: { aisim: '0.14.0' },
        selection: '1 candidate on the frontier',
        notes: [],
        invocations: [{
          id: 'recommend',
          label: 'GPU window 1-32',
          command: 'aisimulate recommend -c window.yaml',
          execution: 'in_process',
          group: 'Search windows',
          candidate_id: null,
          notes: [],
          files: [{ path: 'window.yaml', contents: 'engine: {}\n' }],
        }],
        script: '#!/usr/bin/env bash\naisimulate recommend -c window.yaml\n',
      },
    }))

    const result = await callPareto({ ...VALID_REQUEST, objective: 'pareto' })

    if (result.status !== 'completed') throw new Error('expected a Pareto result')
    expect(result.debug?.invocations[0].group).toBe('Search windows')
    expect(result.debug?.script).toContain('aisimulate recommend')
  })

  it('keeps a single-search sweep inside the gateway timeout', async () => {
    const fetchMock = mockFetchOk(PARETO_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    await callPareto(
      { ...VALID_REQUEST, objective: 'pareto', simulator: 'blis', search_strategy: 'single' },
      { timeoutSeconds: 45 },
    )
    const single = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(single.search_budget_seconds).toBe(40)

    await callPareto(
      { ...VALID_REQUEST, objective: 'pareto', simulator: 'aisim', search_strategy: 'windowed' },
      { timeoutSeconds: 45 },
    )
    const windowed = JSON.parse(fetchMock.mock.calls[1][1]?.body as string)
    expect(windowed).not.toHaveProperty('search_budget_seconds')
  })

  it('floors a fractional gateway timeout to a whole-second search budget', async () => {
    const fetchMock = mockFetchOk(PARETO_EXTERNAL_RESPONSE)
    vi.stubGlobal('fetch', fetchMock)

    await callPareto(
      { ...VALID_REQUEST, objective: 'pareto', simulator: 'blis', search_strategy: 'single' },
      { timeoutSeconds: 45.5 },
    )
    const single = JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
    expect(single.search_budget_seconds).toBe(40)
  })

  it('surfaces the API rejection without substituting a simulator', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ detail: 'Pareto is not supported by this simulator.' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await callPareto({
      ...VALID_REQUEST,
      objective: 'pareto',
      simulator: 'blis',
      fabric: 'roce-200g',
    })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') expect(result.error.message).toContain('not supported')
    // The request is forwarded with the selected simulator; the service owns
    // the refusal, so the adapter never substitutes or invents one.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).simulator).toBe('blis')
  })
})

// ─── Request ID Tests ────────────────────────────────────────────────────────

describe('generateRequestId', () => {
  it('starts with size_ prefix', () => {
    expect(generateRequestId()).toMatch(/^size_/)
  })

  it('is 17 characters long', () => {
    expect(generateRequestId()).toHaveLength(17)
  })

  it('generates unique IDs', () => {
    const ids = new Set(Array.from({ length: 100 }, generateRequestId))
    expect(ids.size).toBe(100)
  })
})
