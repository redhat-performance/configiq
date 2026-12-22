import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { POST } from './route'

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))

const mockReadFile = vi.mocked(readFile)

const input = {
  effective: {
    model_id: 'org/model', system_id: 'h200_sxm', backend: 'vllm', backend_version: '0.24.0',
    isl: 2048, osl: 512, max_seq_len: null, prefill_max_seq_len: null, decode_max_seq_len: null,
    concurrency: 32, tp_size: 4, pp_size: 1, dp_size: 1, cp_size: 1, moe_tp_size: null, moe_ep_size: null,
    shared_prefix_tokens: 0, prefix_caching_enabled: false, weight_precision: 'FP16', kv_cache_precision: 'FP16',
    moe_quant_mode: null, gpu_memory_utilization: null, max_num_seqs: null, chunked_prefill_enabled: null,
    serving_mode: 'agg', replicas: 1, prefill: null, decode: null, encode: null,
  },
  request: { request_kind: 'predict', target_request_rate: null, target_concurrency: null, target_latency_ms: null, target_ttft_ms: null, target_tpot_ms: null, database_mode: null, top_n: null },
  model_config: null,
}

const gate = { minRecords: 100, minTestAuc: 0.7, minTestF1: 0.3, minConcurrencyLevels: 5 }
const coverage = { records: 600, concurrencyLevels: [1, 2, 4, 8, 16], concurrencyLevelCount: 5, backendVersions: ['vLLM-0.10.2'], backends: ['vllm'] }

/** Coverage that records every support dimension the current schema allows. */
const richCoverage = {
  ...coverage,
  backendVersions: ['vLLM-0.24.0'],
  workloads: [
    { isl: 1000, osl: 1000, turns: 1 },
    { isl: 8000, osl: 1000, turns: 1 },
  ],
  tensorParallelSizes: [1, 2, 4],
}

function registryWith(pairs: unknown[], approvedModels: string[] = ['org/model']) {
  return JSON.stringify({ schemaVersion: 2, gate, approvedModels, pairs })
}

const drawableDashboard = {
  schemaVersion: 2,
  id: 'model__h200',
  throughputCurves: [{
    isl: 1000, osl: 1000, turns: 1, tp: 1, sweepId: 's',
    points: [{ concurrency: 1, measuredConcurrency: 1, throughput: 100, throughputMin: 90, throughputMax: 110, latency: 10, observations: 1 }],
  }],
}

/** Serve the registry and the dashboard artifact from the same readFile mock. */
function mockBundle(registryJson: string, dashboardPayload: unknown | null = null) {
  mockReadFile.mockImplementation((async (path: Parameters<typeof readFile>[0]) => {
    if (String(path).includes('/dashboard/')) {
      if (dashboardPayload === null) throw new Error('missing dashboard')
      return JSON.stringify(dashboardPayload)
    }
    return registryJson
  }) as never)
}

