import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

import { handleDeploy, handleDeployTargets } from '../deploy-proxy'

const body = { target: 'llm-d', engine: { model: 'Qwen/Qwen3-32B' }, system: 'h200_sxm', isl: 1024, osl: 128 }

function request(path: string, init: { method?: 'GET' | 'POST'; body?: string } = {}): NextRequest {
  const method = init.method ?? 'POST'
  return new NextRequest(`http://localhost:3001${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: method === 'GET' ? undefined : init.body ?? JSON.stringify(body),
  })
}

/** An upstream answer, from `fetch`. */
function upstream(response: Response): void {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response)))
}

beforeEach(() => {
  vi.stubEnv('AIMANIFESTS_GATEWAY_URL', 'https://aimanifests.dev')
  vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('deployment proxies', () => {
  it('says the render service is unconfigured rather than reporting a failure', async () => {
    vi.stubEnv('AIMANIFESTS_GATEWAY_URL', '')

    const res = await handleDeployTargets(request('/api/deploy/targets', { method: 'GET' }))

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'AIMANIFESTS_NOT_CONFIGURED' },
    })
  })

  it('keeps the status and reason the service chose', async () => {
    upstream(Response.json(
      { detail: 'the evaluated limits cannot be reproduced by this target' },
      { status: 422 },
    ))

    const res = await handleDeploy(request('/api/deploy'))

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({
      detail: 'the evaluated limits cannot be reproduced by this target',
    })
  })

  it('reports an unreachable gateway as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed'))))

    const res = await handleDeployTargets(request('/api/deploy/targets', { method: 'GET' }))

    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'AIMANIFESTS_UNAVAILABLE' } })
  })

  it('reports a gateway that did not answer in time as a timeout', async () => {
    const timeout = new Error('The operation timed out.')
    timeout.name = 'TimeoutError'
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(timeout)))

    const res = await handleDeploy(request('/api/deploy'))

    expect(res.status).toBe(504)
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'AIMANIFESTS_TIMEOUT' } })
  })

  it('refuses a body that is not JSON before calling the gateway', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({})))
    vi.stubGlobal('fetch', fetchMock)

    const res = await handleDeploy(request('/api/deploy', { body: '{' }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes the archive through as bytes with the filename the service chose', async () => {
    const archive = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    upstream(new Response(archive, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="configiq-llm-d-agg.zip"',
      },
    }))

    const res = await handleDeploy(request('/api/deploy?format=zip'))

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="configiq-llm-d-agg.zip"')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(archive)
  })

  it('refuses to save a body the service did not label as an archive', async () => {
    upstream(Response.json({ detail: 'rendered' }))

    const res = await handleDeploy(request('/api/deploy?format=zip'))

    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'AIMANIFESTS_INVALID_RESPONSE' },
    })
  })

  it('asks the gateway for a zip only when the caller did', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(Response.json({ files: [] })))
    vi.stubGlobal('fetch', fetchMock)

    await handleDeploy(request('/api/deploy'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://aimanifests.dev/deploy')
  })

  it('never falls back to the simulator service when the render service is not configured', async () => {
    vi.stubEnv('AIMANIFESTS_GATEWAY_URL', '')
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ files: [] })))
    vi.stubGlobal('fetch', fetchMock)

    const targets = await handleDeployTargets(request('/api/deploy/targets', { method: 'GET' }))
    const deploy = await handleDeploy(request('/api/deploy'))

    expect(targets.status).toBe(503)
    expect(deploy.status).toBe(503)
    await expect(deploy.json()).resolves.toMatchObject({
      error: { code: 'AIMANIFESTS_NOT_CONFIGURED', message: expect.stringContaining('AIMANIFESTS_GATEWAY_URL') },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('tolerates a trailing slash on the configured URL', async () => {
    vi.stubEnv('AIMANIFESTS_GATEWAY_URL', 'https://aimanifests.dev/')
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({ files: [] })))
    vi.stubGlobal('fetch', fetchMock)

    await handleDeploy(request('/api/deploy'))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://aimanifests.dev/deploy')
  })
})
