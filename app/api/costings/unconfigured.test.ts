import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { GET as health } from './health/route'
import { GET as models } from './models/route'
import { GET as offers } from './offers/route'
import { GET as sources } from './sources/route'
import { GET as systems } from './systems/route'

vi.mock('@/lib/otel-metrics', () => ({ recordErrorCode: vi.fn() }))

beforeEach(() => {
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', '')
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const routes = [
  { name: 'health', call: () => health(), code: 'COSTINGS_UNCONFIGURED' },
  { name: 'models', call: () => models(new NextRequest('http://localhost/api/costings/models')), code: 'COSTINGS_UNCONFIGURED' },
  { name: 'sources', call: () => sources(), code: 'COSTINGS_UNCONFIGURED' },
  { name: 'systems', call: () => systems(new NextRequest('http://localhost/api/costings/systems')), code: 'COSTINGS_UNCONFIGURED' },
  { name: 'offers', call: () => offers(), code: 'OFFERS_UNCONFIGURED' },
] as const

it.each(routes)('$name reports an unconfigured deployment without fetching', async route => {
  const response = await route.call()

  expect(response.status).toBe(503)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const payload = await response.json()
  expect(payload.error.code).toBe(route.code)
  // The reason must name the missing configuration, not blame the network.
  expect(payload.error.message).toContain('AICOSTINGS_GATEWAY_URL')
  expect(fetch).not.toHaveBeenCalled()
})

it.each(routes)('$name treats a blank variable as unset', async route => {
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', '   ')

  const response = await route.call()

  expect(response.status).toBe(503)
  expect(fetch).not.toHaveBeenCalled()
})

it('uses the configured gateway once it is set', async () => {
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', 'https://pricing.example/')
  vi.mocked(fetch).mockResolvedValue(Response.json({ status: 'ok', sources: {} }))

  const response = await health()

  expect(response.status).toBe(200)
  // A trailing slash in configuration must not produce a doubled path.
  expect(fetch).toHaveBeenCalledWith('https://pricing.example/health', expect.anything())
})
