// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearComparison,
  exportComparisonJson,
  importComparison,
  loadComparison,
  parseComparisonDocument,
  removeComparisonEntry,
  snapshotKey,
  upsertComparisonEntry,
  writeComparison,
} from './storage'
import {
  COMPARISON_SCHEMA_VERSION,
  COMPARISON_STORAGE_KEY,
  MAX_COMPARISON_BYTES,
  MAX_COMPARISON_ENTRIES,
  emptyComparisonDocument,
  type ComparisonCandidateEntry,
  type ComparisonDocument,
  type ComparisonEntry,
  type ComparisonResultEntry,
} from './types'
import { costingFor } from './__fixtures__/costing'
import type { EngineSection } from '../api/engine'
import type { ModelInfo } from '../api/model-info'

function entry(overrides: Partial<ComparisonResultEntry> = {}): ComparisonEntry {
  return {
    kind: 'result',
    id: 'entry-1',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200',
    link: '/predict?model=llama&system=h200',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200',
    systemLabel: 'H200',
    simulator: 'aisimulate',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    mode: 'agg',
    workload: {
      isl: 2048,
      osl: 128,
      concurrency: 32,
      weightPrecision: 'FP8',
      kvPrecision: 'FP16',
    },
    topology: { tp: 8, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      gpus: 8,
      ttftMs: 180,
      tpotMs: 22.5,
      requestLatencyMs: 3060,
      tokensPerSecond: 1600,
      tokensPerSecondPerGpu: 200,
      tokensPerSecondPerUser: 50,
      weightMemoryGb: 140,
      kvCachePerRequestMb: 2500,
      kvCacheUsedGb: 80,
      totalVramGb: 640,
      cloudMonthlyUsd: 14_600,
      cloudFiveYearUsd: 876_000,
      selfHostedMonthlyUsd: 4_000,
      selfHostedFiveYearUsd: 240_000,
    },
    ...overrides,
  }
}

function candidateEntry(overrides: Partial<ComparisonCandidateEntry> = {}): ComparisonCandidateEntry {
  return {
    kind: 'candidate',
    id: 'candidate-entry',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200 · candidate-001',
    link: '/recommend?model=llama&system=h200',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200',
    systemLabel: 'H200',
    simulator: 'aisimulate',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    candidateId: 'candidate-000001',
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: null, weightPrecision: 'FP16', kvPrecision: 'FP16' },
    topology: { tp: 4, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: entry().figures,
    deployment: null,
    ...overrides,
  }
}

function document(entries: ComparisonEntry[]): ComparisonDocument {
  return { schemaVersion: COMPARISON_SCHEMA_VERSION, entries }
}

/** An evaluated engine section, as `include=engine` reports one. */
function engine(): EngineSection {
  const evaluated = (value: boolean | number | string) => ({ value, source: 'evaluated' as const })
  return {
    model: 'meta-llama/Llama-3.1-70B',
    backend: 'vllm',
    backend_version: '0.14.0',
    mode: 'agg',
    agg: {
      replicas: evaluated(1),
      tensor_parallel_size: evaluated(8),
      pipeline_parallel_size: evaluated(1),
      data_parallel_size: evaluated(1),
      context_parallel_size: evaluated(1),
      decode_context_parallel_size: evaluated(1),
      moe_tensor_parallel_size: evaluated(8),
      moe_expert_parallel_size: evaluated(1),
      max_model_len: evaluated(4096),
      max_num_seqs: evaluated(32),
      max_num_batched_tokens: evaluated(8192),
      block_size: evaluated(64),
      gpu_memory_utilization: evaluated(0.9),
      enable_prefix_caching: { value: null, source: 'not-modeled' },
      enable_chunked_prefill: evaluated(true),
      kv_cache_dtype: evaluated('fp16'),
      quantization: evaluated('fp8'),
      extra_args: [],
      env: {},
    },
    prefill: null,
    decode: null,
    router: null,
  }
}

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => Array.from(values.keys())[index] ?? null,
    removeItem: key => {
      values.delete(key)
    },
    setItem: (key, value) => {
      values.set(key, value)
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
})

