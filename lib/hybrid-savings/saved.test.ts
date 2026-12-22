// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import type { CostOption } from './calc'
import {
  buildHybridSavedEntry, clearHybridSaved, emptyHybridSavedDocument, exportHybridSavedJson, hybridSaveDisabledReason,
  hybridSavedKey, importHybridSaved, loadHybridSaved, MAX_HYBRID_SAVED_ENTRIES, parseHybridSavedDocument,
  removeHybridSaved, upsertHybridSaved, HYBRID_SAVED_STORAGE_KEY, type HybridSaveInput,
} from './saved'

const options = [
  { key: 'hosted', monthlyCost: 1000, costPerMillionOutputTokens: 6.67, candidate: null, deployment: null },
  { key: 'rented', monthlyCost: 600.5, costPerMillionOutputTokens: 4, deployment: { wholeUnits: 2, billedGpus: 8, planningCapacityUsedPct: 63.2, billableInstanceHours: 730 },
    candidate: { systemId: 'h200_sxm', label: 'H200', cloudProvider: 'aws', cloudInstanceName: 'p5e', cloudPriceCollectionKind: 'automated', cloudPriceStale: true } },
  { key: 'owned', monthlyCost: 900, costPerMillionOutputTokens: 6, deployment: { wholeUnits: 1, billedGpus: 8, planningCapacityUsedPct: null, billableInstanceHours: null },
    candidate: { systemId: 'h200_sxm', label: 'H200', purchasePriceSource: 'Vendor quote', purchasePriceCollectionKind: 'curated', purchasePriceIndicative: true, purchasePriceStale: false } },
] as unknown as CostOption[]

function input(over: Partial<HybridSaveInput> = {}): HybridSaveInput {
  return {
    id: 'a', savedAt: '2026-12-22T10:00:00.000Z', link: '/hybrid-savings?v=1&model=Qwen%2FQwen3-32B',
    model: 'Qwen/Qwen3-32B', hostedModel: 'Qwen/Qwen3-32B', hostedOffer: 'OpenRouter · Alibaba', simulator: 'aisim', backend: 'vllm', backendVersion: null,
    workload: { monthlyInputTokens: 2.4e9, monthlyOutputTokens: 1.5e8, averageInputTokens: 2048, averageOutputTokens: 128,
      activeHoursPerMonth: 730, peakToAverage: 1, peakRequestsPerSecond: 0.45, prefixTokens: 0, targetTtftMs: 1000, targetTpotMs: 30, targetConcurrency: 1 },
    costView: 'fully-loaded', billingMode: 'scale-to-zero', analysisMonths: 36, planningCapacityUsePct: 70,
    hardware: { chosen: false, systems: [] },
    counts: { evaluated: 4, sized: 3, sizedAndPriced: 2, sizedUnpriced: 1, failed: 1, notFinished: 0 },
    pricesStale: false, options, lowest: 'rented',
    ...over,
  }
}

beforeEach(() => {
  const data = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) }, clear: () => data.clear(),
  } })
})

describe('buildHybridSavedEntry', () => {
  it('keeps the figures, what was priced, and how complete the evaluation was', () => {
    const entry = buildHybridSavedEntry(input())
    expect(entry.name).toBe('Qwen3-32B · 2.55B tokens/month')
    expect(entry.options.map(o => [o.key, o.monthlyCost])).toEqual([['hosted', 1000], ['rented', 600.5], ['owned', 900]])
    expect(entry.options[0]).toMatchObject({ offer: 'Qwen/Qwen3-32B · OpenRouter · Alibaba', systemId: null, wholeUnits: null })
    expect(entry.options[1]).toMatchObject({ systemId: 'h200_sxm', offer: 'aws · p5e', wholeUnits: 2, gpus: 8, capacityUsedPct: 63.2, billableInstanceHours: 730, priceKind: 'automated', stale: true })
    expect(entry.options[2]).toMatchObject({ offer: 'Vendor quote', priceKind: 'curated', indicative: true, stale: false })
    expect(entry.evaluation).toEqual({ evaluated: 4, sized: 3, sizedAndPriced: 2, failed: 1, notFinished: 0, complete: false })
    expect(entry.lowest).toBe('rented')
  })

  it('says an evaluation was complete only when nothing failed or was left unfinished', () => {
    expect(buildHybridSavedEntry(input({ counts: { evaluated: 2, sized: 2, sizedAndPriced: 2, sizedUnpriced: 0, failed: 0, notFinished: 0 } })).evaluation.complete).toBe(true)
    expect(buildHybridSavedEntry(input({ counts: { evaluated: 2, sized: 1, sizedAndPriced: 1, sizedUnpriced: 0, failed: 0, notFinished: 1 } })).evaluation.complete).toBe(false)
  })

  it('produces a document the schema accepts', () => {
    expect(parseHybridSavedDocument({ schemaVersion: 1, entries: [buildHybridSavedEntry(input())] }).ok).toBe(true)
  })
})

