// @vitest-environment happy-dom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getConfigurationOptions } from '@/lib/validation/benchmark-dataset'
import BenchmarkComparisonPage from './Compare'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({
    hydrated: true,
    defaultModel: 'org/model',
    defaultSystem: 'H200',
    inferenceBackend: 'vllm',
    backendVersion: '0.31.0',
    simulator: 'aisimulate',
  }),
}))

vi.mock('@/lib/hooks/useCatalog', () => ({
  useCatalog: () => ({
    gpuOptions: [],
    modelOptions: ['org/model'],
    modelSpecs: new Map([['org/model', { num_experts: 4 }]]),
    simulatorSupport: {},
    simulators: [],
    isLoading: false,
    error: null,
  }),
}))

const [configuration] = getConfigurationOptions([{
  benchmark_source: 'redhat',
  version: 'vLLM-0.31.0',
  backend: 'vllm',
  backend_version: '0.31.0',
  precision: 'FP16',
  pp: 2,
  dp: 3,
  moe_tp_size: 1,
  moe_ep_size: 3,
  request_type: '/v1/chat/completions',
  turns: 1,
}])

const source = {
  id: 'redhat', url: 'https://huggingface.co/datasets/example', revision: '1',
  lastModified: null, loadedAt: '2026-11-01T00:00:00Z', rowCount: 1,
}

const options = {
  accelerator: ['H200', 'B200'], model: ['org/model', 'other/model'], backend: ['vllm'],
  backendVersion: ['0.31.0'],
  isl: ['2048', '8192'], osl: ['1024'], tp: ['1'],
}

let host: HTMLDivElement
let root: Root
let holdAccelerator: string | null
let resolveHeldFetch: ((response: Response) => void) | null
let inferencexUnavailable: boolean
let failAccelerator: string | null
let failWorkload: { key: 'isl' | 'osl' | 'tp'; value: string } | null
let versionFallbackMessage: string | null

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  holdAccelerator = null
  resolveHeldFetch = null
  inferencexUnavailable = true
  failAccelerator = null
  failWorkload = null
  versionFallbackMessage = null
  window.history.replaceState({}, '', '/validation/compare?v=1&configurationKey=removed')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const params = new URL(input, window.location.origin).searchParams
    if (params.get('mode') === 'data') {
      return new Response(JSON.stringify({
        status: 'ok',
        source,
        inferencexSource: null,
        matchedRows: 1,
        benchmarkPoints: [{
          concurrency: 8, ttftSeconds: 0.1, tpotSeconds: 0.01,
          outputTokensPerSecond: 100, outputTokensPerSecondPerUser: 12.5,
          requestLatencySeconds: 1,
        }],
        inferencexPoints: [],
        benchmarkVersion: 'v0.31.0',
        inferencexVersion: null,
        inferencexRuns: [],
      }), { status: 200 })
    }
    if (holdAccelerator && params.get('accelerator') === holdAccelerator) {
      return new Promise<Response>(resolve => { resolveHeldFetch = resolve })
    }
    if (failAccelerator && params.get('accelerator') === failAccelerator) {
      throw new Error('Could not refresh measured options.')
    }
    if (failWorkload && params.get(failWorkload.key) === failWorkload.value) {
      throw new Error('Could not refresh measured options.')
    }
    const model = params.get('model') ?? ''
    const accelerator = params.get('accelerator') ?? ''
    const isl = params.get('isl') ?? ''
    const osl = params.get('osl') ?? ''
    const tp = params.get('tp') ?? ''
    const payload = {
      status: 'ok',
      source,
      inferencexError: model && inferencexUnavailable ? 'Private dataset unavailable.' : null,
      filters: {
        accelerator, model, backend: 'vllm', backendVersion: '0.31.0', isl, osl, tp,
      },
      versionFallback: versionFallbackMessage ? { value: 'v0.31.0', message: versionFallbackMessage } : null,
      options,
      configurations: model && isl && osl && tp ? [configuration] : [],
    }
    return new Response(JSON.stringify(payload), { status: 200 })
  }))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
})

