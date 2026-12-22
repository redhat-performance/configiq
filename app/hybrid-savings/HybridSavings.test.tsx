// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HybridSavings from './HybridSavings'
import HybridSavingsPage from './page'
import { useSettings } from '@/contexts/SettingsContext'
import { useCostings } from '@/lib/hooks/useCostings'
import { useInfrastructureOffers } from '@/lib/hooks/useInfrastructureOffers'
import { TEST_OFFERS, rentalOffer, serverOffer } from '@/lib/hybrid-savings/__fixtures__/offers'
import { loadHybridSaved } from '@/lib/hybrid-savings/saved'
import type { CostPoint } from '@/lib/hybrid-savings/calc'
import type { FixedDeploymentSample } from '@/lib/hybrid-savings/fixed-deployment'
import { readRecommendStream } from '@/lib/api/recommend-stream'
import { fetchModelConfig, type FetchResult } from '@/lib/huggingface/fetch-config'
import type { RecommendResponse } from '@/lib/api/recommend'
import { useCatalog, type GpuOption } from '@/lib/hooks/useCatalog'
import { DEFAULT_WORKLOAD } from '@/lib/workload-presets'
import appConfig from '@/public/config.json'
import { CostAssumptionsProvider, COST_ASSUMPTIONS_STORAGE_KEY } from '@/contexts/CostAssumptionsContext'
import CostAssumptionsEditor from '@/app/sources/CostAssumptionsEditor'

vi.mock('@/contexts/SettingsContext', () => ({ useSettings: vi.fn() }))
// The page reads its shared-view link through `useSearchParams`. Tests mount it
// directly, so supply the current window search rather than the app router.
const navigation = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('@/lib/hooks/useCostings', () => ({ useCostings: vi.fn() }))
vi.mock('@/lib/hooks/useInfrastructureOffers', () => ({ useInfrastructureOffers: vi.fn() }))
vi.mock('@/lib/api/recommend-stream', () => ({
  readRecommendStream: vi.fn(),
  RecommendStreamError: class RecommendStreamError extends Error {},
}))
vi.mock('@/lib/huggingface/fetch-config', () => ({ fetchModelConfig: vi.fn() }))
vi.mock('@/lib/app-config', () => ({ getAppConfig: () => appConfig }))
vi.mock('next/dynamic', () => ({ default: () => (props: { points?: unknown; samples?: unknown; path?: unknown; currentCapacityUsedPct?: unknown; hostedModelLabel?: string; infrastructureModelLabel?: string }) => (
  <div data-testid="chart" data-points={JSON.stringify(props.points)} data-samples={JSON.stringify(props.samples)}>
    Comparison chart {props.hostedModelLabel} {props.infrastructureModelLabel} {JSON.stringify(props.points)}{JSON.stringify(props.samples)}path={String(props.path)}current={String(props.currentCapacityUsedPct)}
  </div>
) }))
vi.mock('@/lib/hooks/useCatalog', () => ({ useCatalog: vi.fn() }))
vi.mock('@/lib/hooks/useTestedModels', () => ({
  useTestedModels: () => ({
    pairs: [],
    modelIds: ['tested/model', 'tested/other'],
    validatedModelIds: ['tested/model', 'tested/other'],
    measuredModelIds: ['tested/model', 'tested/other'],
    approvedModels: ['tested/model', 'tested/other'],
    modelStatus: () => 'validated',
    gate: null,
    schemaVersion: 2,
    isLoading: false,
    isAvailable: true,
  }),
}))

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
// Deliberately not a SemVer release: the UI renders whatever version the
// catalog reports, and a plausible pin here would look like a real one.
const BLIS_FIXTURE_VERSION = 'test-blis-version'
const models = ['first', 'second', 'third', 'fourth'].map((provider, index) => ({
  id: 'Qwen/Qwen3-8B', name: 'Qwen3-8B', provider, tier: 'fast' as const,
  price_per_m_input: 0.1 * (index + 1), price_per_m_output: 0.2 * (index + 1),
  context_window: null, updated_at: null,
}))
const sizing = {
  status: 'completed', simulator: 'aisim', recommendation: { gpusPerReplica: 1, replicasNeeded: 1 },
  throughput: { tokensPerSecond: 1000 }, performance: { ttftLatencyMs: 100, tpotMs: 20 },
} as RecommendResponse
beforeEach(async () => {
  window.history.replaceState({}, '', '/hybrid-savings')
  navigation.search = window.location.search
  // Node 26 does not provide localStorage; keep the real in-memory behaviour
  // so tests that persist assumptions still exercise it.
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)) },
    removeItem: (key: string) => { store.delete(key) },
    clear: () => { store.clear() },
  })
  localStorage.clear()
  vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false })
  vi.mocked(fetchModelConfig).mockReset()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.mocked(useCatalog).mockReturnValue({
    gpuOptions: [{ systemId: 'l40s', label: 'NVIDIA L40S', tdpWatts: 350 } as GpuOption],
    modelOptions: ['Qwen/Qwen3-8B', 'unpriced/model'],
    modelSpecs: new Map(), backendOptions: [], networkOptions: [], simulatorSupport: {}, objectives: [], timeoutSeconds: 180,
    simulators: [{ id: 'aisim', label: 'AISim', description: null, version: null, revision: null, default: true }],
    isLoading: false, error: null,
  })
  vi.mocked(useSettings).mockReturnValue({
    hydrated: true, defaultModel: 'Qwen/Qwen3-8B', defaultSystem: 'l40s',
    hfToken: '', backendVersion: '', inferenceBackend: 'vllm', simulator: 'aisim',
    costingsEnabled: true, preferredCloudProvider: null, pricingSource: 'merged',
    deploymentEnabled: false, deploymentTarget: null, defaultDeploymentTarget: null,
    setDefaultModel: vi.fn(), setDefaultSystem: vi.fn(), setHfToken: vi.fn(), setInferenceBackend: vi.fn(), setSimulator: vi.fn(),
    setBackendVersion: vi.fn(), setCostingsEnabled: vi.fn(), setDeploymentEnabled: vi.fn(), setDeploymentTarget: vi.fn(), setPreferredCloudProvider: vi.fn(),
    setPricingSource: vi.fn(),
    applyViewForSession: vi.fn(),
  })
  vi.mocked(useCostings).mockReturnValue({
    models, health: null, modelsUpdatedAt: null, modelsStale: false,
    isLoading: false, error: null, gpuCloudRates: new Map(), gpuHardwareCosts: new Map(),
  })
  vi.mocked(readRecommendStream).mockResolvedValue(sizing)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()))
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); window.history.replaceState({}, '', '/hybrid-savings'); vi.unstubAllGlobals(); vi.useRealTimers() })
async function render() { await act(async () => root.render(<CostAssumptionsProvider><HybridSavings /></CostAssumptionsProvider>)) }
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find(element => element.textContent === text)!
  expect(button).toBeTruthy()
  await act(async () => button.click())
}
async function select(id: string, value: string) {
  const field = host.querySelector<HTMLSelectElement>('#' + id)!
  await act(async () => { field.value = value; field.dispatchEvent(new Event('change', { bubbles: true })) })
}
async function comboOptions(id: string) {
  await act(async () => host.querySelector<HTMLInputElement>('#' + id)!.click())
  return [...document.querySelectorAll<HTMLElement>(`[id^="${id}-opt-"]`)]
}
async function chooseComboOption(id: string, match: number | string) {
  const options = await comboOptions(id)
  const option = typeof match === 'number' ? options[match] : options.find(item => item.textContent?.includes(match))!
  expect(option).toBeTruthy()
  await act(async () => option.click())
}
async function editNumber(id: string, value: string) {
  const field = document.querySelector<HTMLInputElement>('#' + id)!
  await act(async () => {
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => field.blur())
}
async function chooseApiModel(label: string) {
  const input = host.querySelector<HTMLInputElement>('#hybrid-api-model')!
  expect(input).toBeTruthy()
  await act(async () => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, label)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const option = [...document.querySelectorAll<HTMLElement>('[id^="hybrid-api-model-opt-"]')].find(element => element.textContent === label)!
  expect(option).toBeTruthy()
  await act(async () => option.click())
}

const frontierOffer = {
  id: 'openai/gpt-5', name: 'openai/gpt-5', provider: 'OpenAI', tier: 'balanced' as const,
  price_per_m_input: 1.25, price_per_m_output: 10, context_window: 128000,
  updated_at: '2026-10-05T04:00:00Z', source: 'openrouter' as const,
}

describe('Hybrid model configuration readiness', () => {
  const testedModel = 'tested/model'
  const config = { model_type: 'qwen3', hidden_size: 4096 }
  function calculateButton() {
    return [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Calculate')!
  }
  async function chooseModel(id: string) {
    const input = host.querySelector<HTMLInputElement>('#hybrid-model')!
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, id)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(useCostings).mockReturnValue({
      ...vi.mocked(useCostings)(true),
      models: [...models, ...[testedModel, 'tested/other'].map(id => ({ ...models[0], id, name: id }))],
    })
  })
  it('waits through debounce and fetching, then sends the selected Tested model configuration', async () => {
    let complete!: (result: FetchResult) => void
    vi.mocked(fetchModelConfig).mockReturnValue(new Promise(resolve => { complete = resolve }))
    await render(); await chooseModel(testedModel)
    expect(calculateButton().disabled).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(fetchModelConfig).toHaveBeenLastCalledWith(testedModel, '')
    expect(calculateButton().disabled).toBe(true)
    await act(async () => complete({ success: true, config, source: 'huggingface' }))
    expect(calculateButton().disabled).toBe(false)
    await click('Calculate')
    const request = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)
    expect(request.model_path).toBe(testedModel)
    expect(request.model_config).toEqual(config)
  })
  it('keeps calculation disabled when a Tested model configuration lookup fails', async () => {
    vi.mocked(fetchModelConfig).mockResolvedValue({ success: false, error: 'Access denied', source: 'huggingface' })
    await render(); await chooseModel(testedModel)
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(host.textContent).toContain('Access denied')
    expect(calculateButton().disabled).toBe(true)
  })
  it('does not reuse a previous model configuration when another Tested model is selected', async () => {
    vi.mocked(fetchModelConfig).mockResolvedValue({ success: true, config, source: 'huggingface' })
    await render(); await chooseModel(testedModel)
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(calculateButton().disabled).toBe(false)
    await chooseModel('tested/other')
    expect(calculateButton().disabled).toBe(true)
  })
})

