import { describe, expect, it } from 'vitest'
import { presentApiError } from './api-error'

const subject = {
  model: 'nvidia/GLM-5.3-Flash-NVFP4',
  system: 'NVIDIA H200 — 141 GB',
  backend: 'vLLM',
}

describe('presentApiError', () => {
  it('uses the server message when there is no request context to explain it', () => {
    const presented = presentApiError(
      'AISIM_UNAVAILABLE',
      'ValueError: unsupported model/backend/GPU for KV-cache estimation',
      { failureTitle: 'Sizing failed' },
    )

    expect(presented.title).toBe('Sizing service unavailable')
    expect(presented.summary).toBe('ValueError: unsupported model/backend/GPU for KV-cache estimation')
    expect(presented.technicalDetail).toBeNull()
    expect(presented.variant).toBe('danger')
  })

  it('turns a backend diagnostic into a request-specific summary', () => {
    const raw = 'ValueError: unsupported model/backend/GPU for KV-cache estimation: gpu_sku=h200_sxm'
    const presented = presentApiError('AISIM_UNSUPPORTED', raw, {
      failureTitle: 'Sizing failed',
      subject,
    })

    expect(presented.title).toBe('Request not supported')
    expect(presented.summary).toBe(
      'The simulator cannot model nvidia/GLM-5.3-Flash-NVFP4 on NVIDIA H200 — 141 GB with vLLM.',
    )
    expect(presented.summary).not.toContain('h200_sxm')
    expect(presented.technicalDetail).toBe(raw)
    expect(presented.variant).toBe('warning')
  })

  it('does not add a retry hint when the backend already named the failure', () => {
    const presented = presentApiError('AISIM_UNAVAILABLE', 'backend rejected the request', {
      failureTitle: 'Sizing failed',
      subject,
    })

    expect(presented.summary).toBe(
      'The sizing service failed while sizing nvidia/GLM-5.3-Flash-NVFP4 on NVIDIA H200 — 141 GB with vLLM.',
    )
    expect(presented.hint).toBeNull()
  })

  it('keeps retry guidance for genuinely transient failures', () => {
    const presented = presentApiError('AISIM_TIMEOUT', 'waited 60000ms', {
      failureTitle: 'Sizing failed',
      subject,
    })

    expect(presented.title).toBe('Request timed out')
    expect(presented.hint).toContain('Try again')
    expect(presented.technicalDetail).toBe('waited 60000ms')
  })

  it('falls back to per-code copy only when the backend sent no message', () => {
    const presented = presentApiError('AISIM_NOT_CONFIGURED', null, {
      failureTitle: 'Sizing failed',
    })

    expect(presented.summary).toBe('The AISimulators service URL is not configured.')
    expect(presented.technicalDetail).toBeNull()
    expect(presented.variant).toBe('danger')
  })

  it('names which pool ran out, with the fix that matches it', () => {
    const model = presentApiError('OOM_MODEL', null, { failureTitle: 'Estimate failed', subject })
    const kvCache = presentApiError('OOM_KV_CACHE', null, { failureTitle: 'Estimate failed', subject })

    expect(model.title).toBe('Not enough GPU memory')
    expect(model.summary).toBe('nvidia/GLM-5.3-Flash-NVFP4 does not fit in NVIDIA H200 — 141 GB memory with vLLM.')

    expect(kvCache.title).toBe('Not enough KV cache')
    expect(kvCache.summary).toBe(
      'The requested batch and context do not fit in NVIDIA H200 — 141 GB KV cache with vLLM.',
    )

    expect(model.variant).toBe('warning')
    expect(kvCache.variant).toBe('warning')
  })

  it('uses the page failure title for unknown codes', () => {
    const presented = presentApiError('UNRECOGNIZED', 'something broke', {
      failureTitle: 'Prediction failed',
    })

    expect(presented.title).toBe('Prediction failed')
    expect(presented.summary).toBe('something broke')
    expect(presented.variant).toBe('danger')
  })
})