describe('Compare resolution and prediction assumptions', () => {
  it('keeps a linked configuration pending until workload fields are complete', async () => {
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.textContent).toContain('InferenceX measurements unavailable')
      expect(host.textContent).toContain('Private dataset unavailable.')
      expect(host.textContent).not.toContain('Linked configuration is no longer available')
    })

    const chooseOption = async (label: string, optionLabel: string) => {
      const toggle = host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement
      await act(async () => { toggle.click() })
      const option = Array.from(document.body.querySelectorAll('[role="option"]'))
        .find(candidate => candidate.textContent?.trim() === optionLabel)
      expect(option).toBeDefined()
      await act(async () => { option?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    }

    await chooseOption('Input tokens', '2,048 tokens')
    await chooseOption('Output tokens', '1,024 tokens')
    await chooseOption('Tensor parallel size', 'TP 1')

    await vi.waitFor(() => {
      expect(host.textContent).toContain('Linked configuration is no longer available')
    })
  })

  it('starts with the workload selectors blank', async () => {
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.querySelector('button[aria-label="Input tokens"]')?.textContent).toContain('Select input tokens')
      expect(host.querySelector('button[aria-label="Output tokens"]')?.textContent).toContain('Select output tokens')
      expect(host.querySelector('button[aria-label="Tensor parallel size"]')?.textContent).toContain('Select tensor parallel size')
    })
  })

  it('keeps the InferenceX source warning visible while a new selection resolves', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.textContent).toContain('InferenceX measurements unavailable')
    })

    holdAccelerator = 'B200'
    const gpuToggle = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'H200')
    expect(gpuToggle).toBeDefined()

    await act(async () => { gpuToggle?.click() })
    const b200Option = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('B200'))
    expect(b200Option).toBeDefined()
    await act(async () => { b200Option?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => expect(resolveHeldFetch).not.toBeNull())
    expect(host.textContent).toContain('InferenceX measurements unavailable')
    expect(host.textContent).toContain('Updating options')
    expect(host.querySelector('button[aria-label="Input tokens"]')?.textContent).toContain('Select input tokens')
    expect(host.querySelector('button[aria-label="Output tokens"]')?.textContent).toContain('Select output tokens')
    expect(host.querySelector('button[aria-label="Tensor parallel size"]')?.textContent).toContain('Select tensor parallel size')

    await act(async () => {
      resolveHeldFetch?.(new Response(JSON.stringify({
        status: 'ok',
        source: {
          id: 'redhat', url: 'https://huggingface.co/datasets/example', revision: '1',
          lastModified: null, loadedAt: '2026-11-01T00:00:00Z', rowCount: 1,
        },
        inferencexError: 'Private dataset unavailable.',
        filters: {
          accelerator: 'B200', model: 'org/model', backend: 'vllm', backendVersion: '0.31.0',
          isl: '', osl: '', tp: '',
        },
        options,
        configurations: [],
      }), { status: 200 }))
    })

    await vi.waitFor(() => {
      expect(host.textContent).toContain('InferenceX measurements unavailable')
      expect(host.textContent).not.toContain('Updating options')
    })

    inferencexUnavailable = false
    holdAccelerator = null
    const selectedGpuToggle = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'B200')
    expect(selectedGpuToggle).toBeDefined()
    await act(async () => { selectedGpuToggle?.click() })
    const h200Option = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('H200'))
    expect(h200Option).toBeDefined()
    await act(async () => { h200Option?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => expect(host.textContent).not.toContain('InferenceX measurements unavailable'))
  })

  it('does not allow comparing with the previous resolution after a GPU refresh fails', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    const compareButton = () => Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Compare') as HTMLButtonElement | undefined
    await vi.waitFor(() => expect(compareButton()?.disabled).toBe(false))

    failAccelerator = 'B200'
    const gpuToggle = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'H200')
    expect(gpuToggle).toBeDefined()
    await act(async () => { gpuToggle?.click() })
    const b200Option = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('B200'))
    expect(b200Option).toBeDefined()
    await act(async () => { b200Option?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      expect(host.textContent).toContain('Could not refresh measured options.')
      expect(compareButton()?.disabled).toBe(true)
    })
  })

  it('offers a retry when an option refresh fails and recovers from it', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    const buttonByText = (label: string) => Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === label) as HTMLButtonElement | undefined
    const compareButton = () => host.querySelector('[data-tour="compare"] button') as HTMLButtonElement | null

    await vi.waitFor(() => expect(compareButton()?.disabled).toBe(false))

    // Load measured results once so the page has "previous results" to keep.
    await act(async () => { compareButton()?.click() })
    await vi.waitFor(() => {
      expect(host.textContent).toContain('1 measured concurrency level')
      expect(compareButton()?.disabled).toBe(false)
    })

    failWorkload = { key: 'isl', value: '2048' }
    const islToggle = host.querySelector('button[aria-label="Input tokens"]') as HTMLButtonElement
    await act(async () => { islToggle.click() })
    const islOption = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('2,048'))
    expect(islOption).toBeDefined()
    await act(async () => { islOption?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      expect(host.textContent).toContain('Could not refresh measured options.')
      expect(compareButton()?.disabled).toBe(true)
      // The note must not tell the reader to select a Compare button that is disabled.
      expect(host.textContent).toContain('Previous results · update failed')
      expect(buttonByText('Retry update')).toBeDefined()
    })

    failWorkload = null
    await act(async () => { buttonByText('Retry update')?.click() })

    await vi.waitFor(() => {
      expect(compareButton()?.disabled).toBe(false)
      expect(host.textContent).toContain('Previous results · select Compare')
    })

    // The retry must preserve the field the reader touched, so the resolver
    // repairs the other workload fields instead of this one.
    const retryCall = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter(url => url.includes('mode=resolve') && url.includes('isl=2048'))
      .at(-1)
    expect(retryCall).toContain('workloadField=isl')
  })

  it('disables retry while a replacement selection is resolving', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    const buttonByText = (label: string) => Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === label) as HTMLButtonElement | undefined
    await vi.waitFor(() => {
      expect(host.querySelector('button[aria-label="Input tokens"]')?.textContent).toContain('8,192 tokens')
    })

    failWorkload = { key: 'isl', value: '2048' }
    const islToggle = host.querySelector('button[aria-label="Input tokens"]') as HTMLButtonElement
    await act(async () => { islToggle.click() })
    const islOption = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('2,048'))
    await act(async () => { islOption?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await vi.waitFor(() => expect(buttonByText('Retry update')).toBeDefined())

    // Move on to another GPU while the failed selection is still on screen. Its
    // resolve is held, so the older retry must not be usable until it settles.
    failWorkload = null
    holdAccelerator = 'B200'
    const gpuToggle = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'H200')
    await act(async () => { gpuToggle?.click() })
    const b200Option = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('B200'))
    await act(async () => { b200Option?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      const retry = buttonByText('Retry update')
      expect(retry).toBeDefined()
      expect(retry?.disabled).toBe(true)
    })

    const pendingCall = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter(url => url.includes('mode=resolve'))
      .at(-1)
    expect(pendingCall).toContain('accelerator=B200')
    expect(pendingCall).not.toContain('isl=2048')
  })

  it('explains a Settings default the resolver replaced with a measured release', async () => {
    versionFallbackMessage = 'Settings leaves the version at the simulator default, so the comparison uses v0.31.0.'
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.textContent).toContain('Selection adjusted to measured values')
      expect(host.textContent).toContain('Settings leaves the version at the simulator default')
    })
  })

  it('clears the workload selections when the model changes', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.querySelector('button[aria-label="Input tokens"]')?.textContent).toContain('8,192 tokens')
    })

    const modelInput = host.querySelector('#benchmark-model') as HTMLInputElement | null
    expect(modelInput).not.toBeNull()
    await act(async () => { modelInput?.click() })
    const otherModel = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('other/model'))
    expect(otherModel).toBeDefined()
    await act(async () => { otherModel?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      expect(host.querySelector('button[aria-label="Input tokens"]')?.textContent).toContain('Select input tokens')
      expect(host.querySelector('button[aria-label="Output tokens"]')?.textContent).toContain('Select output tokens')
      expect(host.querySelector('button[aria-label="Tensor parallel size"]')?.textContent).toContain('Select tensor parallel size')
    })
  })

  it('does not point at Compare when a model change left the selection incomplete', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    const compareButton = () => host.querySelector('[data-tour="compare"] button') as HTMLButtonElement | null
    await vi.waitFor(() => expect(compareButton()?.disabled).toBe(false))

    // Load measured results once so the stale note has previous results to describe.
    await act(async () => { compareButton()?.click() })
    await vi.waitFor(() => expect(host.textContent).toContain('1 measured concurrency level'))

    const modelInput = host.querySelector('#benchmark-model') as HTMLInputElement | null
    await act(async () => { modelInput?.click() })
    const otherModel = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.includes('other/model'))
    await act(async () => { otherModel?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      expect(compareButton()?.disabled).toBe(true)
      expect(host.textContent).toContain('Previous results · complete or correct the selection')
      expect(host.textContent).not.toContain('Previous results · select Compare')
    })
  })

  it('clears one workload field without disturbing the others', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    const islToggle = () => host.querySelector('button[aria-label="Input tokens"]')
    await vi.waitFor(() => expect(islToggle()?.textContent).toContain('8,192 tokens'))

    await act(async () => { (islToggle() as HTMLButtonElement).click() })
    const clearOption = Array.from(document.body.querySelectorAll('[role="option"]'))
      .find(option => option.textContent?.trim() === 'Clear selection')
    expect(clearOption).toBeDefined()
    await act(async () => { clearOption?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    await vi.waitFor(() => {
      expect(islToggle()?.textContent).toContain('Select input tokens')
      expect(host.querySelector('button[aria-label="Output tokens"]')?.textContent).toContain('1,024 tokens')
      expect(host.querySelector('button[aria-label="Tensor parallel size"]')?.textContent).toContain('TP 1')
    })
    const compareButton = host.querySelector('[data-tour="compare"] button') as HTMLButtonElement | null
    expect(compareButton?.disabled).toBe(true)
  })

  it('shows the selected run’s recorded parallel sizes as prediction assumptions', async () => {
    const params = new URLSearchParams({
      v: '1', model: 'org/model', accelerator: 'H200', isl: '8192', osl: '1024', tp: '1',
      configurationKey: configuration.key,
    })
    window.history.replaceState({}, '', `/validation/compare?${params.toString()}`)
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      const summary = host.querySelector('[class*="accordionSummary"]')?.textContent
      expect(summary).toContain('PP 2')
      expect(summary).toContain('DP 3')
      expect(summary).toContain('MoE TP 1')
      expect(summary).toContain('EP 3')
    })
  })
})
