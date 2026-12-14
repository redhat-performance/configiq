import { afterEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from './route'
import { readRecommendStream } from '@/lib/api/recommend-stream'

const requestBody = {
  model_path: 'Qwen/Qwen3-8B',
  system: 'h200_sxm',
  isl: 1024,
  osl: 128,
  ttft: 1000,
  target_concurrency: 1,
}

function request(accept: string, path = '/api/recommend', signal?: AbortSignal): NextRequest {
  return new NextRequest(`http://localhost:3001${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: accept },
    body: JSON.stringify(requestBody),
    signal,
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('POST /api/recommend through a ConfigIQ gateway', () => {
  it('streams the single completed event without waiting for more', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://configiq.dev/api')
    const encoder = new TextEncoder()
    let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) { upstreamController = controller },
    })
    const fetchMock = vi.fn(() => Promise.resolve(new Response(upstream, {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    })))
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(request('text/event-stream'))
    expect(fetchMock).toHaveBeenCalledWith('https://configiq.dev/api/recommend', expect.objectContaining({
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    }))
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('x-accel-buffering')).toBe('no')

    const recommendation = readRecommendStream(response)
    upstreamController!.enqueue(encoder.encode('event: completed\ndata: {"type":"completed","response":{"requestId":"size_123","status":"failed","error":{"code":"AISIM_NO_CONFIGURATION","message":"No configuration"}}}\n\n'))
    upstreamController!.close()
    await expect(recommendation).resolves.toMatchObject({
      requestId: 'size_123',
      status: 'failed',
      error: { code: 'AISIM_NO_CONFIGURATION' },
    })
  })

  it('keeps the JSON contract for ordinary callers and older JSON gateways', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://configiq.dev/api')
    const result = { requestId: 'size_123', status: 'completed', recommendation: { gpusNeeded: 1 } }
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(result)))
    vi.stubGlobal('fetch', fetchMock)

    const jsonResponse = await POST(request('application/json', '/api/recommend?include=config,memory'))
    expect(fetchMock).toHaveBeenCalledWith(
      'https://configiq.dev/api/recommend?include=config%2Cmemory',
      expect.objectContaining({ headers: { 'Content-Type': 'application/json', Accept: 'application/json' } }),
    )
    expect(await jsonResponse.json()).toEqual(result)

    const streamRequestResponse = await POST(request('text/event-stream'))
    await expect(readRecommendStream(streamRequestResponse)).resolves.toEqual(result)
  })

  it('asks the service for model facts when the page is embedded in a dashboard', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
    vi.stubEnv('CONFIGIQ_EMBED_ORIGINS', 'https://dashboard.example.com')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ detail: 'no fit' }, { status: 422 })))
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST(request('text/event-stream'))
    await expect(readRecommendStream(response)).resolves.toMatchObject({ status: 'failed' })

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://aisimulators.dev/recommend?include=memory,engine,debug,model_info',
    )
  })

  it('returns an upstream failure status when BLIS provenance is missing', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ simulator: 'aisim', configs: [] }))))

    const req = new NextRequest('http://localhost:3001/api/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...requestBody, simulator: 'blis' }),
    })
    const response = await POST(req)

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'SIMULATOR_MISMATCH' },
    })
  })

  it('stops the upstream request when the client disconnects', async () => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://configiq.dev/api')
    const client = new AbortController()
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: started\n\n')) },
    }), { headers: { 'Content-Type': 'text/event-stream' } })))
    vi.stubGlobal('fetch', fetchMock)

    await POST(request('text/event-stream', '/api/recommend', client.signal))
    const upstreamSignal = fetchMock.mock.calls[0]?.[1]?.signal
    if (!upstreamSignal) throw new Error('The gateway request must have an abort signal')
    expect(upstreamSignal.aborted).toBe(false)
    client.abort()
    expect(upstreamSignal.aborted).toBe(true)
  })
})
