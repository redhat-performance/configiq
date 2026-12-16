import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

import { handlePredict } from '../predict-proxy'

function request(path: string): NextRequest {
  return new NextRequest(`http://localhost:3001${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ model_path: 'Qwen/Qwen3-8B', system: 'h200_sxm' }),
  })
}

describe('POST /api/predict include forwarding', () => {
  beforeEach(() => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('forwards the requested sections unchanged in standalone mode', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict?include=config,memory,engine,debug'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://aisimulators.dev/predict?include=config%2Cmemory%2Cengine%2Cdebug',
    )
  })

  it('adds model_info only when a dashboard is configured', async () => {
    vi.stubEnv('CONFIGIQ_EMBED_ORIGINS', 'https://dashboard.example.com')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict?include=config,memory,engine,debug'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://aisimulators.dev/predict?include=config%2Cmemory%2Cengine%2Cdebug%2Cmodel_info',
    )
  })

  it('does not invent an include query in standalone mode when none was sent', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://aisimulators.dev/predict')
  })

  it('forwards a classified resource refusal as an actionable code', async () => {
    // The message is deliberately opaque: only the top-level code can classify
    // it, so this test fails if that read is lost.
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      detail: 'Sweep found no parallel configuration that meets the request.',
      code: 'INSUFFICIENT_MEMORY',
      gpu_retriable: true,
    }, { status: 422 }))))

    const response = await handlePredict(request('/api/predict'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'OOM_MODEL' },
    })
  })

  it('keeps a refusal another ConfigIQ gateway already normalized', async () => {
    // The message is deliberately opaque: only the nested code can classify it,
    // so this test fails if the code read is lost.
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      status: 'failed',
      error: {
        code: 'OOM',
        message: 'The workload exceeds the capacity of the selected hardware.',
      },
    }, { status: 422 }))))

    const response = await handlePredict(request('/api/predict'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'OOM' },
    })
  })

  it('does not let wording turn a classifier refusal into an auth failure', async () => {
    // "aggregated" contains "gated"; the stated code must still win.
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      detail: 'The requested batch is too large in aggregated mode.',
      code: 'KV_CACHE_CAPACITY',
      gpu_retriable: true,
    }, { status: 422 }))))

    const response = await handlePredict(request('/api/predict'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'OOM_KV_CACHE' },
    })
  })

  it('keeps a genuine service failure a service outage', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      detail: 'internal error',
    }, { status: 500 }))))

    const response = await handlePredict(request('/api/predict'))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'AISIM_UNAVAILABLE' },
    })
  })
})
