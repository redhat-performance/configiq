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
    vi.stubEnv('CONFIGIQ_MODE', 'standalone')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict?include=config,memory,engine,debug'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://aisimulators.dev/predict?include=config%2Cmemory%2Cengine%2Cdebug',
    )
  })

  it('adds model_info only in the dashboard integration', async () => {
    vi.stubEnv('CONFIGIQ_MODE', 'rhoai')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict?include=config,memory,engine,debug'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://aisimulators.dev/predict?include=config%2Cmemory%2Cengine%2Cdebug%2Cmodel_info',
    )
  })

  it('does not invent an include query in standalone mode when none was sent', async () => {
    vi.stubEnv('CONFIGIQ_MODE', 'standalone')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ ttft: 1, tpot: 1 })))
    vi.stubGlobal('fetch', fetchMock)

    await handlePredict(request('/api/predict'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://aisimulators.dev/predict')
  })
})
