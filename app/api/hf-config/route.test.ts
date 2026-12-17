import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { GET } from './route'

vi.mock('@/lib/otel-metrics', () => ({ recordErrorCode: vi.fn() }))

function request(model = 'org/model', token?: string): NextRequest {
  return new NextRequest(`http://localhost/api/hf-config?model=${encodeURIComponent(model)}`, {
    headers: token ? { 'x-hf-token': token } : {},
  })
}

beforeEach(() => {
  vi.stubEnv('HF_BASE_URL', '')
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('reports an unconfigured deployment without calling a public hub', async () => {
  const response = await GET(request())

  expect(response.status).toBe(503)
  const body = await response.json()
  expect(body.error).toBe('unconfigured')
  expect(body.message).toContain('HF_BASE_URL')
  expect(fetch).not.toHaveBeenCalled()
})

it('reads the config from the configured base and forwards the token', async () => {
  vi.stubEnv('HF_BASE_URL', 'https://hub.example/')
  vi.mocked(fetch).mockResolvedValue(Response.json({ model_type: 'qwen3' }))

  const response = await GET(request('Qwen/Qwen3-0.6B', 'hf_token'))

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ config: { model_type: 'qwen3' } })
  expect(fetch).toHaveBeenCalledWith(
    'https://hub.example/Qwen/Qwen3-0.6B/raw/main/config.json',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer hf_token' }) }),
  )
})

it('accepts a config that uses JavaScript number literals', async () => {
  vi.stubEnv('HF_BASE_URL', 'https://hub.example')
  vi.mocked(fetch).mockResolvedValue(
    new Response('{"model_type":"llama","rope_theta":Infinity}', { status: 200 }),
  )

  const response = await GET(request())

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ config: { model_type: 'llama', rope_theta: 1e308 } })
})

it('rejects an invalid model id before consulting configuration', async () => {
  const response = await GET(request('not-a-model-id'))

  expect(response.status).toBe(400)
  expect((await response.json()).error).toBe('invalid_model_id')
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps a gated model distinguishable from a missing one', async () => {
  vi.stubEnv('HF_BASE_URL', 'https://hub.example')
  vi.mocked(fetch).mockResolvedValue(new Response('', { status: 403 }))

  const response = await GET(request())

  expect(response.status).toBe(403)
  expect((await response.json()).error).toBe('gated')
})
