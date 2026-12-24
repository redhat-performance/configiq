import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

import { POST } from './route'

function post(body: string): NextRequest {
  return new NextRequest('http://localhost/api/memory/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
}

describe('POST /api/memory/engine', () => {
  beforeEach(() => {
    vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://aisimulators.dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('answers a body that is not JSON with a client error', async () => {
    const response = await POST(post('{'))

    expect(response.status).toBe(400)
    expect((await response.json()).error.code).toBe('INVALID_REQUEST')
  })

  it('answers a request the schema refuses with a client error and the issues', async () => {
    const response = await POST(post(JSON.stringify({ model_path: 'm', system: 's' })))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error.code).toBe('INVALID_REQUEST')
    expect(body.error.details.length).toBeGreaterThan(0)
  })

  it('maps an explicit refusal from the API to 422', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ detail: 'The decode role does not state max_num_seqs.' }),
    }))

    const response = await POST(post(JSON.stringify({
      model_path: 'm',
      system: 's',
      simulator: 'sim-a',
      engine: {},
      role: 'agg',
      isl: 10,
      osl: 10,
    })))

    expect(response.status).toBe(422)
    expect((await response.json()).error.message).toBe('The decode role does not state max_num_seqs.')
  })
})
