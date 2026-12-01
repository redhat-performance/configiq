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

const options = {
  accelerator: ['H200', 'B200'], model: ['org/model'], backend: ['vllm'], backendVersion: ['0.31.0'],
  isl: ['8192'], osl: ['1024'], tp: ['1'],
}

let host: HTMLDivElement
let root: Root
let holdAccelerator: string | null
let resolveHeldFetch: ((response: Response) => void) | null
let inferencexUnavailable: boolean
let failAccelerator: string | null

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  holdAccelerator = null
  resolveHeldFetch = null
  inferencexUnavailable = true
  failAccelerator = null
  window.history.replaceState({}, '', '/validation/compare?v=1&configurationKey=removed')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const params = new URL(input, window.location.origin).searchParams
    if (holdAccelerator && params.get('accelerator') === holdAccelerator) {
      return new Promise<Response>(resolve => { resolveHeldFetch = resolve })
    }
    if (failAccelerator && params.get('accelerator') === failAccelerator) {
      throw new Error('Could not refresh measured options.')
    }
    const model = params.get('model') ?? ''
    const accelerator = params.get('accelerator') ?? ''
    const isl = params.get('isl') ?? ''
    const osl = params.get('osl') ?? ''
    const tp = params.get('tp') ?? ''
    const payload = {
      status: 'ok',
      source: {
        id: 'redhat', url: 'https://huggingface.co/datasets/example', revision: '1',
        lastModified: null, loadedAt: '2026-11-01T00:00:00Z', rowCount: 1,
      },
      inferencexError: model && inferencexUnavailable ? 'Private dataset unavailable.' : null,
      filters: {
        accelerator, model, backend: 'vllm', backendVersion: '0.31.0', isl, osl, tp,
      },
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
  it('shows a missing linked configuration alongside an InferenceX source error', async () => {
    await act(async () => root.render(<BenchmarkComparisonPage />))

    await vi.waitFor(() => {
      expect(host.textContent).toContain('InferenceX measurements unavailable')
      expect(host.textContent).toContain('Private dataset unavailable.')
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