const validatedPair = {
  id: 'model__h200', modelId: 'org/model', systemId: 'h200_sxm',
  status: 'validated', classifier: 'xgboost', tritonModel: 'model__h200',
  featureSchema: { feature_names: ['tp'], numeric_medians: {} },
  thresholds: { within_region_probability: 0.85, uncertain_probability: 0.5 },
  coverage, gate: { passed: true, reasons: [], thresholds: gate },
}

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('POST /api/tested-models/classify', () => {
  it('maps Triton class probabilities using the strict production threshold', async () => {
    mockBundle(registryWith([validatedPair]), drawableDashboard)
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ outputs: [{ data: [0.8] }] })))
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    expect(await response.json()).toMatchObject({
      status: 'near_validated_boundary',
      confidence: 0.8,
      pair_id: 'model__h200',
      dashboard_href: '/tested-models/model__h200',
      dashboard_available: true,
      boundary_href: '/tested-models/model__h200#boundary',
    })
    expect(fetchMock).toHaveBeenCalledWith('http://host.containers.internal:8000/v2/models/model__h200/infer', expect.objectContaining({ method: 'POST' }))
  })

  it('judges a result at the boundary the pair published', async () => {
    // A pair whose measurements supported a lower boundary must be read at that
    // boundary. Both scores below sit under the default 0.85 cut; only the
    // pair's own bands can tell "within" from "near".
    mockBundle(registryWith([{
      ...validatedPair,
      thresholds: { within_region_probability: 0.42, uncertain_probability: 0.34 },
    }]), drawableDashboard)

    for (const [probability, status] of [[0.6, 'within_validated_range'], [0.36, 'near_validated_boundary'], [0.2, 'outside_validated_range']] as const) {
      const fetchMock = vi.fn(() => Promise.resolve(Response.json({ outputs: [{ data: [probability] }] })))
      vi.stubGlobal('fetch', fetchMock)
      const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
      expect(await response.json()).toMatchObject({ status, confidence: probability, pair_id: 'model__h200' })
    }
  })

  it('reports measured support separately from the classifier probability', async () => {
    mockBundle(registryWith([{ ...validatedPair, coverage: richCoverage }]), drawableDashboard)
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ outputs: [{ data: [0.9] }] })))
    vi.stubGlobal('fetch', fetchMock)

    const insideInput = {
      ...input,
      effective: {
        ...input.effective,
        concurrency: 8,
        isl: 1000,
        osl: 1000,
        tp_size: 4,
      },
    }
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(insideInput) }))
    expect(await response.json()).toMatchObject({
      status: 'within_validated_range',
      confidence: 0.9,
      support: {
        level: 'measured',
        distance: 0,
        drivers: [],
        exact_workload_measured: true,
        ranges: {
          concurrency: { min: 1, max: 16 },
          sequence_length: { min: 2000, max: 9000 },
          tensor_parallel: { min: 1, max: 4 },
        },
      },
    })
  })

  it('returns a concurrency driver at twice the measured maximum', async () => {
    mockBundle(registryWith([{ ...validatedPair, coverage: richCoverage }]), drawableDashboard)
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ outputs: [{ data: [0.9] }] })))
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    const body = await response.json()
    // The classifier band still comes from Triton; support comes from coverage.
    expect(body).toMatchObject({ status: 'within_validated_range', confidence: 0.9 })
    expect(body.support).toEqual({
      level: 'far_extrapolation',
      distance: 1,
      drivers: [{
        dimension: 'concurrency',
        requested: 32,
        measuredMin: 1,
        measuredMax: 16,
        ratio: 2,
      }],
      ranges: {
        concurrency: { min: 1, max: 16 },
        sequence_length: { min: 2000, max: 9000 },
        tensor_parallel: { min: 1, max: 4 },
      },
      exact_workload_measured: false,
    })
  })

  it('returns a graph link without calling Triton for a measured pair without an envelope', async () => {
    mockBundle(registryWith([{
      ...validatedPair,
      status: 'measured_no_envelope',
      gate: { passed: false, reasons: ['test_auc_below_minimum'], thresholds: gate },
      diagnostics: { trainingStatus: 'trained', reasons: ['test_auc_below_minimum'] },
    }]), drawableDashboard)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    const body = await response.json()
    expect(body).toMatchObject({
      status: 'measured_no_envelope',
      confidence: null,
      pair_id: 'model__h200',
      dashboard_href: '/tested-models/model__h200',
      dashboard_available: true,
    })
    expect(body.reasons[0]).toContain('no classifier passes the validation gate')
    // No validated envelope means no support statement, even though coverage
    // ranges are present.
    expect(body.support).toEqual({
      level: 'unknown',
      distance: null,
      drivers: [],
      ranges: {},
      exact_workload_measured: null,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not promise a graph when the dashboard artifact is missing', async () => {
    mockBundle(registryWith([{
      ...validatedPair,
      status: 'measured_no_envelope',
      gate: { passed: false, reasons: ['test_auc_below_minimum'], thresholds: gate },
      diagnostics: { trainingStatus: 'trained', reasons: ['test_auc_below_minimum'] },
    }]), null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    const body = await response.json()
    expect(body).toMatchObject({
      status: 'measured_no_envelope',
      pair_id: 'model__h200',
      dashboard_available: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('distinguishes approved-with-no-data from an unknown model', async () => {
    mockReadFile.mockResolvedValue(registryWith([], ['org/model']) as never)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    const body = await response.json()
    expect(body).toMatchObject({
      status: 'no_measurements',
      pair_id: null,
      dashboard_href: '/tested-models?model=org%2Fmodel',
    })
    expect(body.reasons[0]).toContain('approved for testing')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns unavailable without calling Triton for an unsupported pair', async () => {
    mockReadFile.mockResolvedValue(JSON.stringify({ schemaVersion: 2, gate, approvedModels: [], pairs: [] }) as never)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    expect(await response.json()).toMatchObject({ status: 'validation_unavailable', pair_id: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps registry-unavailable distinct from untested', async () => {
    mockReadFile.mockRejectedValue(new Error('missing'))
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(input) }))
    const body = await response.json()
    expect(body.status).toBe('validation_unavailable')
    expect(body.reasons[0]).toContain('unknown, not untested')
  })

  it('refuses to score a backend the pair was not measured on', async () => {
    mockBundle(registryWith([validatedPair]), drawableDashboard)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const sglangInput = {
      ...input,
      effective: { ...input.effective, backend: 'sglang', backend_version: '0.5.18' },
    }
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(sglangInput) }))
    const body = await response.json()
    expect(body).toMatchObject({
      status: 'no_measurements',
      confidence: null,
      pair_id: 'model__h200',
      dashboard_href: '/tested-models/model__h200',
      dashboard_available: true,
    })
    expect(body.reasons[0]).toContain('not sglang')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps scoring a legacy bundle that carries no backend list', async () => {
    mockReadFile.mockResolvedValue(registryWith([{
      ...validatedPair,
      coverage: { records: 600, concurrencyLevels: [1, 2, 4, 8, 16], concurrencyLevelCount: 5, backendVersions: ['vLLM-0.10.2'] },
    }]) as never)
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ outputs: [{ data: [0.9] }] })))
    vi.stubGlobal('fetch', fetchMock)

    const sglangInput = {
      ...input,
      effective: { ...input.effective, backend: 'sglang', backend_version: '0.5.18' },
    }
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: JSON.stringify(sglangInput) }))
    expect(await response.json()).toMatchObject({ status: 'within_validated_range', confidence: 0.9 })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('treats a null JSON body as an incomplete request, not a server error', async () => {
    mockReadFile.mockResolvedValue(registryWith([]) as never)
    const response = await POST(new Request('http://localhost/api/tested-models/classify', { method: 'POST', body: 'null' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status: 'validation_unavailable',
      pair_id: null,
      reasons: ['The request did not include a model and GPU system.'],
    })
  })
})
