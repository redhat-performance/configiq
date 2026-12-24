import { describe, expect, it } from 'vitest'

import { costingFor, costSources, COSTING_NOW } from './__fixtures__/costing'
import {
  backfillComparisonCosts,
  isLegacyCost,
  mergeCostFigures,
  mergeRecomputedCosts,
  missingCost,
  recomputeLegacyCosts,
} from './backfill'
import { COMPARISON_SCHEMA_VERSION, type ComparisonDocument, type ComparisonEntry, type ComparisonResultEntry } from './types'

function entry(overrides: Partial<ComparisonResultEntry> = {}): ComparisonEntry {
  return {
    kind: 'result',
    id: 'entry-1',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200',
    link: '/predict?model=llama&system=h200_sxm',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200_sxm',
    systemLabel: 'H200',
    simulator: 'aisim',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: 32, weightPrecision: 'FP8', kvPrecision: 'FP16' },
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
      cloudMonthlyUsd: null,
      cloudFiveYearUsd: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    },
    ...overrides,
  }
}

/** The per-GPU figures builds before cost bases saved: a cloud rate and a hardware price per GPU. */
function legacy(id = 'legacy'): ComparisonEntry {
  const base = entry({ id })
  return {
    ...base,
    figures: {
      ...base.figures,
      cloudMonthlyUsd: 8 * 2.5 * 730,
      cloudFiveYearUsd: 8 * 2.5 * 730 * 60,
      selfHostedMonthlyUsd: (8 * 20_000) / 60,
      selfHostedFiveYearUsd: 8 * 20_000,
    },
  }
}

function doc(entries: ComparisonEntry[]): ComparisonDocument {
  return { schemaVersion: COMPARISON_SCHEMA_VERSION, entries }
}

describe('missingCost and isLegacyCost', () => {
  it('calls a snapshot with no money figure missing, and one with any figure not missing', () => {
    expect(missingCost(entry())).toBe(true)
    expect(missingCost(legacy())).toBe(false)
    expect(missingCost(entry({ figures: { ...entry().figures, cloudMonthlyUsd: 0, cloudFiveYearUsd: 0,
      selfHostedMonthlyUsd: 0, selfHostedFiveYearUsd: 0 } }))).toBe(false)
  })

  it('reads figures with no cost basis as the legacy per-GPU estimate', () => {
    expect(isLegacyCost(legacy())).toBe(true)
    expect(isLegacyCost(entry())).toBe(false)
    expect(isLegacyCost({ ...legacy(), costBasis: costingFor('h200_sxm', 8, 1).basis })).toBe(false)
  })
})

