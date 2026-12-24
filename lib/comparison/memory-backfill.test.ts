import { describe, expect, it, vi } from 'vitest'

import type { EngineSection } from '../api/engine'
import {
  engineRoles,
  mergeMemoryFigures,
  missingMemory,
  resolveCandidateMemory,
} from './memory-backfill'
import {
  COMPARISON_SCHEMA_VERSION,
  type ComparisonCandidateEntry,
  type ComparisonDocument,
  type ComparisonResultEntry,
} from './types'

const GIB = 1024 ** 3

// The browser forwards the section untouched, so the role bodies are opaque here.
function section(mode: 'agg' | 'disagg'): EngineSection {
  const role = { tensor_parallel_size: { value: 2, source: 'evaluated' } }
  return {
    model: 'meta-llama/Llama-3.1-70B',
    backend: 'vllm',
    backend_version: '0.9.2',
    mode,
    agg: mode === 'agg' ? role : null,
    prefill: mode === 'disagg' ? role : null,
    decode: mode === 'disagg' ? role : null,
    router: null,
  } as unknown as EngineSection
}

function candidate(overrides: Partial<ComparisonCandidateEntry> = {}): ComparisonCandidateEntry {
  return {
    kind: 'candidate',
    id: 'c',
    savedAt: '2026-12-23T00:00:00.000Z',
    name: 'Llama · H200 · candidate-000001',
    link: '/recommend?model=llama',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200_sxm',
    systemLabel: 'H200',
    simulator: 'sim-a',
    engineVersion: '0.9.2',
    backend: 'vllm',
    backendVersion: '0.9.2',
    candidateId: 'candidate-000001',
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: null, weightPrecision: 'FP16', kvPrecision: 'FP16' },
    topology: { tp: 2, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      gpus: 2,
      ttftMs: null,
      tpotMs: null,
      requestLatencyMs: null,
      tokensPerSecond: null,
      tokensPerSecondPerGpu: null,
      tokensPerSecondPerUser: null,
      weightMemoryGb: null,
      kvCachePerRequestMb: null,
      kvCacheUsedGb: null,
      totalVramGb: null,
      cloudMonthlyUsd: null,
      cloudFiveYearUsd: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    },
    deployment: { engine: section('agg'), modelConfigData: null },
    ...overrides,
  }
}

function answer(role: string, weightsBytes: number, kvPerRequestBytes: number | null, simulator = 'sim-a') {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      status: 'completed',
      simulator,
      role,
      weightsBytes,
      kvPerRequestBytes,
      warnings: [],
    }),
  } as unknown as Response
}

function refusal(message: string, status = 422) {
  return {
    ok: false,
    status,
    json: async () => ({ status: 'failed', error: { code: 'AISIM_UNSUPPORTED', message } }),
  } as unknown as Response
}

function requestsOf(fetchImpl: ReturnType<typeof vi.fn>): Record<string, unknown>[] {
  return fetchImpl.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
}

describe('missingMemory', () => {
  it('wants a candidate that kept its engine limits and has no memory', () => {
    expect(missingMemory(candidate())).toBe(true)
  })

  it('leaves a candidate with no saved engine alone', () => {
    expect(missingMemory(candidate({ deployment: null }))).toBe(false)
  })

  it('leaves a candidate that already has memory alone', () => {
    const sized = candidate()
    sized.figures.weightMemoryGb = 40
    expect(missingMemory(sized)).toBe(false)
  })

  it('leaves a result alone, which carries the memory its page showed', () => {
    const result = { ...candidate(), kind: 'result' } as unknown as ComparisonResultEntry
    expect(missingMemory(result)).toBe(false)
  })
})

describe('engineRoles', () => {
  it('names one role for an aggregated section and each pool for a disaggregated one', () => {
    expect(engineRoles(section('agg'))).toEqual(['agg'])
    expect(engineRoles(section('disagg'))).toEqual(['prefill', 'decode'])
  })
})

