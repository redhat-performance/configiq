// @vitest-environment happy-dom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalClassifierInput, ClassifierPrediction } from '@/lib/tested-models/types'
import type { MeasuredSupport } from '@/lib/tested-models/support'
import { TestedPerformanceFeedback } from './TestedPerformanceFeedback'

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children?: React.ReactNode
  } & Record<string, unknown>) => <a href={href} {...rest}>{children}</a>,
}))

const input: CanonicalClassifierInput = {
  effective: {
    model_id: 'google/gemma-4-31b-it',
    system_id: 'h200_sxm',
    backend: 'vllm',
    backend_version: '0.24.0',
    isl: 2048,
    osl: 512,
    max_seq_len: null,
    prefill_max_seq_len: null,
    decode_max_seq_len: null,
    concurrency: 32,
    tp_size: 4,
    pp_size: 1,
    dp_size: 1,
    cp_size: 1,
    moe_tp_size: null,
    moe_ep_size: null,
    shared_prefix_tokens: 0,
    prefix_caching_enabled: null,
    weight_precision: null,
    kv_cache_precision: null,
    moe_quant_mode: null,
    gpu_memory_utilization: null,
    max_num_seqs: null,
    chunked_prefill_enabled: null,
    serving_mode: 'agg',
    replicas: 1,
    prefill: null,
    decode: null,
    encode: null,
  },
  request: {
    request_kind: 'predict',
    target_request_rate: null,
    target_concurrency: null,
    target_latency_ms: null,
    target_ttft_ms: null,
    target_tpot_ms: null,
    database_mode: null,
    top_n: null,
  },
  model_config: null,
}

const prediction: ClassifierPrediction = {
  status: 'within_validated_range',
  confidence: 0.87,
  pair_id: 'google_gemma_4_31b_it__h200',
  classifier: 'tested-models',
  reasons: [],
  dashboard_href: '/tested-models/google_gemma_4_31b_it__h200',
}

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

async function mount(element: React.ReactElement) {
  await act(async () => root.render(element))
}

function detailsToggle(): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.includes('Show details') || button.textContent?.includes('Hide details'))
}

async function expand() {
  const toggle = detailsToggle()
  expect(toggle, 'details toggle').toBeDefined()
  await act(async () => toggle!.click())
  expect(toggle!.getAttribute('aria-expanded')).toBe('true')
  expect(host.textContent).toContain('Hide details')
}

function linkUrl(): URL {
  const link = host.querySelector('a')
  expect(link).not.toBeNull()
  return new URL(link!.getAttribute('href') ?? '', 'http://localhost')
}