describe('hybridSaveDisabledReason', () => {
  it('refuses while sizing, when inputs changed, and with no comparison, in that order', () => {
    expect(hybridSaveDisabledReason({ hasComparison: true, isSizing: true, isStale: true })).toBe('Wait for sizing to finish.')
    expect(hybridSaveDisabledReason({ hasComparison: true, isSizing: false, isStale: true })).toBe('The inputs changed. Calculate again, then save.')
    expect(hybridSaveDisabledReason({ hasComparison: false, isSizing: false, isStale: false })).toBe('Calculate a comparison first.')
    expect(hybridSaveDisabledReason({ hasComparison: true, isSizing: false, isStale: false })).toBeNull()
  })
})

describe('storage', () => {
  it('saves, reads back, and refreshes the same result instead of duplicating it', () => {
    expect(upsertHybridSaved(buildHybridSavedEntry(input())).ok).toBe(true)
    expect(upsertHybridSaved(buildHybridSavedEntry(input({ id: 'b' }))).ok).toBe(true)
    const { document, problem } = loadHybridSaved()
    expect(problem).toBeNull()
    expect(document.entries).toHaveLength(1)
    expect(document.entries[0].id).toBe('a')
  })

  it('keeps a result whose price changed as a second result', () => {
    upsertHybridSaved(buildHybridSavedEntry(input()))
    const changed = input({ id: 'b', options: options.map(o => o.key === 'rented' ? { ...o, monthlyCost: 650 } as CostOption : o) })
    upsertHybridSaved(buildHybridSavedEntry(changed))
    expect(loadHybridSaved().document.entries.map(e => e.id)).toEqual(['b', 'a'])
    expect(hybridSavedKey(buildHybridSavedEntry(input()))).not.toBe(hybridSavedKey(buildHybridSavedEntry(changed)))
  })

  it('removes one entry and clears all', () => {
    upsertHybridSaved(buildHybridSavedEntry(input()))
    upsertHybridSaved(buildHybridSavedEntry(input({ id: 'b', link: '/hybrid-savings?other' })))
    removeHybridSaved('a')
    expect(loadHybridSaved().document.entries.map(e => e.id)).toEqual(['b'])
    clearHybridSaved()
    expect(loadHybridSaved().document.entries).toEqual([])
  })

  it('does not overwrite a set it cannot read', () => {
    window.localStorage.setItem(HYBRID_SAVED_STORAGE_KEY, '{not json')
    const loaded = loadHybridSaved()
    expect(loaded.document.entries).toEqual([])
    expect(loaded.problem).toContain('not valid JSON')
    const result = upsertHybridSaved(buildHybridSavedEntry(input()))
    expect(result).toMatchObject({ ok: false })
    expect(window.localStorage.getItem(HYBRID_SAVED_STORAGE_KEY)).toBe('{not json')
    expect(removeHybridSaved('a')).toMatchObject({ ok: false })
  })

  it('refuses a document with a bad figure, a duplicate id or too many entries', () => {
    const good = buildHybridSavedEntry(input())
    expect(parseHybridSavedDocument({ schemaVersion: 1, entries: [{ ...good, options: [{ ...good.options[0], monthlyCost: -1 }] }] }).ok).toBe(false)
    expect(parseHybridSavedDocument({ schemaVersion: 1, entries: [good, good] })).toMatchObject({ ok: false, problem: expect.stringContaining('share the identifier') })
    const many = Array.from({ length: MAX_HYBRID_SAVED_ENTRIES + 1 }, (_, index) => ({ ...good, id: `e${index}` }))
    expect(parseHybridSavedDocument({ schemaVersion: 1, entries: many })).toMatchObject({ ok: false })
    expect(parseHybridSavedDocument({ schemaVersion: 2, entries: [] }).ok).toBe(false)
    expect(parseHybridSavedDocument(null).ok).toBe(false)
  })

  it('round-trips through export and import, and import replaces the set', () => {
    const entry = buildHybridSavedEntry(input())
    const json = exportHybridSavedJson({ ...emptyHybridSavedDocument(), entries: [entry] })
    upsertHybridSaved(buildHybridSavedEntry(input({ id: 'z', link: '/hybrid-savings?x' })))
    expect(importHybridSaved(json).ok).toBe(true)
    expect(loadHybridSaved().document.entries).toEqual([entry])
    expect(importHybridSaved('nope')).toEqual({ ok: false, problem: 'The selected file is not valid JSON.' })
  })
})