describe('resolveCandidateMemory', () => {
  it('forwards the saved section and workload, naming the simulator and role', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer('agg', 40 * GIB, 0.5 * GIB))
    const entry = candidate()
    entry.deployment = { engine: section('agg'), modelConfigData: { architectures: ['X'] } }

    const outcome = await resolveCandidateMemory(entry, { fetchImpl })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/memory/engine')
    expect(requestsOf(fetchImpl)[0]).toEqual({
      model_path: 'meta-llama/Llama-3.1-70B',
      system: 'h200_sxm',
      simulator: 'sim-a',
      engine: section('agg'),
      role: 'agg',
      isl: 2048,
      osl: 128,
      model_config: { architectures: ['X'] },
    })
    expect(outcome).toEqual({
      ok: true,
      figures: { weightMemoryGb: 40, kvCachePerRequestMb: 500 },
    })
  })

  it('omits the model config when the sweep supplied none', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer('agg', GIB, null))

    await resolveCandidateMemory(candidate(), { fetchImpl })

    expect(requestsOf(fetchImpl)[0]).not.toHaveProperty('model_config')
  })

  it('asks once per pool and keeps the larger per-GPU figure of a disaggregated candidate', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const { role } = JSON.parse(init?.body as string) as { role: string }
      return role === 'prefill' ? answer('prefill', 20 * GIB, 0.2 * GIB) : answer('decode', 30 * GIB, 0.4 * GIB)
    })
    const entry = candidate({ mode: 'disagg' })
    entry.deployment = { engine: section('disagg'), modelConfigData: null }

    const outcome = await resolveCandidateMemory(entry, { fetchImpl: fetchImpl as unknown as typeof fetch })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(outcome).toEqual({
      ok: true,
      figures: { weightMemoryGb: 30, kvCachePerRequestMb: 400 },
    })
  })

  it('leaves the KV figure unavailable when a pool does not report it', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const { role } = JSON.parse(init?.body as string) as { role: string }
      return role === 'prefill' ? answer('prefill', 20 * GIB, null) : answer('decode', 30 * GIB, 0.4 * GIB)
    })
    const entry = candidate({ mode: 'disagg' })
    entry.deployment = { engine: section('disagg'), modelConfigData: null }

    const outcome = await resolveCandidateMemory(entry, { fetchImpl: fetchImpl as unknown as typeof fetch })

    expect(outcome).toEqual({ ok: true, figures: { weightMemoryGb: 30, kvCachePerRequestMb: null } })
  })

  it('reports the API reason when a pool is refused, and fills nothing', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const { role } = JSON.parse(init?.body as string) as { role: string }
      return role === 'prefill' ? answer('prefill', GIB, null) : refusal('The decode role does not state max_num_seqs')
    })
    const entry = candidate({ mode: 'disagg' })
    entry.deployment = { engine: section('disagg'), modelConfigData: null }

    const outcome = await resolveCandidateMemory(entry, { fetchImpl: fetchImpl as unknown as typeof fetch })

    expect(outcome).toEqual({ ok: false, reason: 'The decode role does not state max_num_seqs' })
  })

  it('never accepts an answer from a simulator other than the one that measured the row', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer('agg', GIB, null, 'sim-b'))

    const outcome = await resolveCandidateMemory(candidate(), { fetchImpl })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.reason).toContain('sim-b')
  })

  it('never accepts an answer that sized a different role', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(answer('decode', GIB, null))

    const outcome = await resolveCandidateMemory(candidate(), { fetchImpl })

    expect(outcome.ok).toBe(false)
  })

  it('says so when the endpoint cannot be reached', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('network down'))

    const outcome = await resolveCandidateMemory(candidate(), { fetchImpl })

    expect(outcome).toEqual({ ok: false, reason: 'The memory estimate could not be reached.' })
  })

  it('refuses a P/D candidate whose saved limits describe only one pool, without asking', async () => {
    const fetchImpl = vi.fn()
    const lopsided = section('disagg')
    lopsided.decode = null
    const entry = candidate({ mode: 'disagg' })
    entry.deployment = { engine: lopsided, modelConfigData: null }

    const outcome = await resolveCandidateMemory(entry, { fetchImpl })

    expect(outcome).toEqual({ ok: false, reason: 'The saved P/D limits do not describe both pools.' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses a candidate that kept no engine limits without asking', async () => {
    const fetchImpl = vi.fn()

    const outcome = await resolveCandidateMemory(candidate({ deployment: null }), { fetchImpl })

    expect(outcome.ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('mergeMemoryFigures', () => {
  function documentOf(...entries: ComparisonCandidateEntry[]): ComparisonDocument {
    return { schemaVersion: COMPARISON_SCHEMA_VERSION, entries }
  }
  const FIGURES = { weightMemoryGb: 40, kvCachePerRequestMb: 500 }

  it('fills the missing figures of the matching entry only', () => {
    const merged = mergeMemoryFigures(
      documentOf(candidate({ id: 'a' }), candidate({ id: 'b' })),
      candidate({ id: 'b' }),
      FIGURES,
    )

    expect(merged.entries[0].figures.weightMemoryGb).toBeNull()
    expect(merged.entries[1].figures.weightMemoryGb).toBe(40)
    expect(merged.entries[1].figures.kvCachePerRequestMb).toBe(500)
  })

  it('never replaces a figure that is already saved', () => {
    const saved = candidate({ id: 'a' })
    saved.figures.weightMemoryGb = 38
    const current = documentOf(saved)

    const merged = mergeMemoryFigures(current, candidate({ id: 'a' }), FIGURES)

    expect(merged.entries[0].figures.weightMemoryGb).toBe(38)
    expect(merged.entries[0].figures.kvCachePerRequestMb).toBe(500)
  })

  it('does not bring back an entry another tab removed', () => {
    const current = documentOf(candidate({ id: 'other' }))

    expect(mergeMemoryFigures(current, candidate({ id: 'gone' }), FIGURES)).toBe(current)
  })

  it('leaves an imported entry that reuses the id but carries other sizing inputs', () => {
    const imported = candidate({ id: 'a', workload: { ...candidate().workload, isl: 4096 } })
    const current = documentOf(imported)

    expect(mergeMemoryFigures(current, candidate({ id: 'a' }), FIGURES)).toBe(current)
  })

  it('returns the same document when nothing changed', () => {
    const current = documentOf(candidate({ id: 'a' }))

    expect(
      mergeMemoryFigures(current, candidate({ id: 'a' }), { weightMemoryGb: null, kvCachePerRequestMb: null }),
    ).toBe(current)
  })
})
