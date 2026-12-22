// @vitest-environment happy-dom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CostOption } from '@/lib/hybrid-savings/calc'
import { buildHybridSavedEntry, HYBRID_SAVED_STORAGE_KEY, loadHybridSaved, upsertHybridSaved, type HybridSaveInput } from '@/lib/hybrid-savings/saved'
import { HybridSavedResults } from './HybridSavedResults'

const options = [
  { key: 'hosted', monthlyCost: 1000, costPerMillionOutputTokens: 6.67, candidate: null, deployment: null },
  { key: 'rented', monthlyCost: 600.5, costPerMillionOutputTokens: 4, deployment: { wholeUnits: 2, billedGpus: 8, planningCapacityUsedPct: 63.2, billableInstanceHours: 730 },
    candidate: { systemId: 'h200_sxm', label: 'NVIDIA H200', cloudProvider: 'aws', cloudInstanceName: 'p5e', cloudPriceCollectionKind: 'automated', cloudPriceStale: true } },
  { key: 'owned', monthlyCost: 900, costPerMillionOutputTokens: 6, deployment: { wholeUnits: 1, billedGpus: 8, planningCapacityUsedPct: null, billableInstanceHours: null },
    candidate: { systemId: 'h200_sxm', label: 'NVIDIA H200', purchasePriceSource: 'Vendor quote', purchasePriceCollectionKind: 'curated', purchasePriceIndicative: true, purchasePriceStale: false } },
] as unknown as CostOption[]

function input(over: Partial<HybridSaveInput> = {}): HybridSaveInput {
  return {
    id: 'a', savedAt: '2026-12-22T10:00:00.000Z', link: '/hybrid-savings?v=1&model=Qwen%2FQwen3-32B',
    model: 'Qwen/Qwen3-32B', hostedModel: 'Qwen/Qwen3-32B', hostedOffer: 'OpenRouter', simulator: 'aisim', backend: 'vllm', backendVersion: null,
    workload: { monthlyInputTokens: 2.4e9, monthlyOutputTokens: 1.5e8, averageInputTokens: 2048, averageOutputTokens: 128,
      activeHoursPerMonth: 730, peakToAverage: 1, peakRequestsPerSecond: 0.45, prefixTokens: 0, targetTtftMs: 1000, targetTpotMs: 30, targetConcurrency: 1 },
    costView: 'fully-loaded', billingMode: 'scale-to-zero', analysisMonths: 36, planningCapacityUsePct: 70,
    hardware: { chosen: false, systems: [] },
    counts: { evaluated: 3, sized: 3, sizedAndPriced: 3, sizedUnpriced: 0, failed: 0, notFinished: 0 },
    pricesStale: false, options, lowest: 'rented', ...over,
  }
}

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const data = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) }, clear: () => data.clear(),
  } })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove() })
const render = async () => act(async () => root.render(<HybridSavedResults />))
const save = (over?: Partial<HybridSaveInput>) => upsertHybridSaved(buildHybridSavedEntry(input(over)))

describe('HybridSavedResults', () => {
  it('shows nothing when no Hybrid comparison was saved', async () => {
    await render()
    expect(host.textContent).toBe('')
  })

  it('shows each saved comparison with its costs, deployment, price status and the link that reopens it', async () => {
    save(); await render()
    const entry = host.querySelector('article')!
    expect(entry.textContent).toContain('Qwen3-32B · 2.55B tokens/month')
    expect(entry.textContent).toContain('$600.50')
    expect(entry.textContent).toContain('NVIDIA H200 · 2 instances · 8 billed GPUs · aws · p5e')
    expect(entry.textContent).toContain('NVIDIA H200 · 1 server · 8 installed GPUs · Vendor quote')
    expect(entry.textContent).toContain('Automatically collected · stale')
    expect(entry.textContent).toContain('Curated estimate · indicative')
    expect(entry.textContent).toContain('Full TCO over 36 months')
    expect(entry.textContent).toContain('Lowest estimated cost')
    expect(host.querySelector('a[href="/hybrid-savings?v=1&model=Qwen%2FQwen3-32B"]')!.textContent).toBe('Open this scenario')
  })

  it('offers Size and deploy for the cheaper self-managed option, at the saved workload', async () => {
    save(); await render()
    const link = [...host.querySelectorAll<HTMLAnchorElement>('a')].find(a => a.textContent?.startsWith('Size and deploy'))!
    expect(link.textContent).toBe('Size and deploy NVIDIA H200 in Recommend sizing')
    const params = new URL(link.getAttribute('href')!, 'http://x').searchParams
    expect(params.get('goal')).toBe('demand')
    expect(params.get('system')).toBe('h200_sxm')
    expect(params.get('demandRate')).toBe('0.45')
  })

  it('says when the evaluation was incomplete or prices were stale, so a saved figure is not over-read', async () => {
    save({ counts: { evaluated: 3, sized: 2, sizedAndPriced: 2, sizedUnpriced: 0, failed: 1, notFinished: 0 }, pricesStale: true }); await render()
    expect(host.textContent).toContain('Incomplete evaluation: the cheapest option may not be among those evaluated.')
    expect(host.textContent).toContain('Some prices were stale when this was saved.')
    expect(host.textContent).toContain('1 could not be sized')
  })

  it('says nothing is incomplete when it was complete', async () => {
    save(); await render()
    expect(host.textContent).not.toContain('Incomplete evaluation')
    expect(host.textContent).not.toContain('stale when this was saved')
  })

  it('notes that a different hosted model may differ in quality', async () => {
    save({ hostedModel: 'openai/gpt-5' }); await render()
    expect(host.textContent).toContain('quality and capability may differ')
  })

  it('removes one comparison, and clears all', async () => {
    save(); save({ id: 'b', link: '/hybrid-savings?other' }); await render()
    expect(host.querySelectorAll('article')).toHaveLength(2)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Remove "]')!.click())
    expect(host.querySelectorAll('article')).toHaveLength(1)
    expect(loadHybridSaved().document.entries).toHaveLength(1)
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Clear all')!.click())
    expect(loadHybridSaved().document.entries).toHaveLength(0)
    expect(host.textContent).toContain('Hybrid comparisons cleared.')
  })

  it('reports saved data it cannot read instead of hiding it', async () => {
    window.localStorage.setItem(HYBRID_SAVED_STORAGE_KEY, '{broken')
    await render()
    expect(host.textContent).toContain('Saved Hybrid comparisons could not be read')
    expect(window.localStorage.getItem(HYBRID_SAVED_STORAGE_KEY)).toBe('{broken')
  })
})