describe('parseComparisonDocument', () => {
  it('accepts a document this build wrote', () => {
    const parsed = parseComparisonDocument(document([entry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries).toHaveLength(1)
  })

  it('round-trips the record of how an entry was priced', () => {
    const costBasis = costingFor('h200_sxm', 8, 1).basis
    const parsed = parseComparisonDocument(JSON.parse(JSON.stringify(document([entry({ costBasis })]))))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].costBasis).toEqual(costBasis)
  })

  it('reads an entry saved before cost bases existed as one with none', () => {
    const parsed = parseComparisonDocument(document([entry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].costBasis ?? null).toBeNull()
  })

  it('records an unavailable path with its reason', () => {
    const costBasis = costingFor('b300_sxm', 8, 1).basis
    const parsed = parseComparisonDocument(document([entry({ costBasis })]))

    expect(costBasis.rented).toMatchObject({ status: 'unavailable', reason: 'no-offer' })
    expect(parsed.ok).toBe(true)
  })

  it.each([
    ['an unknown method', (basis: Record<string, unknown>) => ({ ...basis, method: 'per-gpu' })],
    ['a zero instance count', (basis: Record<string, unknown>) => ({ ...basis, rented: { ...(basis.rented as object), instances: 0 } })],
    ['a missing assumption', (basis: Record<string, unknown>) => ({ ...basis, assumptions: {} })],
    ['an unknown unavailable reason', (basis: Record<string, unknown>) => ({ ...basis, owned: { status: 'unavailable', reason: 'because', detail: '' } })],
  ])('refuses a cost basis with %s', (_name, damage) => {
    const costBasis = damage(JSON.parse(JSON.stringify(costingFor('h200_sxm', 8, 1).basis)))
    const parsed = parseComparisonDocument(JSON.parse(JSON.stringify(document([entry({ costBasis: costBasis as never })]))))

    expect(parsed.ok).toBe(false)
  })

  it('reads older demand snapshots without presenting their derived figures as measured', () => {
    const legacyEntry = entry({
      goal: {
        kind: 'throughput',
        targetRequestLatencyMs: null,
        targetTtftMs: null,
        targetTpotMs: null,
        targetRequestRate: 10,
        targetConcurrency: null,
      },
    })
    const parsed = parseComparisonDocument({ schemaVersion: 2, entries: [legacyEntry] })

    expect(parsed).toMatchObject({
      ok: true,
      document: { entries: [{
        workload: { concurrency: null },
        demandReplay: null,
        figures: { tokensPerSecondPerUser: null, kvCachePerRequestMb: null, kvCacheUsedGb: 80 },
      }] },
    })
  })

  it('accepts a snapshot with a sizing goal', () => {
    const parsed = parseComparisonDocument(document([entry({
      goal: {
        kind: 'latency',
        targetRequestLatencyMs: null,
        targetTtftMs: 300,
        targetTpotMs: 30,
        targetRequestRate: null,
        targetConcurrency: null,
      },
    })]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      const first = parsed.document.entries[0]
      expect(first.kind).toBe('result')
      if (first.kind === 'result') expect(first.goal).toMatchObject({ kind: 'latency', targetTtftMs: 300 })
    }
  })

  it('keeps an entry written before sizing goals existed', () => {
    const parsed = parseComparisonDocument(document([entry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      const first = parsed.document.entries[0]
      expect(first.kind).toBe('result')
      if (first.kind === 'result') expect(first.goal).toBeUndefined()
    }
  })

  it('accepts a snapshot that carries evaluated engine limits', () => {
    const parsed = parseComparisonDocument(document([entry({
      deployment: {
        engine: engine(),
        modelConfigData: { hidden_size: 8192 },
      },
    })]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.document.entries[0].deployment?.engine.agg?.tensor_parallel_size)
        .toEqual({ value: 8, source: 'evaluated' })
      expect(parsed.document.entries[0].deployment?.modelConfigData).toEqual({ hidden_size: 8192 })
    }
  })

  it('accepts a snapshot saved before deployment artifacts existed', () => {
    const parsed = parseComparisonDocument(document([entry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].deployment).toBeUndefined()
  })

  it('keeps reported model facts through a round trip', () => {
    const modelInfo: ModelInfo = {
      model: 'meta-llama/Llama-3.1-70B',
      available: true,
      isMoe: true,
      architecture: 'LlamaMoeForCausalLM',
      source: 'supplied-config',
      reason: null,
    }
    const original = document([entry({ modelInfo })])

    const result = importComparison(exportComparisonJson(original))

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.document.entries[0].modelInfo).toEqual(modelInfo)
  })

  it('accepts a snapshot saved before model facts were recorded', () => {
    const parsed = parseComparisonDocument(document([entry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].modelInfo).toBeUndefined()
  })

  it('keeps an unavailable model-facts answer rather than dropping it', () => {
    const modelInfo: ModelInfo = {
      model: 'org/custom-model',
      available: false,
      isMoe: null,
      architecture: null,
      source: null,
      reason: 'The model config could not be pinned.',
    }
    const parsed = parseComparisonDocument(document([entry({ modelInfo })]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].modelInfo).toEqual(modelInfo)
  })

  it('accepts a run that reported no engine limits as a null deployment', () => {
    const parsed = parseComparisonDocument(document([entry({ deployment: null })]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.document.entries[0].deployment).toBeNull()
  })

  it('rejects a deployment whose engine section is not readable', () => {
    const broken = entry({
      deployment: { engine: { ...engine(), mode: 'split' } as never, modelConfigData: null },
    })

    const parsed = parseComparisonDocument(document([broken]))

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain('deployment.engine')
  })

  it('accepts a saved sweep candidate', () => {
    const parsed = parseComparisonDocument(document([candidateEntry()]))

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      const first = parsed.document.entries[0]
      expect(first.kind).toBe('candidate')
      if (first.kind === 'candidate') expect(first.candidateId).toBe('candidate-000001')
    }
  })

  it('rejects a candidate that claims a resident concurrency', () => {
    const broken = candidateEntry() as unknown as Record<string, unknown>
    broken.workload = { isl: 2048, osl: 128, concurrency: 32, weightPrecision: 'FP16', kvPrecision: 'FP16' }

    const parsed = parseComparisonDocument(document([broken as unknown as ComparisonEntry]))

    expect(parsed.ok).toBe(false)
  })

  it('names the version it cannot read instead of accepting a guess', () => {
    const parsed = parseComparisonDocument({ schemaVersion: 4, entries: [] })

    expect(parsed).toEqual({
      ok: false,
      problem: 'Unsupported comparison version 4; this build reads versions 1, 2, 3.',
    })
  })

  it('reads a version 1 document and upgrades its entries to the result kind', () => {
    const legacy = entry() as unknown as Record<string, unknown>
    delete legacy.kind

    const parsed = parseComparisonDocument({ schemaVersion: 1, entries: [legacy] })

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.document.schemaVersion).toBe(COMPARISON_SCHEMA_VERSION)
      expect(parsed.document.entries[0].kind).toBe('result')
    }
  })

  it('rejects a version 1 document whose entries container is not a list', () => {
    // Treating a missing or non-array container as an empty list would let an
    // import replace the saved set with nothing.
    expect(parseComparisonDocument({ schemaVersion: 1, entries: {} }).ok).toBe(false)
    expect(parseComparisonDocument({ schemaVersion: 1, entries: null }).ok).toBe(false)
    expect(parseComparisonDocument({ schemaVersion: 1 }).ok).toBe(false)
  })

  it('rejects a value that is not a comparison set', () => {
    expect(parseComparisonDocument([]).ok).toBe(false)
    expect(parseComparisonDocument(null).ok).toBe(false)
    expect(parseComparisonDocument({ entries: [] }).ok).toBe(false)
  })

  it('rejects an entry with a missing figure', () => {
    const broken = entry() as unknown as Record<string, unknown>
    delete (broken.figures as Record<string, unknown>).tokensPerSecond

    const parsed = parseComparisonDocument(document([broken as unknown as ComparisonEntry]))

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain('figures.tokensPerSecond')
  })

  it('refuses a set over the entry count', () => {
    const entries = Array.from({ length: MAX_COMPARISON_ENTRIES + 1 }, (_, index) =>
      entry({ id: `entry-${index}`, link: `/predict?system=h200&n=${index}` }),
    )

    const parsed = parseComparisonDocument(document(entries))

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain(`at most ${MAX_COMPARISON_ENTRIES}`)
  })

  it('refuses a set over the byte limit', () => {
    const parsed = parseComparisonDocument(
      document([entry({ name: 'x'.repeat(MAX_COMPARISON_BYTES + 1) })]),
    )

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain('larger than')
  })
})

describe('loadComparison', () => {
  it('returns the empty set when nothing was saved', () => {
    expect(loadComparison()).toEqual({ document: emptyComparisonDocument(), problem: null })
  })

  it('returns a saved set', () => {
    window.localStorage.setItem(COMPARISON_STORAGE_KEY, JSON.stringify(document([entry()])))

    expect(loadComparison().document.entries).toHaveLength(1)
  })

  it('returns the empty set and a reason when the stored data is corrupt', () => {
    window.localStorage.setItem(COMPARISON_STORAGE_KEY, '{not json')

    const loaded = loadComparison()

    expect(loaded.document.entries).toEqual([])
    expect(loaded.problem).toContain('not valid JSON')
  })

  it('returns the empty set and a reason when the stored document is invalid', () => {
    window.localStorage.setItem(COMPARISON_STORAGE_KEY, JSON.stringify({ schemaVersion: 7, entries: [] }))

    const loaded = loadComparison()

    expect(loaded.document.entries).toEqual([])
    expect(loaded.problem).toContain('Unsupported comparison version 7')
  })
})

describe('writeComparison', () => {
  it('writes the document to the browser-local key', () => {
    const written = writeComparison(document([entry()]))

    expect(written.ok).toBe(true)
    expect(JSON.parse(window.localStorage.getItem(COMPARISON_STORAGE_KEY) ?? '{}').entries).toHaveLength(1)
  })

  it('refuses a document over the entry bound and leaves the saved set alone', () => {
    writeComparison(document([entry()]))
    const entries = Array.from({ length: MAX_COMPARISON_ENTRIES + 1 }, (_, index) =>
      entry({ id: `entry-${index}`, link: `/predict?n=${index}` }),
    )

    const written = writeComparison(document(entries))

    expect(written.ok).toBe(false)
    expect(loadComparison().document.entries).toHaveLength(1)
  })
})

describe('upsertComparisonEntry', () => {
  it('adds a new snapshot to the front', () => {
    upsertComparisonEntry(entry({ id: 'a' }))
    upsertComparisonEntry(entry({ id: 'b', link: '/predict?n=2' }))

    expect(loadComparison().document.entries.map(saved => saved.id)).toEqual(['b', 'a'])
  })

  it('moves an identical snapshot instead of duplicating it', () => {
    upsertComparisonEntry(entry({ id: 'a' }))
    upsertComparisonEntry(entry({ id: 'b' }))

    const saved = loadComparison().document.entries
    expect(saved).toHaveLength(1)
    expect(saved[0].id).toBe('a')
  })

  it('keeps a snapshot with a different figure as its own entry', () => {
    upsertComparisonEntry(entry({ id: 'a' }))
    upsertComparisonEntry(entry({
      id: 'b',
      figures: { ...entry().figures, tokensPerSecond: 1700 },
    }))

    expect(loadComparison().document.entries).toHaveLength(2)
  })

  it('refuses to save over a stored set it could not read', () => {
    window.localStorage.setItem(COMPARISON_STORAGE_KEY, '{not json')

    const written = upsertComparisonEntry(entry({ id: 'a' }))

    expect(written.ok).toBe(false)
    if (!written.ok) expect(written.problem).toContain('not valid JSON')
    expect(window.localStorage.getItem(COMPARISON_STORAGE_KEY)).toBe('{not json')
  })

  it('keeps a snapshot from a different simulator as its own entry', () => {
    upsertComparisonEntry(entry({ id: 'a' }))
    upsertComparisonEntry(entry({ id: 'b', simulator: 'blis' }))

    expect(loadComparison().document.entries).toHaveLength(2)
  })

  it('moves an identical sweep candidate instead of duplicating it', () => {
    upsertComparisonEntry(candidateEntry({ id: 'first' }))
    upsertComparisonEntry(candidateEntry({ id: 'second' }))

    const saved = loadComparison().document.entries
    expect(saved).toHaveLength(1)
    expect(saved[0].id).toBe('first')
  })

  it('keeps the memory a candidate was completed with when the same row is saved again', () => {
    const sized = candidateEntry({ id: 'first' })
    sized.figures = { ...sized.figures, weightMemoryGb: 40, kvCachePerRequestMb: 500 }
    upsertComparisonEntry(sized)

    const again = candidateEntry({ id: 'second' })
    again.figures = { ...again.figures, weightMemoryGb: null, kvCachePerRequestMb: null }
    upsertComparisonEntry(again)

    const saved = loadComparison().document.entries
    expect(saved).toHaveLength(1)
    expect(saved[0].id).toBe('first')
    expect(saved[0].figures.weightMemoryGb).toBe(40)
    expect(saved[0].figures.kvCachePerRequestMb).toBe(500)
  })

  it('keeps two candidates from one sweep as separate entries', () => {
    upsertComparisonEntry(candidateEntry({ id: 'a' }))
    upsertComparisonEntry(candidateEntry({ id: 'b', candidateId: 'candidate-000002' }))

    expect(loadComparison().document.entries).toHaveLength(2)
  })
})

describe('snapshotKey', () => {
  it('changes when the link, simulator, engine, or figures change', () => {
    const base = snapshotKey(entry())

    expect(snapshotKey(entry({ link: '/predict?n=2' }))).not.toBe(base)
    expect(snapshotKey(entry({ simulator: 'blis' }))).not.toBe(base)
    expect(snapshotKey(entry({ engineVersion: '0.15.0' }))).not.toBe(base)
    expect(snapshotKey(entry({ figures: { ...entry().figures, ttftMs: 1 } }))).not.toBe(base)
  })

  it('leaves a candidate\'s memory out of its identity, as it is completed after saving', () => {
    const sized = candidateEntry()
    sized.figures = { ...sized.figures, weightMemoryGb: 1, kvCachePerRequestMb: 2 }
    const unsized = candidateEntry()
    unsized.figures = { ...unsized.figures, weightMemoryGb: null, kvCachePerRequestMb: null }

    expect(snapshotKey(sized)).toBe(snapshotKey(unsized))
  })

  it('still separates results by their memory', () => {
    const other = entry({ figures: { ...entry().figures, weightMemoryGb: 1 } })

    expect(snapshotKey(other)).not.toBe(snapshotKey(entry()))
  })

  it('separates candidates measured through one link by their identifier', () => {
    const base = snapshotKey(candidateEntry())

    expect(snapshotKey(candidateEntry({ candidateId: 'candidate-000002' }))).not.toBe(base)
  })

  it('does not collide a candidate with a result carrying the same figures', () => {
    expect(snapshotKey(candidateEntry())).not.toBe(snapshotKey(entry({
      link: candidateEntry().link,
      simulator: candidateEntry().simulator,
      engineVersion: candidateEntry().engineVersion,
    })))
  })

  it('ignores cost figures filled in after the save', () => {
    const saved = entry({ figures: {
      ...entry().figures,
      cloudMonthlyUsd: null,
      cloudFiveYearUsd: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    } })

    expect(snapshotKey(saved)).toBe(snapshotKey(entry()))
  })
})

describe('removeComparisonEntry and clearComparison', () => {
  it('removes one entry', () => {
    writeComparison(document([entry({ id: 'a' }), entry({ id: 'b', link: '/predict?n=2' })]))

    removeComparisonEntry('a')

    expect(loadComparison().document.entries.map(saved => saved.id)).toEqual(['b'])
  })

  it('refuses to remove from a stored set it could not read', () => {
    window.localStorage.setItem(COMPARISON_STORAGE_KEY, '{not json')

    const written = removeComparisonEntry('a')

    expect(written.ok).toBe(false)
    expect(window.localStorage.getItem(COMPARISON_STORAGE_KEY)).toBe('{not json')
  })

  it('clears every entry', () => {
    writeComparison(document([entry()]))

    clearComparison()

    expect(loadComparison().document.entries).toEqual([])
    expect(window.localStorage.getItem(COMPARISON_STORAGE_KEY)).toBeNull()
  })
})

describe('importComparison', () => {
  it('refuses text that is not JSON', () => {
    const result = importComparison('not json')

    expect(result).toEqual({ ok: false, problem: 'The selected file is not valid JSON.' })
  })

  it('refuses an invalid document and leaves the saved set alone', () => {
    writeComparison(document([entry()]))

    const result = importComparison(JSON.stringify({ schemaVersion: 4, entries: [] }))

    expect(result.ok).toBe(false)
    expect(loadComparison().document.entries).toHaveLength(1)
  })

  it('refuses a document whose entries share an identifier', () => {
    writeComparison(document([entry({ id: 'a' })]))
    const incoming = document([
      entry({ id: 'same', link: '/predict?n=1' }),
      entry({ id: 'same', link: '/predict?n=2' }),
    ])

    const result = importComparison(JSON.stringify(incoming))

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.problem).toContain('Two results share the identifier same')
    expect(loadComparison().document.entries.map(saved => saved.id)).toEqual(['a'])
  })

  it('replaces the saved set with a valid document', () => {
    writeComparison(document([entry()]))
    const incoming = document([entry({ id: 'imported', link: '/predict?n=9' })])

    const result = importComparison(JSON.stringify(incoming))

    expect(result.ok).toBe(true)
    expect(loadComparison().document.entries.map(saved => saved.id)).toEqual(['imported'])
  })
})

describe('exportComparisonJson', () => {
  it('round-trips through import', () => {
    const original = document([entry()])

    const exported = exportComparisonJson(original)
    const result = importComparison(exported)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.document).toEqual(original)
  })
})
