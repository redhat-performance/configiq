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
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      detail: 'sweep_agg: no results — model does not fit in GPU memory for any parallel config.',
      code: 'INSUFFICIENT_MEMORY',
      gpu_retriable: true,
    }, { status: 422 }))))

    const response = await handlePredict(request('/api/predict'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'OOM' },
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