describe('backfillComparisonCosts', () => {
  it('prices an unpriced snapshot from the offers and records how', () => {
    const result = backfillComparisonCosts(doc([entry()]), costSources())
    const figures = result.document.entries[0].figures
    expect(result.filled).toBe(1)
    expect(figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(figures.cloudFiveYearUsd).toBe(40 * 730 * 60)
    expect(figures.selfHostedMonthlyUsd).toBeGreaterThan(0)
    expect(result.document.entries[0].costBasis).toMatchObject({
      method: 'whole-units', pricedAt: COSTING_NOW.toISOString(),
      rented: { status: 'priced', offerId: 'aws-p5e-48xlarge' },
      owned: { status: 'priced', configurationId: 'h200_sxm:server:8' },
    })
  })

  it('prices a replicated deployment in whole instances', () => {
    const replicated = entry({
      topology: { tp: 2, pp: 1, replicas: 6, prefill: null, decode: null },
      figures: { ...entry().figures, gpus: 12 },
    })
    const result = backfillComparisonCosts(doc([replicated]), costSources())
    expect(result.document.entries[0].costBasis).toMatchObject({ rented: { instances: 2, billedGpus: 16 } })
    expect(result.document.entries[0].figures.cloudMonthlyUsd).toBe(2 * 40 * 730)
  })

  it('never touches a snapshot that already carries a figure', () => {
    const result = backfillComparisonCosts(doc([legacy()]), costSources())
    expect(result.filled).toBe(0)
    expect(result.document.entries[0]).toEqual(legacy())
  })

  it('leaves a path unpriced when the system has no offer, never zero, and records why', () => {
    const result = backfillComparisonCosts(doc([entry()]), costSources({ rentedOffers: [], purchasedServers: [] }))
    const stored = result.document.entries[0]
    expect(result.filled).toBe(0)
    expect(result.recorded).toBe(1)
    expect(stored.figures.cloudMonthlyUsd).toBeNull()
    expect(stored.figures.selfHostedMonthlyUsd).toBeNull()
    expect(stored.costBasis?.rented).toMatchObject({ status: 'unavailable', reason: 'no-offer' })
    expect(stored.costBasis?.owned).toMatchObject({ status: 'unavailable', reason: 'no-offer' })
  })

  it('records the reason once: a recorded entry is returned as it is and stays eligible for pricing', () => {
    const none = costSources({ rentedOffers: [], purchasedServers: [] })
    const first = backfillComparisonCosts(doc([entry()]), none)
    const again = backfillComparisonCosts(first.document, none)
    expect(again.document).toBe(first.document)
    expect(again.recorded).toBe(0)
    expect(missingCost(first.document.entries[0])).toBe(true)

    const later = backfillComparisonCosts(first.document, costSources())
    expect(later.filled).toBe(1)
    expect(later.document.entries[0].figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(later.document.entries[0].costBasis?.rented).toMatchObject({ status: 'priced' })
  })

  it('prices one path when only that path has an offer', () => {
    const result = backfillComparisonCosts(doc([entry()]), costSources({ purchasedServers: [] }))
    expect(result.filled).toBe(1)
    expect(result.document.entries[0].figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(result.document.entries[0].figures.selfHostedMonthlyUsd).toBeNull()
    expect(result.document.entries[0].costBasis?.owned).toMatchObject({ status: 'unavailable', reason: 'no-offer' })
  })

  it('does not price a purchase for a GPU whose power is unknown', () => {
    const result = backfillComparisonCosts(doc([entry()]), costSources({ tdpBySystem: new Map() }))
    expect(result.document.entries[0].figures.selfHostedMonthlyUsd).toBeNull()
    expect(result.document.entries[0].costBasis?.owned).toMatchObject({ status: 'unavailable', reason: 'power-unknown' })
  })

  it('returns the same document object when nothing changed', () => {
    const document = doc([legacy()])
    expect(backfillComparisonCosts(document, costSources()).document).toBe(document)
  })

  it('skips an entry whose GPU total cannot be a deployment', () => {
    const odd = entry({ figures: { ...entry().figures, gpus: 2.5 } })
    expect(backfillComparisonCosts(doc([odd]), costSources()).filled).toBe(0)
  })
})

describe('recomputeLegacyCosts', () => {
  it('replaces all four legacy figures together and records the basis', () => {
    const result = recomputeLegacyCosts(doc([legacy()]), costSources())
    const next = result.document.entries[0]
    expect(result.recomputed).toBe(1)
    expect(next.figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(next.figures.cloudFiveYearUsd).toBe(40 * 730 * 60)
    expect(next.figures.selfHostedMonthlyUsd).not.toBe(legacy().figures.selfHostedMonthlyUsd)
    expect(next.costBasis?.method).toBe('whole-units')
    expect(isLegacyCost(next)).toBe(false)
  })

  it('turns a path with no offer into unavailable rather than keeping the old figure', () => {
    const result = recomputeLegacyCosts(doc([legacy()]), costSources({ purchasedServers: [] }))
    const next = result.document.entries[0]
    expect(next.figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(next.figures.selfHostedMonthlyUsd).toBeNull()
    expect(next.figures.selfHostedFiveYearUsd).toBeNull()
  })

  it('leaves entries that already have a basis, and unpriced ones, alone', () => {
    const priced = { ...legacy('priced'), costBasis: costingFor('h200_sxm', 8, 1).basis }
    const document = doc([priced, entry({ id: 'unpriced' })])
    const result = recomputeLegacyCosts(document, costSources())
    expect(result.recomputed).toBe(0)
    expect(result.document).toBe(document)
  })
})

describe('merging into the set in storage', () => {
  it('copies figures and basis only onto entries that are still unpriced', () => {
    const filled = backfillComparisonCosts(doc([entry({ id: 'a' }), entry({ id: 'b' })]), costSources()).document
    const current = doc([
      entry({ id: 'a' }),
      { ...legacy('b') },
      entry({ id: 'added-by-another-tab' }),
    ])
    const merged = mergeCostFigures(current, filled)
    expect(merged.entries.map(item => item.id)).toEqual(['a', 'b', 'added-by-another-tab'])
    expect(merged.entries[0].figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(merged.entries[0].costBasis).not.toBeNull()
    expect(merged.entries[1]).toEqual(legacy('b'))
    expect(merged.entries[2].figures.cloudMonthlyUsd).toBeNull()
  })

  it('copies only the reason onto an unpriced entry that has none, and leaves a recorded one alone', () => {
    const none = backfillComparisonCosts(doc([entry()]), costSources({ rentedOffers: [], purchasedServers: [] }))
    const merged = mergeCostFigures(doc([entry()]), none.document)
    expect(merged.entries[0].figures.cloudMonthlyUsd).toBeNull()
    expect(merged.entries[0].costBasis).toEqual(none.document.entries[0].costBasis)
    expect(mergeCostFigures(merged, none.document)).toBe(merged)
  })

  it('does not restore an entry another tab removed', () => {
    const filled = backfillComparisonCosts(doc([entry({ id: 'a' })]), costSources()).document
    expect(mergeCostFigures(doc([]), filled).entries).toEqual([])
  })

  it('returns the stored document when nothing needed completing', () => {
    const current = doc([legacy()])
    expect(mergeCostFigures(current, doc([legacy()]))).toBe(current)
  })

  it('replaces only legacy entries with their repriced versions', () => {
    const repriced = recomputeLegacyCosts(doc([legacy('a'), legacy('b')]), costSources()).document
    const alreadyPriced = { ...legacy('b'), costBasis: costingFor('h200_sxm', 8, 1).basis }
    const merged = mergeRecomputedCosts(doc([legacy('a'), alreadyPriced]), repriced)
    expect(merged.entries[0].costBasis?.method).toBe('whole-units')
    expect(merged.entries[0].figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(merged.entries[1]).toBe(alreadyPriced)
  })
})
