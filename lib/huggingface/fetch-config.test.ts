import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { clearConfigCache, fetchModelConfig } from './fetch-config'

beforeEach(() => {
  clearConfigCache()
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('asks this deployment for the config instead of a public hub', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ config: { model_type: 'qwen3' } }))

  const result = await fetchModelConfig('Qwen/Qwen3-0.6B')

  expect(result).toMatchObject({ success: true, config: { model_type: 'qwen3' } })
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url] = vi.mocked(fetch).mock.calls[0]
  expect(url).toBe('/api/hf-config?model=Qwen%2FQwen3-0.6B')
})

it('forwards the access token as a header rather than in the query', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ config: { model_type: 'llama' } }))

  await fetchModelConfig('org/gated', 'hf_secret')

  const [url, init] = vi.mocked(fetch).mock.calls[0]
  expect(String(url)).not.toContain('hf_secret')
  expect(init).toMatchObject({ headers: expect.objectContaining({ 'x-hf-token': 'hf_secret' }) })
})

it('reports the deployment reason when the source is unconfigured', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json(
    { error: 'unconfigured', message: 'This deployment has no model-config source configured (HF_BASE_URL is unset).' },
    { status: 503 },
  ))

  const result = await fetchModelConfig('Qwen/Qwen3-0.6B')

  expect(result.success).toBe(false)
  expect(result.error).toContain('HF_BASE_URL')
  // It must not blame the visitor's network for a deployment decision.
  expect(result.error).not.toContain('network')
})

it('keeps the quantized-repository hint for a missing config', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json(
    { error: 'not_found', message: 'Model "org/thing-GGUF" was not found on the configured model hub.' },
    { status: 404 },
  ))

  const result = await fetchModelConfig('org/thing-GGUF')

  expect(result.success).toBe(false)
  expect(result.error).toContain('GGUF')
})

it('rejects a payload that is not a model config', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ config: { unrelated: true } }))

  const result = await fetchModelConfig('org/model')

  expect(result.success).toBe(false)
  expect(result.error).toContain('model_type or architectures')
})

it('serves a repeated lookup from cache without another request', async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ config: { model_type: 'qwen3' } }))

  await fetchModelConfig('Qwen/Qwen3-0.6B')
  const second = await fetchModelConfig('Qwen/Qwen3-0.6B')

  expect(second.source).toBe('cache')
  expect(fetch).toHaveBeenCalledTimes(1)
})