describe('Hybrid page composition', () => {
  it('uses the resolved long-context tariff and request fees in the existing results', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [{ ...models[0],
      billing: { currency: 'USD', request_price: 0.01, overrides: [
        { min_prompt_tokens: 2_048, input_per_million: 3, output_per_million: 4 },
      ], unsupported: [] },
    }] })
    await render(); await click('Calculate')
    expect(host.textContent).toContain('Token rates / 1M$0.1 input · $0.2 output · standard uncached text + $0.01/request')
    const original = host.querySelector('[class*="costValue"]')!.textContent
    await click('Adjust')
    await editNumber('hybrid-average-input', '2049')
    await click('Calculate')
    expect(host.textContent).toContain('Token rates / 1M$3 input · $4 output · standard uncached text + $0.01/request')
    expect(host.querySelector('[class*="costValue"]')!.textContent).not.toBe(original)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="View Hosted API cost breakdown"]')!.click())
    expect(host.textContent).toContain('API request fees')
  })
  it('requests only hosted pricing and ignores legacy infrastructure health in its comparison', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), health: {
      status: 'ok', version: 'test', sources: {
        'models.openrouter': { last_success: null, stale: false, last_error: null },
        'hardware_costs': { last_success: null, stale: true, last_error: { at: 'now', message: 'Old seed data' } },
        'cloud.aws': { last_success: null, stale: true, last_error: { at: 'now', message: 'Legacy rates' } },
      },
    } })
    await render()
    expect(useCostings).toHaveBeenCalledWith(true, 'merged', 'models')
    expect(host.textContent).not.toContain('Some pricing inputs are stale')
    await click('Data and assumptions')
    const prices = host.querySelector('[aria-labelledby="hybrid-pricing-details-heading"]')!
    expect(prices.textContent).toContain('Tracked hosted sources1')
    expect(prices.textContent).toContain('Refresh failuresNone reported')
  })

  it('refreshes API prices in cards and chart without re-sizing or resetting a valid hardware choice', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    await chooseComboOption('hybrid-rented-configuration', 'EC2 g6e.xlarge')
    const choice = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value
    const chart = host.querySelector('[data-testid="chart"]')!.textContent
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      rented: TEST_OFFERS.rented.map(offer => ({ ...offer, hourlyCost: offer.hourlyCost * 2 })) })
    await render()
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toBe(choice)
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toBe(chart)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('keeps hosted comparison usable if the offers endpoint is unavailable, without local price fallback', async () => {
    vi.mocked(useInfrastructureOffers).mockReturnValue({ rented: [], purchased: [], sources: {}, rejectedRecords: 0,
      isLoading: false, error: 'Complete-offers API upgrade required', stale: false })
    await render(); await click('Calculate')
    expect(host.textContent).toContain('Complete-offers API upgrade required')
    expect([...host.querySelectorAll('[role="status"]')].filter(node => node.textContent === 'Hardware pricing is unavailable. Check Cost sources.')).toHaveLength(2)
    expect(host.querySelector('#hybrid-hosted-provider')).not.toBeNull()
    expect(host.querySelector('#hybrid-rented-configuration')).toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).toBeNull()
  })

  it('preserves a rental choice across curated-to-collected ID changes and refreshes purchase prices without sizing', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    await chooseComboOption('hybrid-rented-configuration', 'EC2 g6e.xlarge')
    const choice = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value
    const chart = host.querySelector('[data-testid="chart"]')!.textContent
    const costs = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      rented: TEST_OFFERS.rented.map(offer => ({ ...offer, id: 'collected:' + offer.id, collectionKind: 'automated' as const })),
      purchased: TEST_OFFERS.purchased.map(offer => ({ ...offer, purchasePrice: offer.purchasePrice * 2, indicative: false })),
    })
    await render()
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toBe(choice)
    expect(host.textContent).not.toContain('no longer eligible')
    expect([...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)[2]).not.toBe(costs[2])
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toBe(chart)
    expect(host.textContent).not.toContain('Purchase ready · indicative price')
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('combines removed hardware notices, lets the user dismiss them and clears them after recalculation', async () => {
    await render(); await click('Calculate')
    await chooseComboOption('hybrid-rented-configuration', 'EC2 g6e.xlarge')
    await chooseComboOption('hybrid-owned-configuration', 1)
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      rented: TEST_OFFERS.rented.filter(offer => offer.id !== 'aws-g6e-xlarge'),
      purchased: TEST_OFFERS.purchased.slice(1),
    })
    await render()
    expect(host.textContent).toContain('selected rented offer and server configuration are no longer eligible')
    const close = host.querySelector<HTMLButtonElement>('button[aria-label="Close Hardware selection updated alert"]')
      ?? [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('aria-label')?.includes('Close'))!
    expect(close).toBeTruthy()
    await act(async () => close.click())
    expect(host.textContent).not.toContain('no longer eligible')
    await click('Calculate')
    expect(host.textContent).not.toContain('no longer eligible')
  })

  it.each([
    ['stale', 'Stale · check Cost sources'], ['unavailable', 'Some sources unavailable'],
    ['unconfigured', 'Some collectors unconfigured'],
  ] as const)('includes %s backend source state even when no individual offer is stale', async (state, message) => {
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      sources: { aws: { state, last_success: null, message: null } } })
    await render(); await click('Data and assumptions')
    expect(host.textContent).toContain(message)
    expect(host.textContent).not.toContain('Pricing freshnessNo stale feed reported')
  })

  it.each([true, false])('uses the selected simulator and version with per-system version metadata: %s', async perSystemVersions => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog,
      simulators: [
        { id: 'aisim', label: 'AISim', description: null, version: null, revision: null, default: true },
        { id: 'blis', label: 'BLIS', description: null, version: BLIS_FIXTURE_VERSION, revision: null, default: false },
      ],
      simulatorSupport: { blis: {
      id: 'blis', label: 'BLIS', available: true, version: BLIS_FIXTURE_VERSION, recommendSearch: 'single', modelsExhaustive: true,
      modelSpecs: new Map(), networks: [], defaultNetwork: null,
      systems: ['l40s'], models: ['Qwen/Qwen3-8B'], backends: [{
        id: 'vllm', aisimulateId: 'vllm', versions: ['0.11.0'], defaultVersion: '0.11.0',
        systems: perSystemVersions ? { l40s: ['0.11.0'] } : {}, systemDefaults: {}, versionSupport: {},
        memoryFraction: null, memoryFractionKind: 'of_free', runtimeField: null, disaggregationRequiresFabric: true,
        capacityOptions: { disaggregated: false },
      }],
      objectives: [],
    } } })
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), simulator: 'blis', backendVersion: '0.11.0' })
    vi.mocked(readRecommendStream).mockResolvedValue({ ...sizing, simulator: 'blis' } as RecommendResponse)
    await render(); await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({ simulator: 'blis', backend_version: '0.11.0', system: 'l40s', search_strategy: 'single' })
    expect(host.querySelector('[aria-label="Cost comparison"]')!.textContent).toContain('BLIS')
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), simulator: 'aisim', backendVersion: '' })
    await render()
    expect(host.textContent).toContain('Inputs changed')
    expect(host.querySelector('#hybrid-rented-configuration')).toBeNull()
    expect(host.querySelector('[aria-label="Cost comparison"]')).toBeNull()
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), simulator: 'blis', inferenceBackend: 'tensorrt-llm' })
    await render()
    expect(host.textContent).toContain('Selected backend unavailable')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Calculate')!.disabled).toBe(true)
  })

  it('explains a removed offer and keeps other comparison paths working', async () => {
    await render(); await click('Calculate')
    await chooseComboOption('hybrid-rented-configuration', 'EC2 g6e.xlarge')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      rented: TEST_OFFERS.rented.filter(offer => offer.id !== 'aws-g6e-xlarge') })
    await render()
    expect(host.textContent).toContain('selected rented offer is no longer eligible')
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toContain('Automatic')
    expect(host.querySelector('#hybrid-owned-configuration')).not.toBeNull()
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
    await click('Calculate')
    expect(host.textContent).not.toContain('no longer eligible')
  })

  it.each([
    ['Qwen/Qwen3-Coder-480B-A35B-Instruct', 'qwen/qwen3-coder'],
    ['deepseek-ai/DeepSeek-V3', 'deepseek/deepseek-chat'],
  ])('keeps canonical pricing and provider selection connected to cards and chart for %s', async (checkpoint, id) => {
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), defaultModel: checkpoint })
    vi.mocked(useCatalog).mockReturnValue({ ...vi.mocked(useCatalog)(), modelOptions: [checkpoint] })
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [
      { ...models[0], id, name: 'Different display name', source: 'openrouter', hugging_face_id: checkpoint },
      { ...models[1], id: `provider/${checkpoint}`, name: checkpoint },
      { ...models[0], id: checkpoint, price_per_m_input: 0.001, hugging_face_id: 'other/checkpoint' },
    ] })
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const chart = host.querySelector('[data-testid="chart"]')!
    const beforeChart = chart.textContent
    const beforeCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    expect(host.querySelector<HTMLInputElement>('#hybrid-api-model')!.value).toBe(checkpoint)
    expect(await comboOptions('hybrid-hosted-provider')).toHaveLength(2)
    await chooseComboOption('hybrid-hosted-provider', 1)
    const afterCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(afterCosts[0]).not.toBe(beforeCosts[0])
    expect(afterCosts.slice(1)).toEqual(beforeCosts.slice(1))
    expect(chart.textContent).not.toBe(beforeChart)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)
  })

  it('keeps the default API model label linked to the model selected above', async () => {
    await render(); await click('Calculate')
    expect(host.querySelector<HTMLInputElement>('#hybrid-api-model')!.value).toBe('Qwen/Qwen3-8B')
    const input = host.querySelector<HTMLInputElement>('#hybrid-model')!
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'unpriced/model')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await click('Calculate')
    expect(host.querySelector<HTMLInputElement>('#hybrid-api-model')!.value).toBe('unpriced/model')
  })

  it('does not remember a model replaced by the tested-only filter', async () => {
    vi.mocked(useSettings).mockReturnValue({
      ...vi.mocked(useSettings)(),
      defaultModel: 'unpriced/model',
    })
    vi.mocked(useCatalog).mockReturnValue({
      ...vi.mocked(useCatalog)(),
      modelOptions: ['tested/model', 'tested/other', 'unpriced/model'],
    })
    const setDefaultModel = vi.mocked(useSettings)().setDefaultModel

    await render()
    expect(setDefaultModel).not.toHaveBeenCalled()

    const testedOnly = host.querySelector<HTMLInputElement>('#hybrid-model-validated-only')!
    await act(async () => {
      testedOnly.click()
      await Promise.resolve()
    })
    expect(setDefaultModel).not.toHaveBeenCalled()

    await chooseComboOption('hybrid-model', 'tested/other')
    expect(setDefaultModel).toHaveBeenCalledWith('tested/other')
  })

  it('uses one API model dropdown and keeps the exact selected offer in Data and assumptions', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer] })
    await render(); await click('Calculate')
    const front = host.querySelector('[class*="costFront"]')!
    expect(front.querySelectorAll('#hybrid-api-model')).toHaveLength(1)
    expect(front.querySelector('#hybrid-api-model')!.getAttribute('aria-label')).toBe('API model')
    expect(front.querySelector<HTMLInputElement>('#hybrid-api-model')!.value).toBe('Qwen/Qwen3-8B')
    expect(front.textContent).not.toContain('Same as selected model')
    expect(front.textContent).not.toContain('Compare API model')
    expect(front.querySelectorAll('dt')).toHaveLength(0)
    expect(front.querySelector('label[for="hybrid-hosted-provider"]')!.textContent).toBe('Provider')
    await chooseApiModel('gpt-5')
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="View Hosted API cost breakdown"]')!.click())
    const back = host.querySelector('[class*="costBack"]')!
    expect(back.getAttribute('aria-hidden')).toBe('false')
    expect(back.textContent).toContain('$5,816.67')
    await click('Data and assumptions')
    const details = host.querySelector('#hybrid-calculation-details')!
    expect(details.textContent).toContain('Selected API modelopenai/gpt-5')
  })

  it('updates hosted costs, graph and model labels without changing or re-running GPU sizing', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer] })
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const originalCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const originalChart = host.querySelector('[data-testid="chart"]')!.textContent
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    await chooseApiModel('gpt-5')
    const costs = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(costs[0]).toContain('$38.78') // $5,816.67 monthly over 150M requested output tokens.
    expect([...host.querySelectorAll('[class*="costMonthlyValue"]')][0].textContent).toContain('$5,816.67')
    expect(costs.slice(1)).toEqual(originalCosts.slice(1))
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toBe(originalChart)
    expect(host.querySelector('[data-testid="chart"]')!.textContent).toContain('openai/gpt-5 Qwen/Qwen3-8B')
    expect(host.querySelector('#hybrid-hosted-provider')).toBeNull()
    expect(host.textContent).toContain('OpenRouter catalogue')
    expect(host.textContent).not.toContain('Equal input/output token volumes')
    expect(host.textContent).not.toContain('not equivalent model quality')
    expect(host.querySelector('[class*="costBack"]')!.getAttribute('aria-hidden')).toBe('true')
    await chooseApiModel('Qwen/Qwen3-8B')
    expect([...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)).toEqual(originalCosts)
    expect(host.querySelector('[data-testid="chart"]')!.textContent).toBe(originalChart)
  })

  it('allows a hosted alternative when the open-weight checkpoint has no API price', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [frontierOffer] })
    await render()
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Calculate')!.disabled).toBe(false)
    await click('Calculate'); await chooseApiModel('gpt-5')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(3)
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string).model_path).toBe('Qwen/Qwen3-8B')
  })

  it('keeps independent pricing-source offers selectable for the same API model', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer, { ...frontierOffer, source: 'litellm', price_per_m_input: 2 }] })
    await render(); await click('Calculate'); await chooseApiModel('gpt-5')
    const providers = await comboOptions('hybrid-hosted-provider')
    expect(providers).toHaveLength(2)
    expect(providers[0].textContent).toContain('OpenRouter')
    expect(providers[1].textContent).toContain('LiteLLM catalogue')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    const original = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    await chooseComboOption('hybrid-hosted-provider', 1)
    const revised = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(revised[0]).not.toBe(original[0])
    expect(revised.slice(1)).toEqual(original.slice(1))
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('reprices hosted cache on the selected offer only, validates counts, and resets on provider change', async () => {
    const cachedOffer = { ...models[0], billing: { currency: 'USD' as const, request_price: 0,
      input_cache_read_per_million: 0, input_cache_write_per_million: 0.15, overrides: [], unsupported: [] } }
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [cachedOffer, ...models.slice(1)] })
    await render(); await click('Calculate')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const reads = host.querySelector('#hybrid-hosted-cache-read')!
    const writes = host.querySelector('#hybrid-hosted-cache-write')!
    expect(reads.closest('[role="group"]')?.getAttribute('aria-labelledby')).toBe('hybrid-hosted-cache-title')
    expect(writes.closest('[role="group"]')).toBe(reads.closest('[role="group"]'))
    expect(reads.closest('.pf-v6-c-card')).toBe(writes.closest('.pf-v6-c-card'))
    expect(reads.closest('.pf-v6-c-card')!.querySelector('h3')?.textContent).toBe('Hosted API')
    const costs = () => [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const uncached = costs()
    const calls = vi.mocked(fetch).mock.calls.length
    await editNumber('hybrid-hosted-cache-read', '1000000000')
    await editNumber('hybrid-hosted-cache-write', '200000000')
    expect(costs()[0]).not.toBe(uncached[0])
    expect(host.textContent).toContain('Token rates / 1M$0.1 input · $0.2 output · standard uncached text')
    expect(costs().slice(1)).toEqual(uncached.slice(1))
    expect(host.querySelector<HTMLInputElement>('#hybrid-input-tokens')!.value).toBe('2,400,000,000')
    await editNumber('hybrid-hosted-cache-read', '2300000000')
    expect(host.textContent).toContain('Showing uncached estimate')
    expect(costs()).toEqual(uncached)
    await chooseComboOption('hybrid-hosted-provider', 1)
    expect(host.textContent).toContain('Cache counts were reset because the hosted offer changed.')
    expect(host.textContent).not.toContain('Showing uncached estimate')
    await chooseComboOption('hybrid-hosted-provider', 0)
    expect(document.querySelector<HTMLInputElement>('#hybrid-hosted-cache-read')!.value).toBe('0')
    expect(document.querySelector<HTMLInputElement>('#hybrid-hosted-cache-write')!.value).toBe('0')
    expect(costs()).toEqual(uncached)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(calls)
  })

  it('does not silently substitute a different model when a selected live price disappears', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer] })
    await render(); await click('Calculate'); await chooseApiModel('gpt-5')
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models })
    await render()
    expect(host.textContent).toContain('Hosted comparison unavailable')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(2)
    await chooseApiModel('Qwen/Qwen3-8B')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(3)
  })

  it('preserves a manually selected API model across open-weight model changes', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer] })
    await render(); await click('Calculate'); await chooseApiModel('gpt-5')
    const input = host.querySelector<HTMLInputElement>('#hybrid-model')!
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'unpriced/model')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(host.querySelector<HTMLInputElement>('#hybrid-model')!.value).toBe('unpriced/model')
    expect(host.textContent).not.toContain('Hosted comparison unavailable')
    // The independent API choice still exists; only self-managed sizing is stale.
    expect(host.textContent).toContain('Inputs changed')
  })

  it('flips all three cards independently without changing costs, chart or sizing, and keeps provider selection working', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const chart = host.querySelector('[data-testid="chart"]')!
    const originalChart = chart.textContent
    const costs = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    const titles = ['Hosted API', 'Rented GPU', 'Purchased hardware']
    for (const title of titles) {
      await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="View ${title} cost breakdown"]`)!.click())
    }
    expect([...host.querySelectorAll('[class*="costBack"]')].filter(element => element.getAttribute('aria-hidden') === 'false')).toHaveLength(3)
    expect([...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)).toEqual(costs)
    expect(chart.textContent).toBe(originalChart)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)
    for (const title of titles) {
      await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="Back to ${title} summary"]`)!.click())
    }
    await chooseComboOption('hybrid-hosted-provider', 1)
    expect([...host.querySelectorAll('[class*="costValue"]')][0].textContent).not.toBe(costs[0])
    expect(chart.textContent).not.toBe(originalChart)
    expect(host.querySelector('[class*="costBack"]')?.getAttribute('aria-hidden')).toBe('true')
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="View Hosted API cost breakdown"]')!.click())
    const period = [...host.querySelectorAll('[class*="costPeriod"]')][0].textContent!
    expect(host.querySelector('[class*="costBack"]')?.textContent).toContain(period.replace(' / month', ''))
  })

  it('reuses sizing results across demand-only edits, cost-view and card flips', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    const originalCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    // Monthly volumes, processing hours and peak demand rescale the existing
    // results; they are not performance inputs.
    await editNumber('hybrid-input-tokens', '1000000000')
    await editNumber('hybrid-output-tokens', '250000000')
    await click('Adjust')
    await editNumber('hybrid-active-hours', '200')
    await editNumber('hybrid-peak', '2')
    expect(host.textContent).not.toContain('Inputs changed')
    const rescaled = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(rescaled).toHaveLength(3)
    expect(rescaled[0]).not.toBe(originalCosts[0])
    expect(host.querySelector('#hybrid-chart-metric')).toBeNull()
    await select('hybrid-cost-view', 'marginal')
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="View Rented GPU cost breakdown"]')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Back to Rented GPU summary"]')!.click())
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  describe('self-hosted prompt caching suggestion', () => {
    const sentPrefix = () => JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string).prefix

    it('suggests a prefix from monthly cache reads and sends it only once applied', async () => {
      await render(); await click('Adjust')
      const defaultPrefix = DEFAULT_WORKLOAD.prefix ?? 0
      expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe(String(defaultPrefix))
      expect(host.querySelector('#hybrid-self-cache-reads')!.closest('[role="group"]')?.getAttribute('aria-labelledby'))
        .toBe('hybrid-self-cache-title')

      await editNumber('hybrid-self-cache-reads', '117187500')
      expect(host.textContent).toContain('Suggested: 100 cached tokens per request.')
      expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe(String(defaultPrefix))

      await click('Calculate')
      expect(sentPrefix()).toBe(defaultPrefix)

      await click('Use as cached prefix')
      expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe('100')
      expect(host.textContent).toContain('Suggested: 100 cached tokens per request. In use.')
      expect(host.textContent).toContain('Inputs changed')
      await click('Calculate')
      expect(sentPrefix()).toBe(100)
    })

    it('leaves the prefix alone when it already equals the suggestion', async () => {
      await render(); await click('Adjust')
      await editNumber('hybrid-prefix', '100')
      await editNumber('hybrid-self-cache-reads', '117187500')
      expect(host.textContent).toContain('In use.')
      expect([...host.querySelectorAll('button')].some(button => button.textContent === 'Use as cached prefix')).toBe(false)
    })

    it('says what is wrong with the cache reads and suggests nothing', async () => {
      await render(); await click('Adjust')
      await editNumber('hybrid-self-cache-reads', '2400000001')
      expect(host.querySelector('[role="alert"]')?.textContent)
        .toBe('Cache reads must be included in, and cannot exceed, monthly input tokens.')
      expect(host.textContent).not.toContain('Suggested:')
      expect([...host.querySelectorAll('button')].some(button => button.textContent === 'Use as cached prefix')).toBe(false)
      await click('Calculate')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('does not block sizing and does not touch the hosted price', async () => {
      await render(); await click('Adjust')
      const hosted = () => [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
      await click('Calculate')
      const before = hosted()
      await editNumber('hybrid-self-cache-reads', '117187500')
      await click('Use as cached prefix'); await click('Calculate')
      expect(hosted()[0]).toBe(before[0])
    })

    it('carries the reads in a shared view and still applies nothing until asked', async () => {
      window.history.replaceState({}, '', '/hybrid-savings?v=1&selfHostedCacheReadTokens=117187500')
      navigation.search = window.location.search
      await render(); await click('Adjust')
      expect(host.querySelector<HTMLInputElement>('#hybrid-self-cache-reads')!.value).toBe('117,187,500')
      expect(host.textContent).toContain('Suggested: 100 cached tokens per request.')
      // A link that states no prefix describes a cold request, so nothing is applied.
      expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe('0')
      expect(fetch).not.toHaveBeenCalled()
    })

    it('explains the average-versus-shared limitation in a popover, not below the input', async () => {
      await render(); await click('Adjust')
      expect(host.textContent).not.toContain('cold requests set the first-token latency')
      const help = host.querySelector<HTMLButtonElement>('button[aria-label="Help for Self-hosted prompt caching"]')!
      await act(async () => help.click())
      expect(document.body.textContent).toContain('The suggestion is an average.')
      expect(document.body.textContent).toContain('cold requests set the first-token latency')
    })
  })

  describe('workload consistency', () => {
    const text = () => host.textContent ?? ''
    const optionButton = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('[data-testid="workload-consistency"] button')].find(b => b.textContent?.startsWith(label))!
    const field = (id: string) => host.querySelector<HTMLInputElement>('#' + id)!.value
    // The example from the issue: 100M input at 2,000 tokens a request implies
    // 50,000 requests, 10M output at 100 tokens implies 100,000.
    const issueExample = async () => {
      await render(); await click('Default')
      await editNumber('hybrid-input-tokens', '100000000')
      await editNumber('hybrid-output-tokens', '10000000')
      await editNumber('hybrid-average-input', '2000')
      await editNumber('hybrid-average-output', '100')
    }

    it('says the totals and request sizes disagree, with both request counts and what each side uses', async () => {
      await issueExample()
      const panel = host.querySelector('[data-testid="workload-consistency"]')!
      expect(panel.textContent).toContain('Your monthly totals and average request sizes do not match.')
      expect(panel.textContent).toContain('50,000')
      expect(panel.textContent).toContain('100,000')
      expect(panel.textContent).toContain('Sizing uses the larger count, 100,000 requests a month (from the output side)')
      expect(panel.textContent).toContain('Hosted token charges use your monthly totals as entered')
      expect(panel.textContent).toContain('can still change which hosted tariff')
      expect(text()).not.toContain('Align request mix')
    })

    it('shows both request counts in the summary instead of one settled count', async () => {
      await issueExample()
      expect(text()).toContain('50K–100K requests/month (totals disagree; sizing uses 100K)')
    })

    it('shows one count once they agree', async () => {
      await render(); await click('Default')
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
      expect(text()).toContain('about 1.17M requests/month')
    })

    it('changes only the field the user chooses, and says what it changed', async () => {
      await issueExample()
      await act(async () => optionButton('Average input length').click())
      expect(field('hybrid-average-input')).toBe('1000')
      expect(field('hybrid-average-output')).toBe('100')
      expect(field('hybrid-input-tokens')).toBe('100,000,000')
      expect(field('hybrid-output-tokens')).toBe('10,000,000')
      expect(text()).toContain('Changed average input length from 2,000 to 1,000 tokens per request. Both sides now imply about 100,000 requests a month.')
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('lets the user edit monthly usage instead of the request shape', async () => {
      await issueExample()
      await act(async () => optionButton('Monthly output tokens').click())
      expect(field('hybrid-output-tokens')).toBe('5,000,000')
      expect(field('hybrid-average-output')).toBe('100')
      expect(field('hybrid-input-tokens')).toBe('100,000,000')
      expect(field('hybrid-average-input')).toBe('2000')
    })

    it('puts every value back on undo', async () => {
      await issueExample()
      await act(async () => optionButton('Monthly input tokens').click())
      expect(field('hybrid-input-tokens')).toBe('200,000,000')
      await click('Undo')
      expect(field('hybrid-input-tokens')).toBe('100,000,000')
      expect(host.querySelector('[data-testid="workload-consistency"]')).not.toBeNull()
      expect(text()).not.toContain('Changed monthly input tokens')
    })

    it('does not offer a change it cannot make, and says why', async () => {
      await issueExample()
      await editNumber('hybrid-prefix', '1500')
      await editNumber('hybrid-input-tokens', '40000000')
      // Input side now implies 20,000 requests; matching on average input length gives 400 tokens, below the cached prefix.
      expect(optionButton('Average input length')).toBeUndefined()
      expect(host.querySelector('[data-testid="workload-consistency"]')!.textContent).toContain('shorter than the cached prefix')
    })

    it('is quiet for rounded inputs inside the tolerance', async () => {
      await issueExample()
      await editNumber('hybrid-input-tokens', '200400000')
      // 100,200 requests against 100,000 is 0.2% apart.
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
    })
  })

  describe('entering demand as requests', () => {
    const field = (id: string) => host.querySelector<HTMLInputElement>('#' + id)?.value
    const messages = () => [...host.querySelectorAll('[role="status"]')].map(node => node.textContent).join(' ')
    const toRequests = async () => click('Monthly requests')

    it('starts as monthly tokens, with the existing fields', async () => {
      await render()
      expect(field('hybrid-input-tokens')).toBeDefined()
      expect(field('hybrid-requests')).toBeUndefined()
    })

    it('keeps agreeing totals untouched when switching, and shows the request count', async () => {
      await render(); await click('Default')
      await toRequests()
      expect(field('hybrid-input-tokens')).toBeUndefined()
      expect(field('hybrid-requests')).toBe('1,171,875')
      expect(messages()).not.toContain('Monthly tokens now follow')
      expect(host.textContent).toContain('2,400,000,000 input and 150,000,000 output tokens a month')
    })

    it('says what switching changed when the totals disagreed, and can be undone', async () => {
      await render(); await click('Default')
      await editNumber('hybrid-input-tokens', '100000000')
      await editNumber('hybrid-output-tokens', '10000000')
      await editNumber('hybrid-average-input', '2000')
      await editNumber('hybrid-average-output', '100')
      await toRequests()
      expect(field('hybrid-requests')).toBe('100,000')
      expect(messages()).toContain('Monthly tokens now follow 100,000 requests a month, the count sizing already used.')
      expect(messages()).toContain('Input 100,000,000 → 200,000,000')
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
      await click('Undo')
      expect(field('hybrid-requests')).toBeUndefined()
      expect(field('hybrid-input-tokens')).toBe('100,000,000')
    })

    it('does not let Undo revert a later edit along with the change it undoes', async () => {
      await render(); await click('Default')
      await editNumber('hybrid-input-tokens', '100000000'); await editNumber('hybrid-output-tokens', '10000000')
      await editNumber('hybrid-average-input', '2000'); await editNumber('hybrid-average-output', '100')
      const optionButton = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="workload-consistency"] button')].find(b => b.textContent?.startsWith('Monthly input tokens'))!
      await act(async () => optionButton().click())
      expect(messages()).toContain('Changed monthly input tokens')
      // A later manual edit to a different value ends the notice, so Undo cannot take it with it.
      await editNumber('hybrid-output-tokens', '20000000')
      expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Undo')).toBe(false)
      expect(field('hybrid-output-tokens')).toBe('20,000,000')
    })

    it.each([
      ['the cached prefix', async () => editNumber('hybrid-prefix', '100')],
      ['the entry mode', async () => click('Monthly requests')],
      ['a workload preset undone by another preset', async () => click('Coding agent')],
    ])('ends the Undo notice when %s changes afterwards', async (_name, edit) => {
      await render(); await click('Default')
      await click('Interactive chat')
      expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Undo')).toBe(true)
      await edit()
      const undo = [...host.querySelectorAll('button')].filter(b => b.textContent === 'Undo')
      // Only a notice for the most recent change may remain.
      expect(messages()).not.toContain('Set to Interactive chat')
      expect(undo.length).toBeLessThanOrEqual(1)
    })

    it('treats a tiny positive workload as one request when switching, not zero', async () => {
      await render(); await click('Default')
      await editNumber('hybrid-input-tokens', '1'); await editNumber('hybrid-output-tokens', '1')
      await click('Monthly requests')
      expect(field('hybrid-requests')).toBe('1')
      expect(host.textContent).toContain('2,048 input and 128 output tokens a month')
      expect(messages()).toContain('Monthly tokens now follow 1 request a month')
    })

    it('derives the totals from the requests entered', async () => {
      await render(); await click('Default')
      await toRequests()
      await editNumber('hybrid-requests', '50000')
      expect(host.textContent).toContain('102,400,000 input and 6,400,000 output tokens a month')
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
    })

    it('keeps the request count when an average length changes', async () => {
      await render(); await click('Default')
      await toRequests()
      await editNumber('hybrid-requests', '50000')
      await editNumber('hybrid-average-input', '1000')
      expect(field('hybrid-requests')).toBe('50,000')
      expect(host.textContent).toContain('50,000,000 input and 6,400,000 output tokens a month')
      await editNumber('hybrid-average-output', '200')
      expect(field('hybrid-requests')).toBe('50,000')
      expect(host.textContent).toContain('50,000,000 input and 10,000,000 output tokens a month')
    })

    it('shows each average length once', async () => {
      await render()
      await toRequests()
      expect(host.querySelectorAll('#hybrid-average-input')).toHaveLength(1)
      expect(host.querySelectorAll('#hybrid-average-output')).toHaveLength(1)
    })

    it('recalculates totals for a workload preset and says so, where token mode keeps them', async () => {
      await render(); await click('Default')
      await click('Interactive chat')
      expect(messages()).toContain('Your monthly token totals are unchanged')
      expect(field('hybrid-input-tokens')).toBe('2,400,000,000')
      await click('Undo')

      await toRequests()
      await click('Interactive chat')
      expect(messages()).toContain('Monthly tokens recalculated for 1,171,875 requests a month')
      expect(host.querySelector('[data-testid="workload-consistency"]')).toBeNull()
      await click('Undo')
      expect(field('hybrid-requests')).toBe('1,171,875')
      expect(host.textContent).toContain('2,400,000,000 input and 150,000,000 output tokens a month')
    })

    it('says when a preset leaves the totals disagreeing with the new request shape', async () => {
      await render(); await click('Default')
      await click('Interactive chat')
      expect(messages()).toMatch(/they now imply [\d,]+ requests from the input side and [\d,]+ from the output side/)
      expect(host.querySelector('[data-testid="workload-consistency"]')).not.toBeNull()
    })

    const copiedLink = async () => {
      const writeText = vi.fn(async (_text: string) => undefined)
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
      await click('Copy link')
      return new URL(String(writeText.mock.calls.at(-1)![0]))
    }

    it('shows a request-mode link whose totals disagree as monthly tokens, as entered', async () => {
      window.history.replaceState({}, '', '/hybrid-savings?v=1&workloadMode=requests&monthlyInputTokens=100000000&monthlyOutputTokens=10000000&averageInputTokens=2000&averageOutputTokens=100')
      navigation.search = window.location.search
      await render()
      expect(field('hybrid-requests')).toBeUndefined()
      expect(field('hybrid-input-tokens')).toBe('100,000,000')
      expect(host.querySelector('[data-testid="workload-consistency"]')).not.toBeNull()
      expect(messages()).toContain('The link asked for monthly requests, but its monthly totals do not match its request count')
      await click('Monthly requests')
      expect(messages()).not.toContain('The link asked for monthly requests')
    })

    it('restores a coherent request-mode link unchanged, with no notice', async () => {
      window.history.replaceState({}, '', '/hybrid-savings?v=1&workloadMode=requests&monthlyInputTokens=102400000&monthlyOutputTokens=6400000&averageInputTokens=2048&averageOutputTokens=128')
      navigation.search = window.location.search
      await render()
      expect(field('hybrid-requests')).toBe('50,000')
      expect(messages()).not.toContain('The link asked for monthly requests')
    })

    it('is left out of a shared link in token mode', async () => {
      await render(); await click('Calculate')
      expect((await copiedLink()).searchParams.has('workloadMode')).toBe(false)
    })

    it('is written to a shared link in request mode, and restores it', async () => {
      await render(); await toRequests(); await click('Calculate')
      const link = await copiedLink()
      expect(link.searchParams.get('workloadMode')).toBe('requests')

      await act(async () => root.unmount())
      host.remove(); host = document.createElement('div'); document.body.append(host); root = createRoot(host)
      window.history.replaceState({}, '', link.pathname + link.search)
      navigation.search = window.location.search
      await render()
      expect(field('hybrid-requests')).toBe('1,171,875')
    })
  })

  describe('hardware selection and evaluation status', () => {
    const text = () => host.textContent ?? ''
    const withSystems = (...ids: string[]) => {
      const catalog = vi.mocked(useCatalog)()
      vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
        ...catalog.gpuOptions, ...ids.map(id => ({ ...catalog.gpuOptions[0], label: `GPU ${id}`, systemId: id })),
      ] })
    }
    const requestedSystems = () => vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string).system as string).sort()
    const failed = (code: string) => ({ status: 'failed', requestId: code, error: { code, message: `diagnostic for ${code}` } }) as unknown as RecommendResponse
    const choose = async (id: string) => {
      await act(async () => host.querySelector<HTMLInputElement>(`#hybrid-hardware-${id}`)!.click())
    }

    it('says before calculating what will be evaluated, and under which simulator and backend', async () => {
      withSystems('b')
      await render()
      expect(host.querySelector('[data-testid="hardware-scope"]')!.textContent).toContain(
        'ConfigIQ will evaluate 2 eligible GPU systems for Qwen/Qwen3-8B on vLLM (AISim) and compare the lowest-cost priced configuration on each path.')
    })

    it('sizes only the systems chosen, and says no other is substituted', async () => {
      withSystems('b', 'c')
      await render()
      await click('Choose systems')
      expect(text()).toContain('Choose at least one system to evaluate, or switch back to Automatic.')
      expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Calculate')!.disabled).toBe(true)
      await choose('b')
      expect(text()).toContain('ConfigIQ will evaluate only the 1 system you chose: GPU b. No other system is substituted.')
      await click('Calculate')
      expect(requestedSystems()).toEqual(['b'])
    })

    it('keeps the choice and does not substitute another system when the chosen one cannot be sized', async () => {
      withSystems('b')
      vi.mocked(readRecommendStream).mockResolvedValue(failed('AISIM_NO_CONFIGURATION'))
      await render(); await click('Choose systems'); await choose('b'); await click('Calculate')
      expect(requestedSystems()).toEqual(['b'])
      expect(text()).toContain('No system you chose could be sized')
      expect(text()).toContain('did not substitute another configuration')
      expect(host.querySelector<HTMLInputElement>('#hybrid-hardware-b')!.checked).toBe(true)

      vi.mocked(readRecommendStream).mockResolvedValue(sizing)
      await click('Switch to Automatic')
      expect(host.querySelector('#hybrid-hardware-b')).toBeNull()
      expect(text()).toContain('ConfigIQ will evaluate 2 eligible GPU systems')
      // Switching only changes the selection; nothing is calculated until asked.
      expect(requestedSystems()).toEqual(['b'])
    })

    it('keeps attempted, sized and failed systems apart and leads with the usable result', async () => {
      withSystems('b', 'c', 'd')
      vi.mocked(readRecommendStream)
        .mockResolvedValueOnce(sizing)
        .mockResolvedValueOnce(failed('AISIM_TIMEOUT'))
        .mockResolvedValueOnce(failed('AISIM_NO_CONFIGURATION'))
        .mockResolvedValueOnce(failed('OOM'))
      await render(); await click('Calculate')
      const summary = host.querySelector('[data-testid="evaluation-summary"]')!
      expect(summary.textContent).toContain('Comparison available. 1 of 4 GPU systems were sized and priced. 3 could not be sized.')
      expect(host.querySelector('[aria-label="Cost comparison"]')).not.toBeNull()
      // The old failure banner no longer sits above a result that is usable.
      expect(text()).not.toContain('3 GPU systems could not be sized')
      expect(host.querySelector('[data-testid="evaluation-summary"] button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('false')
    })

    it('separates an unverified system from one the service ruled out, in the excluded list', async () => {
      withSystems('b', 'c', 'd', 'e')
      vi.mocked(readRecommendStream)
        .mockResolvedValueOnce(sizing)
        .mockResolvedValueOnce(failed('AISIM_TIMEOUT'))
        .mockResolvedValueOnce(failed('AISIM_NO_CONFIGURATION'))
        .mockResolvedValueOnce(failed('OOM'))
        .mockResolvedValueOnce(failed('AISIM_UNSUPPORTED'))
      await render(); await click('Calculate')
      await click('Excluded systems (4)')
      const category = (name: string) => host.querySelector(`[aria-label="${name}"]`)?.textContent ?? ''
      expect(category('Not verified')).toContain('does not rule the hardware out')
      expect(category('Latency targets not met')).toContain('No configuration met')
      expect(category('Model does not fit')).toContain('memory')
      expect(category('Not supported for this request')).toContain('cannot model')
      expect(category('Not verified')).not.toContain('infeasible')
    })

    it('reports a sized system with no complete price apart from a failed one', async () => {
      withSystems('other')
      await render(); await click('Calculate')
      const summary = host.querySelector('[data-testid="evaluation-summary"]')!
      expect(summary.textContent).toContain('1 of 2 GPU systems were sized and priced.')
      expect(summary.textContent).toContain('1 was sized but has no complete price.')
      expect(summary.textContent).not.toContain('could not be sized')
      await click('Excluded systems (1)')
      expect(host.querySelector('[aria-label="Sized, not priced"]')!.textContent).toContain('GPU other')
    })

    it('says a cancelled run left systems unfinished instead of failed', async () => {
      withSystems('b', 'c')
      vi.mocked(readRecommendStream).mockResolvedValueOnce(sizing).mockReturnValue(new Promise(() => {}))
      await render(); await click('Calculate'); await click('Cancel')
      expect(host.querySelector('[data-testid="evaluation-summary"]')!.textContent).toContain('2 did not finish.')
    })

    it('does not offer a count of systems as a GPU requirement', async () => {
      await render(); await click('Calculate')
      expect(host.querySelector('[data-testid="evaluation-summary"]')!.textContent).not.toMatch(/GPUs? (required|needed)/)
    })

    it('writes the chosen systems to a shared link, restores them, and leaves automatic out', async () => {
      withSystems('b')
      const writeText = vi.fn(async (_text: string) => undefined)
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
      await render(); await click('Calculate'); await click('Copy link')
      expect(new URL(String(writeText.mock.calls.at(-1)![0])).searchParams.has('hardware')).toBe(false)

      await act(async () => root.unmount())
      host.remove(); host = document.createElement('div'); document.body.append(host); root = createRoot(host)
      vi.mocked(fetch).mockClear()
      window.history.replaceState({}, '', '/hybrid-savings?v=1&hardware=b')
      navigation.search = window.location.search
      await render()
      expect(host.querySelector<HTMLInputElement>('#hybrid-hardware-b')!.checked).toBe(true)
      expect(host.querySelector<HTMLInputElement>('#hybrid-hardware-l40s')!.checked).toBe(false)
      await click('Calculate')
      expect(requestedSystems()).toEqual(['b'])
    })

    it('does not quietly widen a link that names a system this simulator does not support', async () => {
      window.history.replaceState({}, '', '/hybrid-savings?v=1&hardware=gone')
      navigation.search = window.location.search
      await render()
      expect(text()).toContain('gone is not supported')
      expect(text()).toContain('None of the systems you chose is supported')
      expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Calculate')!.disabled).toBe(true)
    })
  })

  describe('cost assumptions and results explained beside the costs', () => {
    const text = () => host.textContent ?? ''

    it('says what the page compares, and that it does not split traffic', async () => {
      await render()
      expect(text()).toContain('Compare inference costs')
      expect(text()).toContain('each priced separately at your monthly volume')
      expect(text()).toContain('does not model splitting traffic')
    })

    it('says which option is lowest, against which baseline, and what the unit cost means', async () => {
      await render(); await click('Calculate')
      const summary = host.querySelector('[data-testid="comparison-summary"]')!.textContent!
      expect(summary).toMatch(/Lowest estimated cost among the \d evaluated options: /)
      expect(summary).toMatch(/Hosted API( baseline|\))/)
      expect(text()).toContain('Effective total cost per 1M output tokens')
      expect(text()).toContain('Monthly cost')
    })

    it('shows the applied financial assumptions beside the results, with a way to edit them', async () => {
      await render(); await click('Calculate')
      const basis = host.querySelector('[data-testid="cost-basis"]')!
      expect(basis.textContent).toContain('Full TCO')
      expect(basis.textContent).toContain('36 months')
      expect(basis.textContent).toContain('Planning capacity')
      expect(basis.textContent).toContain('per FTE')
      expect(basis.querySelector('a[href="/sources#cost-assumptions"]')).not.toBeNull()
    })

    it('follows the cost view: direct running costs leaves operations out of the basis', async () => {
      await render(); await click('Calculate')
      await select('hybrid-cost-view', 'marginal')
      const basis = host.querySelector('[data-testid="cost-basis"]')!.textContent!
      expect(basis).toContain('Direct running costs')
      expect(basis).toContain('Not counted in direct running costs')
      expect(text()).toContain('Direct running costs: excludes acquisition, capital, installation, operations and initial implementation.')
    })

    it('shows the rental billing policy beside the rented cost, with the billable hours, and how to change it', async () => {
      await render(); await click('Calculate')
      const note = host.querySelector('[data-testid="rental-billing"]')!
      expect(note.textContent).toContain('Billing: Scale to zero')
      expect(note.textContent).toMatch(/billable instance-hours a month/)
      expect(note.textContent).toContain('stop between workloads')
      expect(note.textContent).toContain('runtime buffer')
      await select('hybrid-billing-mode', 'active-window')
      expect(host.querySelector('[data-testid="rental-billing"]')!.textContent).toContain('Billing: Active window')
      expect(host.querySelector('[data-testid="rental-billing"]')!.textContent).toContain('busy or not')
      await select('hybrid-billing-mode', 'always-on')
      expect(host.querySelector('[data-testid="rental-billing"]')!.textContent).toContain('full 730-hour month')
    })

    it('opens the setting when the user chooses to change the billing policy', async () => {
      await render(); await click('Calculate')
      await click('Change billing policy')
      expect(host.querySelector('#hybrid-advanced-workload')!.hasAttribute('hidden')).toBe(false)
    })

    it('shows the main costs on the card without opening the breakdown', async () => {
      await render(); await click('Calculate')
      const cards = [...host.querySelectorAll('[class*="costFront"]')]
      expect(cards.length).toBe(3)
      for (const card of cards) expect(card.textContent).toContain('Main costs')
      expect(host.querySelector('[class*="costBreakdownAction"]')!.textContent).toContain('View cost breakdown')
    })

    it('says no failover reserve is included beside the deployment size', async () => {
      await render(); await click('Calculate')
      expect(text()).toContain('no failover or redundancy reserve is added')
    })

    it('shows the price status beside a purchased result', async () => {
      await render(); await click('Calculate')
      expect(text()).toMatch(/Curated estimate|Automatically collected/)
    })

    it('explains what each chart view holds fixed and what a crossover is', async () => {
      await render(); await click('Calculate')
      await click('Cost vs workload (break-even analysis)')
      expect(text()).toContain('Growing demand sizes the hardware again as demand grows')
      await click('Hardware usage')
      expect(text()).toContain('Hardware usage holds the deployment fixed')
    })

    it('says quality may differ when the hosted model is not the model being sized', async () => {
      vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [...models, frontierOffer] })
      await render(); await click('Calculate')
      expect(host.querySelector('[data-testid="comparison-summary"]')!.textContent).not.toContain('quality')
      await chooseApiModel('gpt-5')
      expect(host.querySelector('[data-testid="comparison-summary"]')!.textContent).toContain('quality and capability may differ')
    })
  })

  describe('saving a Hybrid result and sizing it in Recommend', () => {
    const text = () => host.textContent ?? ''
    const saved = () => loadHybridSaved().document.entries

    it('offers Save result only beside a comparison', async () => {
      await render()
      expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Save result')).toBe(false)
      await click('Calculate')
      expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Save result')).toBe(true)
    })

    it('saves the figures, assumptions, evaluation and the link that reopens the scenario', async () => {
      await render(); await click('Calculate'); await click('Save result')
      expect(text()).toContain('Saved')
      expect(saved()).toHaveLength(1)
      const entry = saved()[0]
      expect(entry.model).toBe('Qwen/Qwen3-8B')
      expect(entry.options.map(option => option.key).sort()).toEqual(['hosted', 'owned', 'rented'])
      expect(entry.options.every(option => option.monthlyCost > 0)).toBe(true)
      expect(entry.link).toContain('/hybrid-savings?v=1')
      expect(entry.link).toContain('model=Qwen%2FQwen3-8B')
      expect(entry.basis).toMatchObject({ costView: 'fully-loaded', billingMode: 'scale-to-zero', analysisMonths: 36 })
      expect(entry.evaluation).toMatchObject({ evaluated: 1, sized: 1, failed: 0, complete: true })
      expect(entry.lowest).not.toBeNull()
      expect(entry.workload.peakRequestsPerSecond).toBeGreaterThan(0)
    })

    it('records the cost view it was saved under', async () => {
      await render(); await click('Calculate')
      await select('hybrid-cost-view', 'marginal')
      await click('Save result')
      expect(saved()[0].basis.costView).toBe('marginal')
    })

    it('saving the same result again refreshes it instead of adding a duplicate', async () => {
      await render(); await click('Calculate'); await click('Save result')
      // The control keeps working under its feedback label.
      await click('Saved')
      expect(saved()).toHaveLength(1)
    })

    it('says an evaluation with a failed system was incomplete when it was saved', async () => {
      const catalog = vi.mocked(useCatalog)()
      vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [...catalog.gpuOptions, { ...catalog.gpuOptions[0], label: 'Other GPU', systemId: 'other' }] })
      vi.mocked(readRecommendStream).mockResolvedValueOnce(sizing).mockResolvedValueOnce({
        status: 'failed', requestId: 'timeout', error: { code: 'AISIM_TIMEOUT', message: 'Timed out' },
      } as unknown as RecommendResponse)
      await render(); await click('Calculate'); await click('Save result')
      expect(saved()[0].evaluation).toMatchObject({ evaluated: 2, sized: 1, failed: 1, complete: false })
    })

    it('does not save while sizing is running', async () => {
      vi.mocked(readRecommendStream).mockReturnValue(new Promise(() => {}))
      await render(); await click('Calculate')
      expect(host.querySelector('[aria-label="Cost comparison"]')).toBeNull()
      expect(saved()).toHaveLength(0)
    })

    it('links the cheaper self-managed option to Recommend at the priced workload', async () => {
      await render(); await click('Calculate')
      const link = host.querySelector<HTMLAnchorElement>('[data-testid="recommend-handoff"] a')!
      expect(link.textContent).toContain('Size and deploy NVIDIA L40S in Recommend sizing')
      const params = new URL(link.getAttribute('href')!, 'http://x').searchParams
      expect(params.get('goal')).toBe('demand')
      expect(params.get('system')).toBe('l40s')
      expect(params.get('model')).toBe('Qwen/Qwen3-8B')
      expect(Number(params.get('demandRate'))).toBeGreaterThan(0)
      expect(params.get('isl')).toBe('2048')
      expect(params.get('osl')).toBe('128')
      expect(params.has('servingMode')).toBe(false)
      expect(host.querySelector('[data-testid="recommend-handoff"]')!.textContent).toContain('disaggregated')
    })
  })

  it('does not add a Custom button when edited values do not match a preset', async () => {
    await render()
    expect(host.textContent).toContain('Based on Default')
    await click('Adjust')
    await editNumber('hybrid-average-input', '3000')
    const group = host.querySelector('#hybrid-profile')!
    expect([...group.querySelectorAll('button')].find(button => button.textContent === 'Custom')).toBeUndefined()
    expect(host.textContent).toContain('Based on Custom')
    await click('Interactive chat')
    expect(host.textContent).toContain('Based on Interactive chat')
    expect([...group.querySelectorAll('button')].find(button => button.textContent === 'Custom')).toBeUndefined()
    // Demand-only edits never change the preset match: volumes, processing
    // window, peak multiplier and billing policy are not preset fields.
    await editNumber('hybrid-input-tokens', '4000000000')
    await editNumber('hybrid-active-hours', '200')
    await editNumber('hybrid-peak', '2')
    await select('hybrid-billing-mode', 'always-on')
    expect(host.textContent).toContain('Based on Interactive chat')
    expect([...group.querySelectorAll('button')].find(button => button.textContent === 'Custom')).toBeUndefined()
  })

  it('offers two accessible chart-view buttons without an Explore or monthly-spend dropdown', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const view = host.querySelector('#hybrid-chart-view')!
    expect(view.getAttribute('aria-label')).toBe('Chart view')
    expect([...view.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Growing demand', 'Hardware usage'])
    expect(view.querySelector('#hybrid-chart-demand')!.getAttribute('aria-pressed')).toBe('true')
    expect(view.querySelector('#hybrid-chart-hardware')!.getAttribute('aria-pressed')).toBe('false')
    expect(view.querySelector('select')).toBeNull()
    expect(view.textContent).not.toContain('Explore')
    expect(host.querySelector('#hybrid-chart-metric')).toBeNull()
    expect(host.querySelector('#hybrid-chart-options-toggle')).toBeNull()
    expect(host.textContent).not.toContain('Monthly spend')
  })

  it('keeps growing demand usable and disables hardware usage when neither deployment is priced', async () => {
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS,
      rented: [], purchased: [], isLoading: false, error: null, stale: false,
    })
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    expect(host.querySelector<HTMLButtonElement>('#hybrid-chart-hardware')!.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('#hybrid-chart-demand')!.disabled).toBe(false)
    expect(host.querySelector('#hybrid-chart-demand')!.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-testid="chart"]')).not.toBeNull()
  })

  it('freezes the chosen deployment in the fixed view, reprices it and exits when demand changes', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    // Both hardware selectors sit on Automatic before the fixed view opens.
    const rentedBefore = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value
    const ownedBefore = host.querySelector<HTMLInputElement>('#hybrid-owned-configuration')!.value
    const mixBefore = host.querySelector<HTMLInputElement>('#hybrid-average-input')!.value
    expect(rentedBefore).toContain('Automatic')
    expect(ownedBefore).toContain('Automatic')
    expect(mixBefore).toBe('2048')
    await click('Hardware usage')
    const chart = host.querySelector('[data-testid="chart"]')!
    expect(chart.textContent).toContain('path=rented')
    expect(chart.textContent).toContain('"capacityUsedPct"')
    // Automatic-forecast milestones do not describe the frozen deployment.
    expect(host.textContent).not.toContain('Cheaper than hosted API')
    // The captured deployment stays fixed while the cost view changes.
    await select('hybrid-cost-view', 'marginal')
    expect(chart.textContent).toContain('path=rented')
    // Exploring the fixed view never mutates the main selections or inputs.
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toBe(rentedBefore)
    expect(host.querySelector<HTMLInputElement>('#hybrid-owned-configuration')!.value).toBe(ownedBefore)
    expect(host.querySelector<HTMLInputElement>('#hybrid-average-input')!.value).toBe(mixBefore)
    // Compact path choice switches to the purchased deployment.
    await click('Purchased')
    expect(chart.textContent).toContain('path=owned')
    await click('Hardware usage')
    expect(chart.textContent).toContain('path=owned')
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
    // A monthly-demand change invalidates the captured configuration.
    await editNumber('hybrid-input-tokens', '1000000000')
    expect(host.querySelector('#hybrid-chart-demand')!.getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).toContain('The fixed configuration is no longer available. Showing the workload forecast.')
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toContain('path=rented')
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toContain('path=owned')
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('keeps the fixed view when a reprice-only change re-ranks the automatic hardware choice', async () => {
    // Two systems whose automatic ranking flips between billing policies: the
    // fast 1-GPU instance wins scale-to-zero on throughput per dollar, while
    // the cheap 8-GPU instance wins always-on on hourly instance cost.
    vi.mocked(useCatalog).mockReturnValue({
      gpuOptions: [
        { systemId: 'fast_gpu', label: 'Fast GPU', tdpWatts: 350 } as GpuOption,
        { systemId: 'slow_gpu', label: 'Slow GPU', tdpWatts: 350 } as GpuOption,
      ],
      modelOptions: ['Qwen/Qwen3-8B', 'unpriced/model'],
      modelSpecs: new Map(), backendOptions: [], networkOptions: [], simulatorSupport: {}, objectives: [], timeoutSeconds: 180,
      simulators: [{ id: 'aisim', label: 'AISim', description: null, version: null, revision: null, default: true }],
      isLoading: false, error: null,
    })
    vi.mocked(useInfrastructureOffers).mockReturnValue({
      ...TEST_OFFERS,
      rented: [
        rentalOffer({ id: 'fast-1', systemId: 'fast_gpu', instanceName: 'Fast 1-GPU', gpuCount: 1, hourlyCost: 24 }),
        rentalOffer({ id: 'slow-8', systemId: 'slow_gpu', instanceName: 'Slow 8-GPU', gpuCount: 8, hourlyCost: 12 }),
      ],
      purchased: [],
      isLoading: false, error: null, stale: false,
    })
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) =>
      Object.assign(new Response(), { testSystem: JSON.parse(String(init?.body ?? '{}')).system })))
    vi.mocked(readRecommendStream).mockImplementation(async (response: Response) => ({
      ...sizing,
      throughput: { tokensPerSecond: (response as Response & { testSystem?: string }).testSystem === 'fast_gpu' ? 10_000 : 2_500 },
    } as RecommendResponse))

    await render(); await click('Calculate')
    expect(fetch).toHaveBeenCalledTimes(2)
    // Scale-to-zero ranks the fast instance cheapest.
    expect(host.textContent).toContain('Fast 1-GPU')
    expect(host.textContent).not.toContain('Slow 8-GPU')
    await click('Cost vs workload (break-even analysis)')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    await click('Hardware usage')
    expect(host.querySelector('[data-testid="chart"]')!.textContent).toContain('path=rented')

    // Switching the billing policy is a reprice-only change: the automatic
    // ranking flips to the slow instance, but the captured fast deployment
    // still resolves, so the fixed view reprices it instead of exiting.
    await click('Adjust')
    await select('hybrid-billing-mode', 'always-on')
    expect(host.textContent).toContain('Slow 8-GPU')
    expect(host.querySelector('#hybrid-chart-hardware')!.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-testid="chart"]')!.textContent).toContain('path=rented')
    expect(host.textContent).not.toContain('The fixed configuration is no longer available.')
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('shows an empty graph state at zero output and restores it without rerunning sizing', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    await editNumber('hybrid-output-tokens', '0')
    expect(host.querySelector('#hybrid-chart-metric')).toBeNull()
    expect(host.textContent).toContain('Enter monthly output tokens above zero to see this graph.')
    expect(host.querySelector('[data-testid="chart"]')).toBeNull()
    const fronts = [...host.querySelectorAll('[class*="costFront"]')]
    expect(fronts.filter(front => front.textContent?.includes('Enter a positive monthly output volume to compare cost per million output tokens.'))).toHaveLength(3)
    expect(host.textContent).not.toContain('$0.00 / 1M output tokens')
    expect(host.textContent).not.toContain('NaN')
    await editNumber('hybrid-output-tokens', '500000000')
    expect(host.querySelector('[data-testid="chart"]')).not.toBeNull()
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
  })

  it('keeps the simplified page free of removed notices while retaining controls, details and chart', async () => {
    await render()
    expect(host.querySelector('header')!.textContent).not.toContain('Planning estimate')
    expect(host.querySelector('[aria-label="Planning guidance"]')).toBeNull()
    expect(host.textContent).not.toContain('AISimulators sizing is estimated')
    expect(host.textContent).toContain('Data and assumptions')
    expect(host.textContent).not.toContain('Advanced cost assumptions')
    expect(host.querySelector('a[href="/sources#cost-assumptions"]')!.textContent).toBe('Edit cost assumptions in Cost sources')
    expect(host.querySelector('#hardware-life')).toBeNull()
    await click('Calculate')
    for (const removedText of [
      'Effective cost uses billed tokens', 'Marginal excludes acquisition',
      'Based on Qwen/Qwen3-8B', 'See at what workload each option',
    ]) expect(host.textContent).not.toContain(removedText)
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(3)
    expect(host.textContent).toContain('Based on Default')
    expect(host.querySelector('#hybrid-cost-view')).not.toBeNull()
    await click('Cost vs workload (break-even analysis)')
    expect(host.textContent).not.toContain('Manual hardware choices apply throughout')
    expect(host.querySelector('[data-testid="chart"]')).not.toBeNull()
    expect(host.querySelector('a[href="/sources#cost-assumptions"]')).not.toBeNull()
  })

  it('uses Cost sources edits after navigation and updates all costs and chart data without a new sizing run', async () => {
    await act(async () => root.render(<CostAssumptionsProvider><CostAssumptionsEditor /></CostAssumptionsProvider>))
    await click('Shared planning inputs')
    await editNumber('cost-assumption-loadedMonthlyCostPerFte', '10000')
    await render(); await click('Calculate')
    const originalCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(originalCosts).toHaveLength(3)
    const sharedInputs = () => host.querySelector('[aria-labelledby="hybrid-comparison-basis-heading"]')!
    expect(sharedInputs().textContent).toContain('Staffing rate / FTE$10,000.00 / month')
    await click('Cost vs workload (break-even analysis)')
    const chartBefore = host.querySelector('[data-testid="chart"]')!.textContent
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    await act(async () => {
      localStorage.setItem(COST_ASSUMPTIONS_STORAGE_KEY, JSON.stringify({ loadedMonthlyCostPerFte: 20000 }))
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: COST_ASSUMPTIONS_STORAGE_KEY }))
    })
    const revisedCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(sharedInputs().textContent).toContain('Staffing rate / FTE$20,000.00 / month')
    for (let i = 0; i < 3; i++) expect(revisedCosts[i]).not.toBe(originalCosts[i])
    expect(host.querySelector('[data-testid="chart"]')!.textContent).not.toBe(chartBefore)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)
    await act(async () => root.render(<CostAssumptionsProvider><CostAssumptionsEditor /></CostAssumptionsProvider>))
    await click('Shared planning inputs')
    expect(host.querySelector<HTMLInputElement>('#cost-assumption-loadedMonthlyCostPerFte')!.value).toBe('20000')
  })

  it('keeps the Cost sources link independent and visible beside the collapsed calculation details', async () => {
    await render()
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    const toggle = host.querySelector<HTMLButtonElement>('#hybrid-calculation-details-toggle')!
    const content = host.querySelector<HTMLElement>('#hybrid-calculation-details')!
    const link = host.querySelector<HTMLAnchorElement>('a[href="/sources#cost-assumptions"]')!
    expect(toggle.getAttribute('aria-controls')).toBe(content.id)
    expect(content.getAttribute('aria-labelledby')).toBe(toggle.id)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(content.hidden).toBe(true)
    expect(link.parentElement!.contains(toggle)).toBe(true)
    expect(toggle.contains(link)).toBe(false)
    expect(content.contains(link)).toBe(false)
    expect(link.closest('[hidden]')).toBeNull()
    expect(content.textContent).toContain('Planning capacity90%')
    expect(content.textContent).toContain('Hardware life4 years')
    // Prevent navigation in this DOM test, while exercising the link's event path.
    link.addEventListener('click', event => event.preventDefault())
    await act(async () => link.click())
    expect(content.hidden).toBe(true)
    await click('Data and assumptions')
    expect(content.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(link.closest('[hidden]')).toBeNull()
    await click('Data and assumptions')
    expect(content.hidden).toBe(true)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)
  })

  it('groups calculation details into readable labelled sections without changing results', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const costs = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const chart = host.querySelector('[data-testid="chart"]')!.textContent
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    await click('Data and assumptions')
    const sections = host.querySelectorAll('#hybrid-calculation-details > section')
    expect([...sections].map(section => section.querySelector('h3')!.textContent)).toEqual([
      'Workload basis', 'Sizing and deployment', 'Cost calculation', 'Comparison basis', 'Cost assumptions', 'Data sources',
    ])
    for (const section of sections) {
      expect(section.getAttribute('aria-labelledby')).toBe(section.querySelector('h3')!.id)
      expect(section.querySelectorAll('dt').length).toBeGreaterThan(0)
      expect(section.querySelectorAll('dt').length).toBe(section.querySelectorAll('dd').length)
    }
    expect(sections[1].textContent).toContain('1 concurrent request')
    expect(sections[1].textContent).toContain('Simulated deployment1 replica · 1 GPU')
    expect(sections[1].textContent).toContain('Required replicas (sizing and demand)')
    expect(sections[1].textContent).toContain('Hardware costs include at least the deployment sized for the concurrency target')
    expect(sections[0].textContent).toContain('Input-implied requests1,171,875/month')
    expect(sections[0].textContent).toContain('Output-implied requests1,171,875/month')
    expect(sections[2].textContent).toContain('150M output tokens/month')
    expect(sections[5].textContent).toContain('2 models · 1 GPU systems')
    expect(sections[5].textContent).toContain('Validate the selected workload and commercial terms')
    expect(sections[4].textContent).toContain('Planning allowance from Cost sources; not a provider charge.')
    expect(sections[4].textContent).not.toContain('Complete server price')
    expect(host.querySelectorAll('#hybrid-calculation-details button, #hybrid-calculation-details summary')).toHaveLength(0)
    expect([...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)).toEqual(costs)
    expect(host.querySelector('[data-testid="chart"]')!.textContent).toBe(chart)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)
  })

  it('prices the full 100-concurrent deployment and reconciles the cards and both chart modes', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [
      { ...models[0], price_per_m_input: 0.0699, price_per_m_output: 1.4 },
    ] })
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS, isLoading: false, error: null, stale: false,
      rented: [rentalOffer({ id: '4-gpu', gpuCount: 4, hourlyCost: 42, maxInstancesPerReplica: 2, interconnect: 'test-nvlink' })],
      purchased: [serverOffer({ id: '8-gpu', gpuCount: 8 })],
    })
    vi.mocked(readRecommendStream).mockResolvedValue({
      ...sizing,
      recommendation: { gpusPerReplica: 8, replicasNeeded: 33 },
      throughput: { tokensPerSecond: 3_300 },
      performance: { ttftLatencyMs: 100, tpotMs: 20, concurrency: 91 },
    } as RecommendResponse)
    await render()
    await click('Deep research agent')
    await click('Large (100)')
    await editNumber('hybrid-input-tokens', '6030000')
    await editNumber('hybrid-output-tokens', '31620')
    await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      isl: 45_000, osl: 300, target_concurrency: 100,
    })
    expect(host.textContent).toContain('66 instances · 264 billed GPUs')
    expect(host.textContent).toContain('33 servers · 264 installed GPUs')
    expect(host.textContent?.match(/Includes sizing for 100 concurrent requests/g)).toHaveLength(2)
    await click('Data and assumptions')
    expect(host.textContent).toContain('Requested concurrency100 concurrent requests')
    expect(host.textContent).toContain('Reported concurrency91 concurrent requests')
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="View Hosted API cost breakdown"]')!.click())
    expect(host.querySelector('[class*="costBack"]')!.textContent).toContain('Input tokens$0.42Output tokens$0.04')
    expect(host.querySelector('[class*="costBack"]')!.textContent).toContain('Total / month$1,317.13')
    await click('Cost vs workload (break-even analysis)')
    const chart = () => host.querySelector('[data-testid="chart"]')!
    const current = (JSON.parse(chart().getAttribute('data-points')!) as CostPoint[])
      .find(point => point.tokens === 6_061_620)!
    expect(current.hosted).toBeCloseTo(1317.132652)
    for (const [key, unitCount] of [['rented', 66], ['owned', 33]] as const) {
      await click('Hardware usage')
      if (key === 'owned') await click('Purchased')
      const samples = JSON.parse(chart().getAttribute('data-samples')!) as FixedDeploymentSample[]
      expect(samples.every(sample => sample.hardware?.deployment?.wholeUnits === unitCount)).toBe(true)
      const fixedCurrent = samples.find(sample => sample.combinedTokens === current.tokens)!
      expect(fixedCurrent.hardware?.monthlyCost).toBeCloseTo(current[key]!)
      expect(fixedCurrent.hosted?.monthlyCost).toBeCloseTo(current.hosted!)
      await click('Growing demand')
    }
    const sizingCalls = vi.mocked(readRecommendStream).mock.calls.length
    await select('hybrid-billing-mode', 'always-on')
    const warm = (JSON.parse(chart().getAttribute('data-points')!) as CostPoint[]).find(point => point.tokens === current.tokens)!
    expect(warm.rented).toBeCloseTo(66 * 730 * 42 + 500 + 3_600 + 40_000 / 36)
    expect(warm.hosted).toBe(current.hosted)
    expect(warm.owned).toBe(current.owned)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(sizingCalls)

    vi.mocked(readRecommendStream).mockResolvedValue({
      ...sizing,
      recommendation: { gpusPerReplica: 8, replicasNeeded: 1 },
      throughput: { tokensPerSecond: 100 },
      performance: { ttftLatencyMs: 100, tpotMs: 20, concurrency: 2 },
    } as RecommendResponse)
    await click('X-Small (2)')
    await click('Calculate')
    expect(host.textContent).toContain('2 instances · 8 billed GPUs')
    expect(host.textContent).toContain('1 server · 8 installed GPUs')
    const smaller = (JSON.parse(chart().getAttribute('data-points')!) as CostPoint[]).find(point => point.tokens === current.tokens)!
    expect(smaller.rented).toBeCloseTo(2 * 730 * 42 + 500 + 3_600 + 40_000 / 36)
    expect(smaller.owned).toBeLessThan(warm.owned!)
    expect(smaller.hosted).toBe(warm.hosted)
  })

  it.each([
    ['2026-10-02T04:16:34.002725+00:00', '2 Oct 2026, 04:16 UTC'],
    ['invalid-date', 'invalid-date'],
    [null, 'Not supplied'],
  ])('formats collection timestamps safely: %s', async (timestamp, expected) => {
    vi.mocked(useCostings).mockReturnValue({
      models, modelsUpdatedAt: timestamp, modelsStale: false, isLoading: false, error: null,
      gpuCloudRates: new Map(), gpuHardwareCosts: new Map(),
      health: { status: 'ok', version: 'test', sources: {
        'models.openrouter': { last_success: timestamp, stale: true, last_error: null },
      } },
    })
    await render(); await click('Data and assumptions')
    const prices = host.querySelector('[aria-labelledby="hybrid-pricing-details-heading"]')!
    expect(prices.textContent).toContain('Stale sourcesOpenRouter')
    expect(prices.textContent).toContain(expected)
    expect(prices.querySelector('a[href="/sources"]')!.textContent).toBe('View source collection times')
    if (timestamp === null) expect(prices.textContent).toContain('Not supplied')
  })

  it('uses the shared grey page-section layout with the heading outside the input card', async () => {
    await act(async () => root.render(<CostAssumptionsProvider><HybridSavingsPage /></CostAssumptionsProvider>))
    const section = host.querySelector<HTMLElement>('.pf-v6-c-page__main-section')!
    expect(section).not.toBeNull()
    // The canvas comes from the page container; sections stay transparent so a
    // page cannot repaint it with a different shade.
    expect(section.style.backgroundColor).toBe('')
    expect(section.style.padding).toBe('0px')
    const heading = section.querySelector('h1')!
    expect(heading.textContent).toBe('Hybrid savings')
    expect(heading.closest('.pf-v6-c-card')).toBeNull()
    expect(section.querySelector('#hybrid-input-tokens')!.closest('.pf-v6-c-card')).not.toBeNull()
    expect(section.querySelector('main')).toBeNull()
  })

  it('integrates the workload disclosure into the input card without submitting', async () => {
    await render()
    const toggle = host.querySelector<HTMLButtonElement>('#hybrid-workload-toggle')!
    const body = host.querySelector<HTMLDivElement>('#hybrid-advanced-workload')!
    const inputCard = host.querySelector('#hybrid-input-tokens')!.closest('.pf-v6-c-card')
    expect(toggle.closest('.pf-v6-c-card')).toBe(inputCard)
    expect(body.closest('.pf-v6-c-card')).toBe(inputCard)
    expect(toggle.type).toBe('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBe(body.id)
    expect(body.getAttribute('aria-labelledby')).toBe(toggle.id)
    expect(body.hidden).toBe(true)
    expect(toggle.textContent).toContain('1s TTFT')
    await act(async () => toggle.click())
    expect(body.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).not.toContain('1s TTFT')
    expect(body.querySelectorAll('input')).toHaveLength(9)
    expect(body.querySelectorAll('select')).toHaveLength(1)
    await act(async () => toggle.click())
    expect(body.hidden).toBe(true)
    await click('Adjust')
    expect(body.hidden).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves edits through collapse and sends updated targets to sizing', async () => {
    await render(); await click('Adjust')
    await editNumber('hybrid-average-input', '3000')
    await editNumber('hybrid-average-output', '600')
    await editNumber('hybrid-ttft', '2500')
    await editNumber('hybrid-tpot', '45')
    await editNumber('hybrid-active-hours', '200')
    await editNumber('hybrid-peak', '2')
    await select('hybrid-billing-mode', 'active-window')
    const toggle = host.querySelector<HTMLButtonElement>('#hybrid-workload-toggle')!
    await act(async () => toggle.click())
    expect(toggle.textContent).toContain(`2.5s TTFT · 45 ms TPOT · 1 concurrent request · ${DEFAULT_WORKLOAD.prefix ?? 0} cached tokens/request · 200 hours/month · 2× peak · Active window`)
    await click('Adjust')
    expect(host.querySelector<HTMLInputElement>('#hybrid-average-input')!.value).toBe('3000')
    expect(host.querySelector<HTMLSelectElement>('#hybrid-billing-mode')!.value).toBe('active-window')
    const field = host.querySelector<HTMLInputElement>('#hybrid-average-input')!
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { field.focus(); field.dispatchEvent(enter) })
    expect(enter.defaultPrevented).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    await click('Calculate')
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)
    expect(payload).toMatchObject({ isl: 3000, osl: 600, ttft: 2500, tpot: 45 })
    expect(host.textContent).toContain('200 hours/month')
    expect(host.textContent).toContain('Active window')
  })

  it('keeps the selected workload when an average token field is blurred unchanged', async () => {
    await render(); await click('Adjust')
    const input = host.querySelector<HTMLInputElement>('#hybrid-average-input')!
    const output = host.querySelector<HTMLInputElement>('#hybrid-average-output')!
    const selected = () => host.querySelector<HTMLButtonElement>('#hybrid-profile button[aria-pressed="true"]')!.textContent
    await act(async () => { input.focus(); input.blur() })
    await act(async () => { output.focus(); output.blur() })
    expect(selected()).toBe(DEFAULT_WORKLOAD.label)
    expect(host.textContent).toContain(`Based on ${DEFAULT_WORKLOAD.label}`)
    await editNumber('hybrid-average-input', String(DEFAULT_WORKLOAD.isl + 1))
    expect(host.querySelector('#hybrid-profile button[aria-pressed="true"]')).toBeNull()
    expect(host.textContent).not.toContain(`Based on ${DEFAULT_WORKLOAD.label}`)
  })

  it('keeps defaults and makes advanced settings secondary', async () => {
    await render()
    expect(host.querySelector('h1')?.textContent).toBe('Hybrid savings')
    expect(host.querySelector<HTMLInputElement>('#hybrid-input-tokens')?.value).toBe('2,400,000,000')
    expect(host.querySelector<HTMLInputElement>('#hybrid-output-tokens')?.value).toBe('150,000,000')
    expect(host.textContent).not.toContain('Select a model from the live catalogue')
    expect(host.querySelector('[aria-expanded="true"]')).toBeNull()
    expect(host.textContent).toContain('730 hours/month')
    expect(host.textContent).toContain('2,048 input / 128 output')
  })

  it('uses Recommend-style workload buttons and opens settings without showing a token-mix notice', async () => {
    await render()
    await click('Default')
    await act(async () => host.querySelector<HTMLButtonElement>('#hybrid-workload-toggle')!.click())
    const group = host.querySelector('#hybrid-profile')!
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(button => button.textContent)).toEqual([DEFAULT_WORKLOAD.label, ...appConfig.workloadPresets.map(preset => preset.label)])
    expect(group.getAttribute('role')).toBe('group')
    expect(buttons[0].classList.contains('pf-m-secondary')).toBe(true)
    expect(buttons.slice(1).every(button => button.classList.contains('pf-m-tertiary'))).toBe(true)
    for (const button of buttons) {
      expect(button.type).toBe('button')
      await act(async () => button.click())
      expect(button.getAttribute('aria-pressed')).toBe('true')
      expect(button.classList.contains('pf-m-secondary')).toBe(true)
      expect(buttons.filter(item => item.getAttribute('aria-pressed') === 'true')).toHaveLength(1)
      expect(host.querySelector<HTMLDivElement>('#hybrid-advanced-workload')!.hidden).toBe(false)
      expect(host.textContent).not.toContain('Token mix differs from the average request')
      expect(host.querySelector<HTMLInputElement>('#hybrid-input-tokens')!.value).toBe('2,400,000,000')
      expect(host.querySelector<HTMLInputElement>('#hybrid-output-tokens')!.value).toBe('150,000,000')
      await act(async () => host.querySelector<HTMLButtonElement>('#hybrid-workload-toggle')!.click())
      expect(host.querySelector<HTMLDivElement>('#hybrid-advanced-workload')!.hidden).toBe(true)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('offers the shared concurrency presets and applies the chosen value', async () => {
    await render()
    const group = host.querySelector<HTMLElement>('[aria-label="Concurrency"]')!
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(button => button.textContent)).toEqual(appConfig.concurrencyPresets.map(preset => preset.label))
    expect(buttons.every(button => button.classList.contains('pf-m-tertiary'))).toBe(true)
    expect(buttons.every(button => button.getAttribute('aria-pressed') === 'false')).toBe(true)
    expect(buttons.every(button => button.classList.contains('gc-preset-button'))).toBe(true)

    await click('X-Small (2)')
    expect(group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.textContent).toBe('X-Small (2)')
    expect(host.querySelector<HTMLInputElement>('#hybrid-concurrency')!.value).toBe('2')

    await click('Adjust')
    await editNumber('hybrid-concurrency', '5')
    expect(group.querySelector('button[aria-pressed="true"]')).toBeNull()
    expect(host.querySelector<HTMLInputElement>('#hybrid-concurrency')!.value).toBe('5')

    await editNumber('hybrid-concurrency', '2')
    expect(group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.textContent).toBe('X-Small (2)')

    await click('X-Small (2)')
    expect(group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.textContent).toBe('X-Small (2)')
    expect(host.querySelector<HTMLInputElement>('#hybrid-concurrency')!.value).toBe('2')

    await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({ target_concurrency: 2 })
  })

  it.each([DEFAULT_WORKLOAD, ...appConfig.workloadPresets])('applies token lengths and prefix for $label without changing the other workload settings', async preset => {
    const presetPrefix = preset.prefix ?? 0
    vi.mocked(readRecommendStream).mockResolvedValue({ ...sizing, performance: { ttftLatencyMs: 100, tpotMs: 10 } } as RecommendResponse)
    await render(); await click('Adjust')
    await editNumber('hybrid-ttft', '900')
    await editNumber('hybrid-tpot', '25')
    await editNumber('hybrid-concurrency', '3')
    await editNumber('hybrid-prefix', '64')
    await editNumber('hybrid-active-hours', '200')
    await editNumber('hybrid-peak', '2')
    await select('hybrid-billing-mode', 'always-on')
    await click(preset.label)
    for (const [id, value] of [
      ['hybrid-average-input', preset.isl], ['hybrid-average-output', preset.osl],
    ] as const) expect(host.querySelector<HTMLInputElement>('#' + id)!.value).toBe(String(value))
    expect(host.querySelector<HTMLInputElement>('#hybrid-ttft')!.value).toBe('900')
    expect(host.querySelector<HTMLInputElement>('#hybrid-tpot')!.value).toBe('25')
    expect(host.querySelector<HTMLInputElement>('#hybrid-concurrency')!.value).toBe('3')
    expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe(String(presetPrefix))
    expect(host.querySelector<HTMLInputElement>('#hybrid-active-hours')!.value).toBe('200')
    expect(host.querySelector<HTMLInputElement>('#hybrid-peak')!.value).toBe('2')
    expect(host.querySelector<HTMLSelectElement>('#hybrid-billing-mode')!.value).toBe('always-on')
    expect(host.querySelector<HTMLInputElement>('#hybrid-input-tokens')!.value).toBe('2,400,000,000')
    expect(host.querySelector<HTMLInputElement>('#hybrid-output-tokens')!.value).toBe('150,000,000')
    await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      isl: preset.isl, osl: preset.osl, ttft: 900, tpot: 25,
      target_concurrency: 3, prefix: presetPrefix,
    })
    await click('Data and assumptions')
    const reference = [...host.querySelectorAll('dt')].find(term => term.textContent === 'Concurrency target')!
    expect(reference.nextElementSibling!.textContent).toBe('3 concurrent requests')
    expect(host.textContent).toContain('Monthly cost breakdown')
  })

  it('shows the actual default and edited sizing concurrency in calculation details', async () => {
    await render(); await click('Data and assumptions')
    const reference = () => [...host.querySelectorAll('dt')]
      .find(term => term.textContent === 'Concurrency target')!.nextElementSibling!.textContent
    expect(reference()).toBe('1 concurrent request')
    await click('Adjust')
    await editNumber('hybrid-concurrency', '64')
    expect(reference()).toBe('64 concurrent requests')
    await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({ target_concurrency: 64 })
  })

  it('invalidates previous results when concurrency or prefix settings change', async () => {
    await render(); await click('Calculate'); await click('Adjust')
    await editNumber('hybrid-concurrency', '2')
    expect(host.textContent).toContain('Inputs changed')
    await click('Calculate')
    expect(host.textContent).not.toContain('Inputs changed')
    await editNumber('hybrid-prefix', '128')
    expect(host.textContent).toContain('Inputs changed')
    await click('Calculate')
    const payload = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    expect(payload).toMatchObject({ target_concurrency: 2, prefix: 128 })
  })

  it('blocks fractional concurrency and a cached prefix longer than the input', async () => {
    await render(); await click('Default')
    await editNumber('hybrid-concurrency', '1.5')
    const calculate = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Calculate')!
    expect(calculate.disabled).toBe(true)
    expect(host.textContent).toContain('Concurrency must be a positive whole number')
    await editNumber('hybrid-concurrency', '1')
    await editNumber('hybrid-prefix', '1024')
    await editNumber('hybrid-average-input', '512')
    expect(calculate.disabled).toBe(true)
    await editNumber('hybrid-prefix', '512')
    expect(calculate.disabled).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('offers all matched providers and genuinely selectable independent hardware', async () => {
    await render(); await click('Calculate')
    const providers = await comboOptions('hybrid-hosted-provider')
    expect(providers).toHaveLength(4)
    expect(providers[0].textContent).toContain('first')
    expect(providers.map(option => option.textContent)).toEqual([
      'first$270/month API usage · cheapest', 'second$540/month API usage',
      'third$810/month API usage', 'fourth$1,080/month API usage',
    ])
    const rented = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!
    const owned = host.querySelector<HTMLInputElement>('#hybrid-owned-configuration')!
    expect(rented.value).toContain('Automatic')
    expect(owned.value).toContain('Automatic')
    const rentedItems = await comboOptions('hybrid-rented-configuration')
    const ownedItems = await comboOptions('hybrid-owned-configuration')
    expect(rentedItems.length).toBeGreaterThan(2)
    expect(rentedItems.slice(1).every(option => option.textContent?.includes('/ 1M output tokens'))).toBe(true)
    expect(ownedItems.slice(1).every(option => option.textContent?.includes('/ 1M output tokens'))).toBe(true)
    expect(rentedItems.slice(1).some(option => option.textContent?.includes('/mo'))).toBe(false)
    expect(ownedItems.slice(1).some(option => option.textContent?.includes('/mo'))).toBe(false)
    expect(rentedItems.slice(1).some(option => option.textContent?.includes('Estimated') || option.textContent?.includes('requested'))).toBe(false)
    expect(ownedItems.slice(1).some(option => option.textContent?.includes('Estimated') || option.textContent?.includes('requested'))).toBe(false)
    const rentedAutomaticLabel = rentedItems[0].textContent
    const ownedAutomaticLabel = ownedItems[0].textContent
    expect(rentedAutomaticLabel).toContain('NVIDIA L40S')
    expect(ownedAutomaticLabel).toContain('NVIDIA L40S')
    const originalCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    await chooseComboOption('hybrid-hosted-provider', 3)
    const hostedCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(hostedCosts[0]).not.toBe(originalCosts[0])
    expect(hostedCosts.slice(1)).toEqual(originalCosts.slice(1))
    await chooseComboOption('hybrid-rented-configuration', rentedItems.length - 1)
    const rentedCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    expect(rentedCosts[1]).not.toBe(hostedCosts[1])
    expect(rentedCosts[2]).toBe(hostedCosts[2])
    expect(owned.value).toContain('Automatic')
    expect((await comboOptions('hybrid-rented-configuration'))[0].textContent).toBe(rentedAutomaticLabel)
    await act(async () => rented.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    const pin = rented.value
    await chooseComboOption('hybrid-owned-configuration', ownedItems.length - 1)
    expect(rented.value).toBe(pin)
    expect((await comboOptions('hybrid-owned-configuration'))[0].textContent).toBe(ownedAutomaticLabel)
    await act(async () => owned.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await select('hybrid-cost-view', 'marginal')
    expect(rented.value).toBe(pin)
    expect([...host.querySelectorAll('[class*="costValue"]')][0].textContent).not.toBe(rentedCosts[0])
    const rentedMarginalItems = await comboOptions('hybrid-rented-configuration')
    expect(rentedMarginalItems.at(-1)?.textContent).not.toBe(rentedItems.at(-1)?.textContent)
    expect(host.textContent).toContain('Lowest estimated cost')
  })

  it('updates provider token-usage prices and cheapest order for the entered token mix, independently of the TCO view', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [models[0], { ...models[1], price_per_m_output: 0.01 }] })
    await render(); await click('Calculate')
    let options = await comboOptions('hybrid-hosted-provider')
    expect(options.map(option => option.textContent)).toEqual(['first$270/month API usage · cheapest', 'second$481.5/month API usage'])
    await select('hybrid-cost-view', 'marginal')
    options = await comboOptions('hybrid-hosted-provider')
    expect(options.map(option => option.textContent)).toEqual(['first$270/month API usage · cheapest', 'second$481.5/month API usage'])
    await editNumber('hybrid-input-tokens', '1000000')
    await editNumber('hybrid-output-tokens', '20000000')
    await click('Calculate')
    options = await comboOptions('hybrid-hosted-provider')
    expect(options.map(option => option.textContent)).toEqual(['second$0.4/month API usage · cheapest', 'first$4.1/month API usage'])
  })

  it('searches hardware details and supports keyboard selection and automatic reset without flipping or re-sizing', async () => {
    await render(); await click('Calculate'); await click('Cost vs workload (break-even analysis)')
    const input = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!
    const originalCosts = [...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)
    const calls = vi.mocked(readRecommendStream).mock.calls.length
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'EC2 g6e.xlarge')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const options = document.querySelectorAll<HTMLElement>('[id^="hybrid-rented-configuration-opt-"]')
    expect(options).toHaveLength(1)
    expect(options[0].textContent).toContain('EC2 g6e.xlarge')
    expect(host.contains(options[0])).toBe(false) // Portal menu stays outside the animated card.
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(input.value).toContain('NVIDIA L40S')
    expect(input.value).not.toContain('Automatic')
    expect(host.querySelectorAll('[class*="costBack"][aria-hidden="false"]')).toHaveLength(0)
    expect(vi.mocked(readRecommendStream).mock.calls.length).toBe(calls)
    const clear = input.closest('[class*="wrapper"]')!.querySelector<HTMLButtonElement>('button[aria-label="Clear selection"]')!
    await act(async () => clear.click())
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(input.value).toContain('Automatic')
    expect([...host.querySelectorAll('[class*="costValue"]')].map(element => element.textContent)).toEqual(originalCosts)
  })

  it('shows no fabricated configuration when live sizing fails', async () => {
    vi.mocked(readRecommendStream).mockResolvedValue({ status: 'failed', requestId: 'bad', error: { code: 'NO_FIT', message: 'No fit' } })
    await render(); await click('Calculate')
    expect(host.textContent).toContain('Hardware sizing unavailable')
    expect(host.textContent).toContain('NVIDIA L40S')
    expect(host.textContent).toContain('No configuration with vLLM meets this workload for Qwen/Qwen3-8B.')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(1)
    expect(host.querySelector('#hybrid-rented-configuration')).toBeNull()
  })

  it('shows no results on load and publishes the first priced path while other systems are pending', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      ...catalog.gpuOptions, { ...catalog.gpuOptions[0], label: 'Other GPU', systemId: 'other' },
    ] })
    vi.mocked(useInfrastructureOffers).mockReturnValue({ ...TEST_OFFERS,
      purchased: TEST_OFFERS.purchased.map(offer => ({ ...offer, systemId: 'other' })),
      isLoading: false, error: null, stale: false,
    })
    let completeRental!: (result: RecommendResponse) => void
    let completePurchase!: (result: RecommendResponse) => void
    vi.mocked(readRecommendStream)
      .mockReturnValueOnce(new Promise(resolve => { completeRental = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { completePurchase = resolve }))
    await render()
    const comparison = () => host.querySelector('[aria-label="Cost comparison"]')
    expect(comparison()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    await click('Calculate')
    expect(comparison()).toBeNull()
    expect(host.textContent).toContain('Calculating configurations')
    await act(async () => completeRental(sizing))
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).toBeNull()
    expect(comparison()!.textContent).toContain('Sizing hardware… 1 of 2 GPU systems checked.')
    await act(async () => completePurchase({ status: 'failed', requestId: 'timeout', error: { code: 'AISIM_TIMEOUT', message: 'Timed out' } }))
    expect(host.textContent).toContain('Comparison available. 1 of 2 GPU systems were sized and priced. 1 could not be sized.')
    expect(host.textContent).not.toContain('One GPU system could not be sized')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(2)
    expect([...host.querySelectorAll('button')].filter(button => button.textContent === 'Size the systems without a result')).toHaveLength(1)
    await click('Size the systems without a result')
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).not.toBeNull()
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(3)
    expect(host.textContent).not.toContain('could not be sized')
    const requests = vi.mocked(fetch).mock.calls.map(([, init]) => init!.body)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual(requests[1])
  })

  it('can retry a partial run with unchanged inputs even when both hardware cards have prices', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      ...catalog.gpuOptions, { ...catalog.gpuOptions[0], label: 'Other GPU', systemId: 'other' },
    ] })
    vi.mocked(readRecommendStream).mockResolvedValueOnce(sizing).mockResolvedValueOnce({
      status: 'failed', requestId: 'timeout', error: { code: 'AISIM_TIMEOUT', message: 'Timed out' },
    })

    await render(); await click('Calculate')
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).not.toBeNull()
    expect(host.textContent).toContain('1 could not be sized')
    const initial = vi.mocked(fetch).mock.calls.map(([, init]) => init!.body)
    expect(initial).toHaveLength(2)
    await click('Size the systems without a result')
    expect(vi.mocked(fetch).mock.calls.slice(2).map(([, init]) => init!.body)).toEqual([initial[1]])
    expect(host.textContent).not.toContain('could not be sized')
  })

  it('says a cancelled run is incomplete, keeps the systems that finished and can run them all again', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      ...catalog.gpuOptions, { ...catalog.gpuOptions[0], label: 'Other GPU', systemId: 'other' },
    ] })
    vi.mocked(readRecommendStream)
      .mockResolvedValueOnce(sizing)
      .mockReturnValueOnce(new Promise(() => {}))
    await render(); await click('Calculate')
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    await click('Cancel')
    expect(host.textContent).toContain('Sizing was cancelled')
    expect(host.textContent).toContain('Showing the 1 of 2 GPU systems that finished')
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    vi.mocked(readRecommendStream).mockResolvedValue(sizing)
    await click('Calculate all systems')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4)
    expect(host.textContent).not.toContain('Sizing was cancelled')
  })

  it('sizes every system without a result on retry after a cancelled run, and counts against the whole run', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      ...catalog.gpuOptions,
      { ...catalog.gpuOptions[0], label: 'GPU B', systemId: 'b' },
      { ...catalog.gpuOptions[0], label: 'GPU C', systemId: 'c' },
    ] })
    vi.mocked(readRecommendStream)
      .mockResolvedValueOnce(sizing)
      .mockResolvedValueOnce({ status: 'failed', requestId: 'b', error: { code: 'AISIM_TIMEOUT', message: 'Timed out' } })
      .mockReturnValueOnce(new Promise(() => {}))
    await render(); await click('Calculate')
    await click('Cancel')
    expect(host.textContent).toContain('Showing the 1 of 3 GPU systems that finished')

    vi.mocked(readRecommendStream).mockResolvedValue(sizing)
    await click('Size the systems without a result')

    const retried = vi.mocked(fetch).mock.calls.slice(3).map(([, init]) => JSON.parse(init!.body as string).system)
    expect(retried.sort()).toEqual(['b', 'c'])
    expect(host.textContent).not.toContain('Sizing was cancelled')
    expect(host.textContent).not.toContain('could not be sized')
  })

  it('can size just the remaining systems after a cancelled run', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      ...catalog.gpuOptions, { ...catalog.gpuOptions[0], label: 'Other GPU', systemId: 'other' },
    ] })
    vi.mocked(readRecommendStream).mockResolvedValueOnce(sizing).mockReturnValueOnce(new Promise(() => {}))
    await render(); await click('Calculate'); await click('Cancel')
    vi.mocked(readRecommendStream).mockResolvedValue(sizing)

    await click('Size the remaining systems')

    expect(vi.mocked(fetch).mock.calls.slice(2).map(([, init]) => JSON.parse(init!.body as string).system)).toEqual(['other'])
    expect(host.textContent).not.toContain('Sizing was cancelled')
  })

  it('explains why sizing cannot start when the catalog has no matching hardware', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [] })
    await render()
    expect([...host.querySelectorAll('[role="status"]')].filter(node => node.textContent === 'No GPU systems support the selected simulator and backend settings.')).toHaveLength(1)
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true)
    expect(host.querySelector('[aria-label="Cost comparison"]')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sizes systems with prices first without dropping unpriced systems', async () => {
    const catalog = vi.mocked(useCatalog)()
    vi.mocked(useCatalog).mockReturnValue({ ...catalog, gpuOptions: [
      { ...catalog.gpuOptions[0], systemId: 'unpriced' }, ...catalog.gpuOptions,
    ] })
    await render(); await click('Calculate')
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string).system)).toEqual(['l40s', 'unpriced'])
  })

  it('clears a timed-out result on retry and fills both hardware cards without changing targets', async () => {
    const message = 'The recommendation search reached its time budget after 2 GPU window(s) (up to 32 GPUs) without a feasible configuration.'
    vi.mocked(readRecommendStream).mockResolvedValueOnce({ status: 'failed', requestId: 'budget', error: { code: 'AISIM_TIMEOUT', message } })
    await render()
    await click('RAG / Search')
    await editNumber('hybrid-tpot', '30.5')
    await click('Calculate')
    expect(host.textContent).toContain('The search timed out on 1 of 1 GPU systems.')
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(1)
    expect(host.textContent).toContain('No hardware configuration was verified for this workload.')
    await click('Retry the failed system')
    const requests = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string))
    expect(requests).toEqual([requests[0], requests[0]])
    expect(requests[0]).toMatchObject({ tpot: 30.5 })
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).not.toBeNull()
    expect(host.textContent).not.toContain('Hardware sizing unavailable')
  })

  it('explains an unverified latency target and opens its settings without silently changing the workload', async () => {
    const message = 'The recommendation search reached its time budget without a feasible configuration.'
    vi.mocked(readRecommendStream).mockResolvedValueOnce({ status: 'failed', requestId: 'budget', error: { code: 'AISIM_TIMEOUT', message } })
    await render()
    await editNumber('hybrid-concurrency', '100')
    await click('Calculate')
    expect(host.textContent).toContain('a first token within 1 s and each following token within 30 ms at 100 concurrent requests')
    expect(host.textContent).toContain('A timeout leaves those systems unverified; it does not rule them out.')
    expect(host.textContent).toContain('NVIDIA L40S')
    await click('Review sizing targets')
    expect(host.querySelector('#hybrid-workload-toggle')?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector<HTMLInputElement>('#hybrid-ttft')?.value).toBe('1000')
    expect(host.querySelector<HTMLInputElement>('#hybrid-concurrency')?.value).toBe('100')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })

  it('does not recommend changing latency targets when the simulator service is unavailable', async () => {
    vi.mocked(readRecommendStream).mockResolvedValueOnce({
      status: 'failed', requestId: 'outage', error: { code: 'AISIM_UNAVAILABLE', message: 'The simulator is unreachable.' },
    })
    await render(); await click('Calculate')
    expect(host.textContent).toContain('The sizing service did not return a usable configuration.')
    expect(host.textContent).not.toContain('Review sizing targets')
  })

  it('keeps the failed run model in the alert after the form is edited', async () => {
    vi.mocked(readRecommendStream).mockResolvedValue({ status: 'failed', requestId: 'bad', error: { code: 'NO_FIT', message: 'No fit' } })
    await render(); await click('Calculate')
    const input = host.querySelector<HTMLInputElement>('#hybrid-model')!
    await act(async () => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'unpriced/model')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    const alerts = [...host.querySelectorAll('.pf-v6-c-alert')].map(alert => alert.textContent).join(' ')
    expect(alerts).toContain('for Qwen/Qwen3-8B')
    expect(alerts).not.toContain('for unpriced/model')
  })

  it('hides stale results, preserves a valid manual choice and resets an ineligible one', async () => {
    await render(); await click('Calculate')
    const rented = host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!
    await chooseComboOption('hybrid-rented-configuration', 'EC2 g6e.xlarge')
    const pin = rented.value
    await click('RAG / Search')
    expect(host.textContent).toContain('Inputs changed')
    expect(host.querySelector('#hybrid-rented-configuration')).toBeNull()
    await click('Calculate')
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toBe(pin)
    expect(host.textContent).toContain('EC2 g6e.xlarge')
    vi.mocked(readRecommendStream).mockResolvedValue({
      ...sizing, recommendation: { gpusPerReplica: 8, replicasNeeded: 1 },
    } as RecommendResponse)
    await click('Coding agent'); await click('Calculate')
    expect(host.querySelector<HTMLInputElement>('#hybrid-rented-configuration')!.value).toContain('Automatic')
  })

  it('shows missing rented and purchased coverage instead of inventing prices', async () => {
    vi.mocked(readRecommendStream).mockResolvedValue({
      ...sizing, recommendation: { gpusPerReplica: 1024, replicasNeeded: 1 },
    } as RecommendResponse)
    await render(); await click('Calculate')
    expect(host.textContent).toContain('No sized configuration has an eligible complete cloud offer')
    expect(host.textContent).toContain('No sized configuration has an eligible complete-server purchase price')
    expect(host.querySelector('#hybrid-rented-configuration')).toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).toBeNull()
  })

  it('shows the calculator and enables pricing requests with experimental costings off', async () => {
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), costingsEnabled: false })
    await render()
    expect(host.textContent).not.toContain('Enable experimental costings')
    expect(host.querySelector('form')).not.toBeNull()
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false)
    expect(useCostings).toHaveBeenCalledWith(true, 'merged', 'models')
    expect(useInfrastructureOffers).toHaveBeenCalledWith(true)
  })

  it('says how many hosted records were left out because their price terms are unreadable', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), rejectedModels: 2 })
    await render(); await click('Data and assumptions')
    expect(host.textContent).toContain('Skipped hosted records2 with price terms this build cannot read')
  })

  it('prices hardware independently when there is no compatible hosted offer', async () => {
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [] })
    await render(); await click('Calculate')
    expect(host.textContent).toContain('Hosted comparison unavailable')
    expect([...host.querySelectorAll('button')].find(button => button.textContent === 'Calculate')?.disabled).toBe(false)
    expect(host.querySelector('#hybrid-rented-configuration')).not.toBeNull()
    expect(host.querySelector('#hybrid-owned-configuration')).not.toBeNull()
    expect(host.querySelectorAll('[class*="costValue"]')).toHaveLength(2)
  })
})

