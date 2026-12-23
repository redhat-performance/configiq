import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FrontierModel } from '@/lib/api/hosted-models'
import { FRONTIER_MODELS } from '@/lib/pricing/frontier-models'
import { knownToBoth, selectCuratedOffers, type SelectionInput } from './select'

const offer = (id: string, extra: Partial<FrontierModel> = {}): FrontierModel => ({
  id, name: id, provider: 'Provider', tier: 'balanced', price_per_m_input: 1, price_per_m_output: 2,
  context_window: 8192, source: 'openrouter', ...extra,
} as FrontierModel)

const input = (over: Partial<SelectionInput> = {}): SelectionInput => ({
  tested: {}, simulators: { aisim: [], blis: [] }, baselines: [], offers: [], ...over,
})

describe('knownToBoth', () => {
  it('is the models every simulator can size', () => {
    expect(knownToBoth({ aisim: ['a', 'b', 'c'], blis: ['c', 'b', 'd'] })).toEqual(['b', 'c'])
  })
  it('is empty with no simulators, rather than everything', () => {
    expect(knownToBoth({})).toEqual([])
  })
  it('needs all of three simulators, not any', () => {
    expect(knownToBoth({ a: ['x', 'y'], b: ['x', 'y'], c: ['y'] })).toEqual(['y'])
  })
})

describe('selectCuratedOffers', () => {
  const owned = offer('acme/model-7b', { hugging_face_id: 'acme/Model-7B' })

  it('selects the offer for a tested model and says why', () => {
    const result = selectCuratedOffers(input({ tested: { 'acme/Model-7B': 'approvedModels' }, offers: [owned] }))
    expect(result.selected).toEqual([{ id: 'acme/model-7b', reasons: ['tested'], models: ['acme/Model-7B'] }])
    expect(result.uncovered).toEqual([])
  })

  it('selects the offer for a model both simulators know, but not one only one knows', () => {
    const other = offer('acme/other', { hugging_face_id: 'acme/Other' })
    const result = selectCuratedOffers(input({
      simulators: { aisim: ['acme/Model-7B', 'acme/Other'], blis: ['acme/Model-7B'] }, offers: [owned, other],
    }))
    expect(result.selected.map(s => s.id)).toEqual(['acme/model-7b'])
    expect(result.selected[0].reasons).toEqual(['known'])
    expect(result.uncovered).toEqual([])
  })

  it('merges the reasons when one offer serves a tested and a known model', () => {
    const result = selectCuratedOffers(input({
      tested: { 'acme/Model-7B': 'approvedModels' }, simulators: { aisim: ['acme/Model-7B'], blis: ['acme/Model-7B'] }, offers: [owned],
    }))
    expect(result.selected[0].reasons).toEqual(['known', 'tested'])
  })

  it('reports a model with no hosted offer instead of dropping it', () => {
    const result = selectCuratedOffers(input({ tested: { 'acme/Missing-1B': 'approvedModels' }, offers: [owned] }))
    expect(result.selected).toEqual([])
    expect(result.uncovered).toEqual([{ model: 'acme/Missing-1B', reasons: ['tested'] }])
  })

  it('never selects an offer the Hybrid page would reject, so the snapshot holds only usable prices', () => {
    const batch = offer('acme/model-7b:batch', { hugging_face_id: 'acme/Model-7B' })
    const unsupported = offer('acme/model-7b', { hugging_face_id: 'acme/Model-7B',
      billing: { currency: 'USD', request_price: 0, overrides: [], unsupported: ['Separately priced reasoning tokens'] } })
    const result = selectCuratedOffers(input({ tested: { 'acme/Model-7B': 'approvedModels' }, offers: [batch, unsupported] }))
    expect(result.selected).toEqual([])
    expect(result.uncovered).toHaveLength(1)
  })

  it('matches a serving-format variant to the checkpoint offer the page would use', () => {
    const base = offer('deepseek/deepseek-v4-pro', { hugging_face_id: 'deepseek-ai/DeepSeek-V4-Pro' })
    const result = selectCuratedOffers(input({ tested: { 'nvidia/DeepSeek-V4-Pro-NVFP4': 'approvedModels' }, offers: [base] }))
    expect(result.selected[0]).toMatchObject({ id: 'deepseek/deepseek-v4-pro', models: ['nvidia/DeepSeek-V4-Pro-NVFP4'] })
  })

  it('does not substitute a distilled or different checkpoint', () => {
    const distill = offer('deepseek/deepseek-r1-distill-qwen-8b', { hugging_face_id: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-8B' })
    const result = selectCuratedOffers(input({ tested: { 'Qwen/Qwen3-8B': 'approvedModels' }, offers: [distill] }))
    expect(result.selected).toEqual([])
  })

  it('adds the application baselines by provider and id, and reports one the feed lacks', () => {
    const result = selectCuratedOffers(input({
      baselines: [{ provider: 'Anthropic', id: 'claude-x' }, { provider: 'Google', id: 'gemini-gone' }],
      offers: [offer('anthropic/claude-x')],
    }))
    expect(result.selected).toEqual([{ id: 'anthropic/claude-x', reasons: ['baseline'], models: ['claude-x'] }])
    expect(result.uncovered).toEqual([{ model: 'Google/gemini-gone', reasons: ['baseline'] }])
  })

  it('is deterministic in order', () => {
    const a = offer('b/two', { hugging_face_id: 'b/Two' }); const b = offer('a/one', { hugging_face_id: 'a/One' })
    const result = selectCuratedOffers(input({ tested: { 'b/Two': 'x', 'a/One': 'x' }, offers: [a, b] }))
    expect(result.selected.map(s => s.id)).toEqual(['a/one', 'b/two'])
  })
})

describe('the committed selection', () => {
  const root = process.cwd()
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
  const selection = read('services/aicostings/data/model-catalogue-selection.json') as {
    knownToBoth: string[], selected: { id: string, models: string[] }[], uncovered: { model: string }[],
    inputs: { tested: Record<string, string> },
  }
  const simulators = read('scripts/curated-hosted-models/simulator-models.json') as {
    simulators: Record<string, { models: string[] }>
  }
  const config = read('public/config.json') as { approvedModels: string[], huggingFaceModels: string[] }

  it('knows exactly the models both recorded simulator catalogues list', () => {
    expect(selection.knownToBoth).toEqual(knownToBoth(
      Object.fromEntries(Object.entries(simulators.simulators).map(([id, s]) => [id, s.models]))))
  })

  it('prices every tested model', () => {
    const priced = new Set(selection.selected.flatMap(s => s.models))
    for (const model of [...config.approvedModels, ...config.huggingFaceModels]) expect(priced.has(model), model).toBe(true)
  })

  it('accounts for every model both simulators know', () => {
    const covered = new Set([...selection.selected.flatMap(s => s.models), ...selection.uncovered.map(u => u.model)])
    for (const model of selection.knownToBoth) expect(covered.has(model), model).toBe(true)
  })

  it('accounts for every comparison baseline the application names', () => {
    const covered = new Set([...selection.selected.flatMap(s => s.models), ...selection.uncovered.map(u => u.model.split('/').pop())])
    for (const model of FRONTIER_MODELS) expect(covered.has(model.id), model.id).toBe(true)
  })
})