describe('TestedPerformanceFeedback measured-envelope link', () => {
  it('carries the classifier configuration and the predicted throughput as a snapshot', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={prediction}
        predictionInput={input}
        predictionThroughput={1234.5}
      />,
    )
    await expand()

    const url = linkUrl()
    expect(url.pathname).toBe('/tested-models/google_gemma_4_31b_it__h200')
    expect(url.searchParams.get('v')).toBe('1')
    // The chart selection is left to the destination; only the prediction's
    // coordinates are encoded, so an unmeasured ISL/OSL cannot open empty.
    expect(url.searchParams.get('isl')).toBeNull()
    expect(url.searchParams.get('osl')).toBeNull()
    expect(url.searchParams.get('turns')).toBeNull()
    expect(url.searchParams.get('tp')).toBe('4')
    expect(url.searchParams.get('predIsl')).toBe('2048')
    expect(url.searchParams.get('predOsl')).toBe('512')
    expect(url.searchParams.get('predConcurrency')).toBe('32')
    expect(url.searchParams.get('predTp')).toBe('4')
    expect(url.searchParams.get('predThroughput')).toBe('1234.5')
    expect(url.searchParams.get('predReplicas')).toBe('1')
    expect(url.searchParams.get('predPp')).toBe('1')
    expect(url.searchParams.get('predStatus')).toBe('within_validated_range')
    expect(url.searchParams.get('predConfidence')).toBe('0.87')
    expect(url.searchParams.get('predBackend')).toBe('vllm')
    expect(url.searchParams.get('predBackendVersion')).toBe('0.24.0')
    expect(url.searchParams.get('predServingMode')).toBe('agg')
    expect(host.textContent).toContain('View your prediction on the measured envelope')
  })

  it('falls back to the plain envelope link without an aggregate throughput', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={prediction}
        predictionInput={input}
        predictionThroughput={null}
      />,
    )
    await expand()

    const url = linkUrl()
    expect(url.pathname).toBe('/tested-models/google_gemma_4_31b_it__h200')
    expect(url.searchParams.get('predThroughput')).toBeNull()
    expect(url.searchParams.get('predStatus')).toBeNull()
    expect(host.textContent).toContain('View the measured performance envelope')
  })

  it('does not invent a pair link when the classifier measured nothing', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={{ ...prediction, status: 'no_measurements', pair_id: null, dashboard_href: null }}
        modelId="google/gemma-4-31b-it"
        systemId="h200_sxm"
      />,
    )
    await expand()

    const url = linkUrl()
    expect(url.pathname).toBe('/tested-models')
    expect(url.searchParams.get('model')).toBe('google/gemma-4-31b-it')
    expect(url.searchParams.get('system')).toBe('h200_sxm')
    expect(host.textContent).toContain('View tested coverage')
  })

  it('states a measured pair without an envelope once, not as a repeated reason', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={{
          ...prediction,
          status: 'measured_no_envelope',
          confidence: null,
          reasons: [
            'Measurements exist for this model and GPU system, but no classifier passes the validation gate, so no verdict is shown.',
          ],
        }}
      />,
    )
    await expand()

    const occurrences = host.textContent?.match(/no classifier passes the validation gate/g) ?? []
    expect(occurrences).toHaveLength(1)
    // The status message is the whole explanation; the reason list would repeat it.
    expect(host.querySelectorAll('li')).toHaveLength(0)
  })

  it('does not claim the graph is available when the dashboard cannot be drawn', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={{
          ...prediction,
          status: 'measured_no_envelope',
          confidence: null,
          dashboard_available: false,
        }}
        predictionInput={input}
        predictionThroughput={1234.5}
      />,
    )
    await expand()

    expect(host.textContent).toContain('the measured graph could not be loaded')
    expect(host.textContent).not.toContain('The graph is available')
    const url = linkUrl()
    expect(url.pathname).toBe('/tested-models/google_gemma_4_31b_it__h200')
    // The overlay would land on an empty chart, so the snapshot is suppressed.
    expect(url.searchParams.get('predThroughput')).toBeNull()
    expect(host.textContent).toContain('View pair details')
  })

  it('shows how far the request is from measured coverage', async () => {
    const support: MeasuredSupport = {
      level: 'far_extrapolation',
      distance: 1,
      drivers: [{
        dimension: 'concurrency',
        requested: 64,
        measuredMin: 1,
        measuredMax: 32,
        ratio: 2,
      }],
      ranges: { concurrency: { min: 1, max: 32 } },
      exact_workload_measured: false,
    }
    await mount(
      <TestedPerformanceFeedback
        prediction={{ ...prediction, support }}
        predictionInput={input}
      />,
    )
    await expand()

    // Confidence and coverage are separate: the classifier can be confident
    // while the request sits far outside measured coverage.
    expect(host.textContent).toContain('87% confidence')
    expect(host.textContent).toContain('Measured concurrency 1–32.')
    expect(host.textContent).toContain('Your concurrency (64) is 2× the measured maximum (32).')
  })

  it('does not imply a latency target is met by a throughput envelope', async () => {
    const sloInput: CanonicalClassifierInput = {
      ...input,
      request: { ...input.request, target_ttft_ms: 500 },
    }
    await mount(
      <TestedPerformanceFeedback
        prediction={prediction}
        predictionInput={sloInput}
      />,
    )
    await expand()

    expect(host.textContent).toContain(
      'does not confirm that a TTFT, TPOT, or latency target is met',
    )
  })

  it('omits the SLO caveat when no latency target is set', async () => {
    await mount(<TestedPerformanceFeedback prediction={prediction} predictionInput={input} />)
    await expand()

    expect(host.textContent).not.toContain('TTFT, TPOT, or latency target')
  })

  it('still shows reasons that add detail beyond the status message', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={{
          ...prediction,
          status: 'no_measurements',
          confidence: null,
          reasons: ['The measured pair names a different backend version than this request.'],
        }}
      />,
    )
    await expand()

    expect(host.textContent).toContain('The measured pair names a different backend version than this request.')
  })
})

describe('TestedPerformanceFeedback disclosure', () => {
  it('starts collapsed with the verdict and provenance, and expands on demand', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={{
          ...prediction,
          status: 'validation_unavailable',
          confidence: null,
          pair_id: null,
          dashboard_href: null,
          reasons: ['No tested measurements are available for this model and GPU system.'],
        }}
        modelId="google/gemma-4-31b-it"
        systemId="h200_sxm"
        headerRight={<span>Simulator provenance</span>}
      />,
    )

    expect(host.textContent).toContain('Validation unavailable')
    expect(host.textContent).toContain('Simulator provenance')
    expect(host.textContent).not.toContain('The tested-model registry or classifier could not be evaluated.')
    expect(host.textContent).not.toContain('No tested measurements are available')
    expect(host.textContent).not.toContain('View the measured performance envelope')

    const toggle = detailsToggle()!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const panelId = toggle.getAttribute('aria-controls')!
    expect(panelId).toBeTruthy()
    expect(document.getElementById(panelId)).toBeNull()

    await expand()

    const panel = document.getElementById(panelId)
    expect(panel).not.toBeNull()
    expect(panel!.textContent).toContain('The tested-model registry or classifier could not be evaluated.')
    expect(panel!.textContent).toContain('No tested measurements are available for this model and GPU system.')
    expect(panel!.textContent).toContain('View the measured performance envelope')

    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(panelId)).toBeNull()
  })

  it('hides supporting detail until expanded', async () => {
    await mount(
      <TestedPerformanceFeedback prediction={prediction}>
        <span>Searched 1–8 GPUs</span>
      </TestedPerformanceFeedback>,
    )

    expect(host.textContent).not.toContain('Searched 1–8 GPUs')
    await expand()
    expect(host.textContent).toContain('Searched 1–8 GPUs')
  })

  it('keeps an unavailable-result notice visible while collapsed', async () => {
    await mount(
      <TestedPerformanceFeedback
        prediction={prediction}
        notice="Memory estimates are unavailable for this result; the memory tile is hidden."
      />,
    )

    expect(host.textContent).toContain('Memory estimates are unavailable for this result; the memory tile is hidden.')
    expect(host.textContent).not.toContain('This configuration is inside the measured performance range')
  })

  it('shows no disclosure when there is nothing to reveal', async () => {
    await mount(<TestedPerformanceFeedback prediction={null} headerRight={<span>Simulator provenance</span>} />)

    expect(host.textContent).toContain('Simulator provenance')
    expect(detailsToggle()).toBeUndefined()
  })
})