describe('hybrid savings shared view', () => {
  it('loads prefix=64 without submitting and sends the same sizing prefix', async () => {
    window.history.replaceState({}, '', '/hybrid-savings?v=1&prefix=64')
    navigation.search = window.location.search
    await render(); await click('Adjust')
    expect(host.querySelector<HTMLInputElement>('#hybrid-prefix')!.value).toBe('64')
    expect(fetch).not.toHaveBeenCalled()
    await click('Calculate')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({ prefix: 64 })
  })

  describe('hosted cache counts and shared views', () => {
    const cachedOffer = () => ({ ...models[0], billing: { currency: 'USD' as const, request_price: 0,
      input_cache_read_per_million: 0, input_cache_write_per_million: 0.15, overrides: [], unsupported: [] } })
    const readCount = () => host.querySelector<HTMLInputElement>('#hybrid-hosted-cache-read')!.value
    const writeCount = () => host.querySelector<HTMLInputElement>('#hybrid-hosted-cache-write')!.value

    it('treats a change of provider after a cache-only link as a real change of offer', async () => {
      vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [cachedOffer(), ...models.slice(1)] })
      await render(); await click('Calculate')
      // The offer is already resolved when the link arrives, so its counts belong to it.
      window.history.replaceState({}, '', `/hybrid-savings?v=1&prefix=${DEFAULT_WORKLOAD.prefix ?? 0}&hostedOffer=${encodeURIComponent(offerKey(0))}&hostedCacheReadTokens=1000000000`)
      navigation.search = window.location.search
      await render()
      expect(readCount()).toBe('1,000,000,000')

      await chooseComboOption('hybrid-hosted-provider', 1)

      expect(host.textContent).toContain('Cache counts were reset because the hosted offer changed.')
      await chooseComboOption('hybrid-hosted-provider', 0)
      expect(readCount()).toBe('0')
    })

    const cachedAt = (index: number) => ({ ...models[index], billing: { currency: 'USD' as const, request_price: 0,
      input_cache_read_per_million: 0.01 * (index + 1), input_cache_write_per_million: 0.15 * (index + 1), overrides: [], unsupported: [] } })
    const offerKey = (index: number) => `${models[index].provider}::${models[index].id.toLowerCase()}::`
    const withCachedOffers = () => vi.mocked(useCostings).mockReturnValue({
      ...vi.mocked(useCostings)(true), models: models.map((_, index) => cachedAt(index)),
    })

    it('names the selected hosted offer in a link, so counts price the offer they were entered for', async () => {
      withCachedOffers()
      const writeText = vi.fn(async (_text: string) => undefined)
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
      await render(); await click('Calculate')
      await chooseComboOption('hybrid-hosted-provider', 1)
      await editNumber('hybrid-hosted-cache-read', '1000000000')

      await click('Copy link')

      const params = new URL(String(writeText.mock.calls.at(-1)![0])).searchParams
      expect(params.get('hostedOffer')).toBe(offerKey(1))
      expect(params.get('hostedCacheReadTokens')).toBe('1000000000')
    })

    it('leaves the offer out of a link that has no provider choice and no counts', async () => {
      withCachedOffers()
      const writeText = vi.fn(async (_text: string) => undefined)
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
      await render(); await click('Calculate')

      await click('Copy link')

      expect(new URL(String(writeText.mock.calls.at(-1)![0])).searchParams.has('hostedOffer')).toBe(false)
    })

    it('restores the offer a link names before applying its cache counts', async () => {
      withCachedOffers()
      window.history.replaceState({}, '', `/hybrid-savings?v=1&hostedOffer=${encodeURIComponent(offerKey(1))}&hostedCacheReadTokens=1000000000`)
      navigation.search = window.location.search
      await render(); await click('Calculate')

      expect(host.querySelector<HTMLInputElement>('#hybrid-hosted-provider')!.value).toContain('second')
      expect(readCount()).toBe('1,000,000,000')
      expect(host.textContent).not.toContain('Cache counts were reset')
    })

    it('does not apply linked counts when the offer the link names is no longer listed', async () => {
      withCachedOffers()
      window.history.replaceState({}, '', `/hybrid-savings?v=1&hostedOffer=${encodeURIComponent('gone::qwen/qwen3-8b::')}&hostedCacheReadTokens=1000000000`)
      navigation.search = window.location.search
      await render(); await click('Calculate')

      expect(readCount()).toBe('0')
      expect(host.textContent).toContain('Cache counts were reset because the hosted offer changed.')
    })

    it('does not apply linked counts when the link names no hosted offer, and says so', async () => {
      withCachedOffers()
      window.history.replaceState({}, '', '/hybrid-savings?v=1&hostedCacheReadTokens=1000000000&hostedCacheWriteTokens=200000000')
      navigation.search = window.location.search
      await render(); await click('Calculate')

      expect(host.textContent).toContain('Cache counts in the link were not applied because it names no hosted offer.')
      expect(readCount()).toBe('0')
      expect(writeCount()).toBe('0')
    })

    it('clears the notice once the reader enters counts for an offer', async () => {
      withCachedOffers()
      window.history.replaceState({}, '', '/hybrid-savings?v=1&hostedCacheReadTokens=1000000000')
      navigation.search = window.location.search
      await render(); await click('Calculate')
      expect(host.textContent).toContain('names no hosted offer')

      await editNumber('hybrid-hosted-cache-read', '5000')

      expect(host.textContent).not.toContain('names no hosted offer')
      expect(readCount()).toBe('5,000')
    })

    it('clears counts the next link leaves out instead of keeping the previous ones', async () => {
      vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [cachedOffer(), ...models.slice(1)] })
      window.history.replaceState({}, '', `/hybrid-savings?v=1&hostedOffer=${encodeURIComponent(offerKey(0))}&hostedCacheReadTokens=1000000000&hostedCacheWriteTokens=200000000`)
      navigation.search = window.location.search
      await render(); await click('Calculate')
      expect(writeCount()).toBe('200,000,000')

      window.history.replaceState({}, '', `/hybrid-savings?v=1&hostedOffer=${encodeURIComponent(offerKey(0))}&hostedCacheReadTokens=500000000`)
      navigation.search = window.location.search
      await render()

      expect(readCount()).toBe('500,000,000')
      expect(writeCount()).toBe('0')
    })
  })

  it('applies hosted cache counts from a link to the resolved offer once prices are available', async () => {
    const cachedOffer = { ...models[0], billing: { currency: 'USD' as const, request_price: 0,
      input_cache_read_per_million: 0, input_cache_write_per_million: 0.15, overrides: [], unsupported: [] } }
    vi.mocked(useCostings).mockReturnValue({ ...vi.mocked(useCostings)(true), models: [cachedOffer, ...models.slice(1)] })
    window.history.replaceState({}, '', `/hybrid-savings?v=1&hostedOffer=${encodeURIComponent('first::qwen/qwen3-8b::')}&hostedCacheReadTokens=1000000000&hostedCacheWriteTokens=200000000`)
    navigation.search = window.location.search
    await render(); await click('Calculate')
    expect(host.querySelector<HTMLInputElement>('#hybrid-hosted-cache-read')!.value).toBe('1,000,000,000')
    expect(host.querySelector<HTMLInputElement>('#hybrid-hosted-cache-write')!.value).toBe('200,000,000')
    expect(host.textContent).not.toContain('Cache counts were reset')
    expect(host.textContent).toContain('Cache-write input tokens')
  })

  it('hydrates the view from a link and reports what it ignored', async () => {
    window.history.replaceState(
      {},
      '',
      '/hybrid-savings?v=1&model=Qwen%2FQwen3-8B&monthlyInputTokens=5000000&monthlyOutputTokens=1000000&nope=1',
    )
    navigation.search = window.location.search
    await render()

    expect(host.querySelector<HTMLInputElement>('#hybrid-model')!.value).toBe('Qwen/Qwen3-8B')
    expect(
      host.querySelector<HTMLInputElement>('#hybrid-input-tokens')!.value.replace(/,/g, ''),
    ).toBe('5000000')
    expect(host.textContent).toContain('Ignored unknown parameter "nope"')
  })
})
