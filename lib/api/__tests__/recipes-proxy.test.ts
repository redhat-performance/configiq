import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

import { handleCatalog, handleManifest } from '../recipes-proxy'

function get(path: string): NextRequest {
  return new NextRequest(`http://localhost:3001${path}`, { method: 'GET' })
}

function upstream(response: Response) {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(response))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const yaml = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/yaml', 'content-disposition': 'attachment; filename="chat.yaml"', ...headers },
  })

beforeEach(() => {
  vi.stubEnv('AIMANIFESTS_GATEWAY_URL', 'https://aimanifests.dev')
  vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('catalog proxy', () => {
  it('forwards only the parameters it knows, to the recipes service', async () => {
    const fetchMock = upstream(Response.json({ cards: [], recipes: null }))

    const res = await handleCatalog(get('/api/recipes/catalog?model=chat&gpu=H200&platform=rhoai%203.6'))

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const url = new URL(fetchMock.mock.calls[0]?.[0] as string)
    expect(url.origin).toBe('https://aimanifests.dev')
    expect(url.pathname).toBe('/recipes/catalog')
    expect(Object.fromEntries(url.searchParams)).toEqual({ model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' })
  })

  it('drops a parameter it does not know instead of passing it on', async () => {
    const fetchMock = upstream(Response.json({ cards: [] }))

    await handleCatalog(get('/api/recipes/catalog?model=chat&path=/etc/passwd&entryId=x'))

    expect(new URL(fetchMock.mock.calls[0]?.[0] as string).searchParams.has('path')).toBe(false)
    expect(new URL(fetchMock.mock.calls[0]?.[0] as string).searchParams.has('entryId')).toBe(false)
  })

  it('refuses a repeated or over-long value before asking the service', async () => {
    const fetchMock = upstream(Response.json({}))

    const repeated = await handleCatalog(get('/api/recipes/catalog?model=a&model=b'))
    const long = await handleCatalog(get(`/api/recipes/catalog?gpu=${'x'.repeat(65)}`))

    expect(repeated.status).toBe(422)
    expect(long.status).toBe(422)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the service\'s coded refusal and its status', async () => {
    upstream(Response.json({ code: 'invalid_request', message: 'No such model in the catalog.' }, { status: 422 }))

    const res = await handleCatalog(get('/api/recipes/catalog?model=nothing'))

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ code: 'invalid_request', message: 'No such model in the catalog.' })
  })

  it('says it is unconfigured, and never asks the simulator service instead', async () => {
    vi.stubEnv('AIMANIFESTS_GATEWAY_URL', '')
    const fetchMock = upstream(Response.json({}))

    const res = await handleCatalog(get('/api/recipes/catalog'))

    expect(res.status).toBe(503)
    await expect(res.json()).resolves.toMatchObject({
      code: 'AIMANIFESTS_NOT_CONFIGURED', message: expect.stringContaining('AIMANIFESTS_GATEWAY_URL'),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports an unreachable service, and a timeout, as themselves', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed'))))
    const down = await handleCatalog(get('/api/recipes/catalog'))
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new DOMException('slow', 'TimeoutError'))))
    const slow = await handleCatalog(get('/api/recipes/catalog'))

    expect(down.status).toBe(502)
    await expect(down.json()).resolves.toMatchObject({ code: 'AIMANIFESTS_UNAVAILABLE' })
    expect(slow.status).toBe(504)
    await expect(slow.json()).resolves.toMatchObject({ code: 'AIMANIFESTS_TIMEOUT' })
  })
})

describe('manifest proxy', () => {
  it('passes the manifest through as the bytes the service sent, as a download', async () => {
    const fetchMock = upstream(yaml('apiVersion: serving.kserve.io/v1alpha2\n'))

    const res = await handleManifest(get('/api/recipes/manifest?entryId=%5B%22chat%22%5D'))

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/yaml; charset=utf-8')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="chat.yaml"')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('no-store')
    await expect(res.text()).resolves.toBe('apiVersion: serving.kserve.io/v1alpha2\n')
    const url = new URL(fetchMock.mock.calls[0]?.[0] as string)
    expect(url.pathname).toBe('/recipes/manifest')
    expect(url.searchParams.get('entryId')).toBe('["chat"]')
  })

  it('refuses to save a body the service did not label as YAML', async () => {
    upstream(new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }))

    const res = await handleManifest(get('/api/recipes/manifest?entryId=x'))

    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toMatchObject({ code: 'AIMANIFESTS_INVALID_RESPONSE' })
  })

  it('keeps the reason a manifest is withheld', async () => {
    upstream(Response.json(
      { code: 'manifest_unavailable', message: 'The recipe\'s image is a private pre-release placeholder.' },
      { status: 409 },
    ))

    const res = await handleManifest(get('/api/recipes/manifest?entryId=x'))

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'manifest_unavailable' })
  })

  it('forwards nothing but the entry id', async () => {
    const fetchMock = upstream(yaml('a: 1\n'))

    await handleManifest(get('/api/recipes/manifest?entryId=x&model=chat'))

    expect([...new URL(fetchMock.mock.calls[0]?.[0] as string).searchParams.keys()]).toEqual(['entryId'])
  })

  it('is unconfigured without the recipes service', async () => {
    vi.stubEnv('AIMANIFESTS_GATEWAY_URL', '')

    expect((await handleManifest(get('/api/recipes/manifest?entryId=x'))).status).toBe(503)
  })
})
