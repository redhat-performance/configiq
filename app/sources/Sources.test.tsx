// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Sources from './Sources'
import { useSettings } from '@/contexts/SettingsContext'
import { useCostings } from '@/lib/hooks/useCostings'
import { CostAssumptionsProvider, COST_ASSUMPTIONS_STORAGE_KEY } from '@/contexts/CostAssumptionsContext'

vi.mock('@/contexts/SettingsContext', async importOriginal => ({
  ...await importOriginal<typeof import('@/contexts/SettingsContext')>(), useSettings: vi.fn(),
}))
vi.mock('@/lib/hooks/useCostings', () => ({ useCostings: vi.fn() }))

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  vi.mocked(useSettings).mockReturnValue({
    hydrated: true, defaultModel: '', defaultSystem: '', hfToken: '', backendVersion: '', inferenceBackend: 'vllm', simulator: 'aisim',
    costingsEnabled: false, deploymentTarget: null, defaultDeploymentTarget: null, preferredCloudProvider: null, pricingSource: 'merged',
    setDefaultModel: vi.fn(), setDefaultSystem: vi.fn(), setHfToken: vi.fn(), setInferenceBackend: vi.fn(), setSimulator: vi.fn(), setBackendVersion: vi.fn(),
    setCostingsEnabled: vi.fn(), setDeploymentTarget: vi.fn(), setPreferredCloudProvider: vi.fn(), setPricingSource: vi.fn(),
    recipesIncludeOlder: false, recipesIncludeNewer: false, setRecipesIncludeOlder: vi.fn(), setRecipesIncludeNewer: vi.fn(),
    applyViewForSession: vi.fn(),
  })
  vi.mocked(useCostings).mockReturnValue({
    models: [], health: null, modelsUpdatedAt: null, modelsStale: false, isLoading: false, error: null,
    gpuCloudRates: new Map(), gpuHardwareCosts: new Map(),
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })
async function render() { await act(async () => root.render(<CostAssumptionsProvider><Sources /></CostAssumptionsProvider>)) }
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find(element => element.textContent === text)!
  expect(button).toBeTruthy()
  await act(async () => button.click())
}

describe('Sources shared assumptions', () => {
  it('shows live sources and one assumptions editor without the experimental toggle', async () => {
    await render()
    expect(host.textContent).toContain('Pricing data sources')
    expect(host.textContent).not.toContain('Costings features are disabled')
    expect(host.querySelectorAll('#cost-assumptions')).toHaveLength(1)
    expect(useCostings).toHaveBeenCalledWith(true, 'merged')
    expect(fetch).toHaveBeenCalled()
  })
  it('allows editing and resetting saved overrides', async () => {
    localStorage.setItem(COST_ASSUMPTIONS_STORAGE_KEY, JSON.stringify({ hardwareLifeYears: 6 }))
    await render(); await click('Purchased hardware')
    const field = host.querySelector<HTMLInputElement>('#cost-assumption-hardwareLifeYears')!
    expect(field.value).toBe('6')
    await act(async () => {
      field.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '7')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => field.blur())
    expect(JSON.parse(localStorage.getItem(COST_ASSUMPTIONS_STORAGE_KEY)!)).toEqual({ hardwareLifeYears: 7 })
    await click('Reset assumptions'); await click('Purchased hardware')
    expect(host.querySelector<HTMLInputElement>('#cost-assumption-hardwareLifeYears')!.value).toBe('4')
    expect(JSON.parse(localStorage.getItem(COST_ASSUMPTIONS_STORAGE_KEY)!)).toEqual({})
  })
})

describe('Sources cloud provider preference', () => {
  const rate = { on_demand: 1, reserved_1yr: null, reserved_3yr: null, spot_median: null, rate_basis: 'gpu_hour' as const, gpus_per_instance: 1 }

  it('shows provider names as written and keeps the stored preference on the provider id', async () => {
    const setPreferredCloudProvider = vi.fn()
    vi.mocked(useSettings).mockReturnValue({ ...vi.mocked(useSettings)(), setPreferredCloudProvider })
    vi.mocked(useCostings).mockReturnValue({
      ...vi.mocked(useCostings)(true, 'merged'),
      gpuCloudRates: new Map([['h100_sxm', {
        'aws.us-east-1': rate, 'azure.eastus': rate, 'ibmcloud.us-south': rate, 'ibmcloud.eu-de': rate, 'vastai.marketplace': rate,
      }]]),
    })
    await render()
    const groups = [...host.querySelectorAll('button[aria-expanded]')].map(button => button.textContent ?? '')
    expect(groups).toEqual(expect.arrayContaining([
      expect.stringContaining('IBM Cloud'), expect.stringContaining('Vast.ai'), expect.stringContaining('Azure'),
    ]))
    expect(groups.some(group => /IBMCLOUD|VASTAI/.test(group))).toBe(false)
    expect(groups.find(group => group.includes('IBM Cloud'))).toContain('2 regions')

    await click(groups.find(group => group.includes('IBM Cloud'))!)
    await click('us-south')
    expect(setPreferredCloudProvider).toHaveBeenCalledWith('ibmcloud.us-south')
  })
})
