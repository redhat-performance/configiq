import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { GET } from './route'

beforeEach(() => {
  vi.stubEnv('AIMANIFESTS_GATEWAY_URL', '')
  vi.stubEnv('AISIMULATORS_GATEWAY_URL', '')
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', '')
  vi.stubEnv('HF_BASE_URL', '')
  vi.stubEnv('INFERENCEX_HF_TOKEN', '')
  vi.stubEnv('ASSISTANT_ENABLED', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('reports every optional service as unavailable when nothing is configured', async () => {
  const response = await GET()

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.costings.available).toBe(false)
  expect(body.deploy.available).toBe(false)
  expect(body.hfConfig.available).toBe(false)
  expect(body.inferencex.available).toBe(false)
  expect(body.assistant.available).toBe(false)
  // Each reason names the variable an operator has to set.
  expect(body.costings.reason).toContain('AICOSTINGS_GATEWAY_URL')
  expect(body.deploy.reason).toContain('AIMANIFESTS_GATEWAY_URL')
  expect(body.hfConfig.reason).toContain('HF_BASE_URL')
  expect(body.inferencex.reason).toContain('INFERENCEX_HF_TOKEN')
})

it('reports a service as available from configuration alone', async () => {
  vi.stubEnv('AIMANIFESTS_GATEWAY_URL', 'https://manifests.example')
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', 'https://pricing.example')
  vi.stubEnv('HF_BASE_URL', 'https://hub.example')
  vi.stubEnv('INFERENCEX_HF_TOKEN', 'hf_read_token')

  const body = await (await GET()).json()

  expect(body.costings).toEqual({ available: true, reason: null })
  expect(body.deploy).toEqual({ available: true, reason: null })
  expect(body.hfConfig).toEqual({ available: true, reason: null })
  expect(body.inferencex).toEqual({ available: true, reason: null })
})

it('answers from configuration without calling any upstream', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubEnv('AICOSTINGS_GATEWAY_URL', 'https://pricing.example')

  try {
    expect((await GET()).status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('derives assistant availability from the assistant resolver', async () => {
  vi.stubEnv('ASSISTANT_ENABLED', 'true')
  vi.stubEnv('ASSISTANT_MODEL', 'org/model')
  vi.stubEnv('ASSISTANT_INFERENCE_URL', 'http://assistant:8000')

  const body = await (await GET()).json()

  expect(body.assistant).toEqual({ available: true, reason: null })
})

it('passes the assistant reason through instead of a boolean alone', async () => {
  vi.stubEnv('ASSISTANT_ENABLED', 'true')

  const body = await (await GET()).json()

  expect(body.assistant.available).toBe(false)
  expect(body.assistant.reason).toContain('model')
})

it('does not report deployment as available because the simulator service is configured', async () => {
  vi.stubEnv('AISIMULATORS_GATEWAY_URL', 'https://simulators.example')

  const body = await (await GET()).json()

  expect(body.deploy.available).toBe(false)
})

it('offers recipes to browse when the recipes service is configured, and says why not when it is not', async () => {
  const absent = await (await GET()).json()
  expect(absent.recipes.available).toBe(false)
  expect(absent.recipes.reason).toContain('AIMANIFESTS_GATEWAY_URL')

  vi.stubEnv('AIMANIFESTS_GATEWAY_URL', 'https://manifests.example')
  expect((await (await GET()).json()).recipes).toEqual({ available: true, reason: null })
})
