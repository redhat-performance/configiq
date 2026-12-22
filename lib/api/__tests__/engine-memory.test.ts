import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { callEngineMemory, type EngineMemoryErrorResponse, type EngineMemoryResult } from '../engine-memory'
import { EngineMemoryRequestSchema } from '../schemas'

const REQUEST = {
  model_path: 'meta-llama/Llama-3.1-70B',
  system: 'h200_sxm',
  simulator: 'sim-a',
  engine: { model: 'meta-llama/Llama-3.1-70B', backend: 'vllm', mode: 'agg', agg: {} },
  role: 'agg' as const,
  isl: 2048,
  osl: 128,
}

const ANSWER = {
  simulator: 'sim-a',
  role: 'agg',
  kv_per_request_bytes: 12_345,
  memory_breakdown: { weights_bytes: 1_000, kv_cache_bytes: 5 },
  warnings: ['note'],
}

function fetchOk(data: unknown) {
  return vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(data) })
}

describe('EngineMemoryRequestSchema', () => {
  it('accepts a saved section with a role and workload', () => {
    expect(EngineMemoryRequestSchema.safeParse(REQUEST).success).toBe(true)
  })

  it.each(['simulator', 'engine', 'role', 'isl', 'osl'])('requires %s', field => {
    const { [field as keyof typeof REQUEST]: _omitted, ...rest } = REQUEST
    expect(EngineMemoryRequestSchema.safeParse(rest).success).toBe(false)
  })

  it('refuses a sizing field beside the engine', () => {
    expect(EngineMemoryRequestSchema.safeParse({ ...REQUEST, tp_size: 4 }).success).toBe(false)
  })

  it('refuses an unknown role', () => {
    expect(EngineMemoryRequestSchema.safeParse({ ...REQUEST, role: 'router' }).success).toBe(false)
  })
})

describe('callEngineMemory', () => {
  beforeEach(() => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('forwards the section, role, simulator, and workload to /memory', async () => {
    const fetchMock = fetchOk(ANSWER)
    vi.stubGlobal('fetch', fetchMock)

    await callEngineMemory({ ...REQUEST, model_config: { architectures: ['X'] } })

    expect(fetchMock.mock.calls[0][0]).toBe('https://aisimulators.dev/memory')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      model_path: REQUEST.model_path,
      system: REQUEST.system,
      simulator: 'sim-a',
      engine: REQUEST.engine,
      role: 'agg',
      isl: 2048,
      osl: 128,
      model_config: { architectures: ['X'] },
    })
  })

  it('reads the weights, role, and per-request KV the API reported', async () => {
    vi.stubGlobal('fetch', fetchOk(ANSWER))

    const result = await callEngineMemory(REQUEST) as EngineMemoryResult

    expect(result).toMatchObject({
      status: 'completed',
      simulator: 'sim-a',
      role: 'agg',
      weightsBytes: 1_000,
      kvPerRequestBytes: 12_345,
      warnings: ['note'],
    })
  })

  it('keeps a missing per-request figure unavailable', async () => {
    vi.stubGlobal('fetch', fetchOk({ ...ANSWER, kv_per_request_bytes: null }))

    const result = await callEngineMemory(REQUEST) as EngineMemoryResult

    expect(result.kvPerRequestBytes).toBeNull()
  })

  it('never accepts another simulator as a fallback', async () => {
    vi.stubGlobal('fetch', fetchOk({ ...ANSWER, simulator: 'sim-b' }))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.status).toBe('failed')
    expect(result.error.code).toBe('SIMULATOR_MISMATCH')
    expect(result.error.message).toContain('No fallback was accepted')
  })

  it('refuses an answer that does not say which simulator produced it', async () => {
    const { simulator: _omitted, ...unsigned } = ANSWER
    vi.stubGlobal('fetch', fetchOk(unsigned))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error.code).toBe('SIMULATOR_MISMATCH')
  })

  it('refuses an answer for a different role than the one asked', async () => {
    vi.stubGlobal('fetch', fetchOk({ ...ANSWER, role: 'decode' }))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error.code).toBe('AISIM_INVALID_RESPONSE')
  })

  it('refuses an answer with no weights', async () => {
    vi.stubGlobal('fetch', fetchOk({ ...ANSWER, memory_breakdown: {} }))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error.code).toBe('AISIM_INVALID_RESPONSE')
  })

  it('passes the API\'s explicit refusal through as unsupported', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ detail: 'The decode role does not state max_num_seqs.' }),
    }))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error).toEqual({
      code: 'AISIM_UNSUPPORTED',
      message: 'The decode role does not state max_num_seqs.',
    })
  })

  it('reports an unconfigured gateway', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', '')

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error.code).toBe('AISIM_NOT_CONFIGURED')
  })

  it('reports an unreachable gateway', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))

    const result = await callEngineMemory(REQUEST) as EngineMemoryErrorResponse

    expect(result.error.code).toBe('AISIM_UNAVAILABLE')
  })
})
