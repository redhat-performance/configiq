import { describe, expect, it } from 'vitest'
import { parseHostedModels } from './hosted-models'

const model = { id: 'owner/model', name: 'Model', provider: 'Provider', tier: 'balanced',
  price_per_m_input: 1, price_per_m_output: 2 }

describe('hosted pricing API contract', () => {
  it('accepts older catalogues without inventing billing conditions or limits', () => {
    expect(parseHostedModels({ models: [model] }).models[0]).toEqual(model)
  })
  it('preserves normalized billing, limits and distinct provider identity', () => {
    const detailed = { ...model, source: 'openrouter', model_author: 'Author', serving_provider: null,
      max_context_tokens: 200000, max_output_tokens: 32000,
      billing: { currency: 'USD', request_price: 0.01, input_cache_read_per_million: 0.1,
        overrides: [{ min_prompt_tokens: 128000, output_per_million: 4 }], unsupported: [] } }
    expect(parseHostedModels({ models: [detailed] }).models[0]).toEqual(detailed)
  })
  it.each([
    { price_per_m_input: -1 }, { price_per_m_output: Infinity }, { price_per_m_input: true },
    { max_context_tokens: 0 }, { max_output_tokens: 1.5 },
    { billing: { currency: 'EUR' } }, { billing: { currency: 'USD', request_price: -1 } },
    { billing: { currency: 'USD', overrides: [{ min_prompt_tokens: 1, utc_start: '12:00' }] } },
    { billing: { currency: 'USD', a_charge_a_newer_service_added: 1 } },
  ])('leaves out a record with invalid or unhandled prices instead of silently dropping their terms: %j', patch => {
    const parsed = parseHostedModels({ models: [{ ...model, ...patch, id: 'bad/model' }, model] })
    expect(parsed.models).toEqual([model])
    expect(parsed.rejectedModels).toBe(1)
  })
  it('counts nothing as rejected for a clean catalogue', () => {
    expect(parseHostedModels({ models: [model] }).rejectedModels).toBe(0)
    expect(parseHostedModels({ models: [] })).toMatchObject({ models: [], rejectedModels: 0 })
  })
  it('rejects a catalogue with no readable record as a unit', () => {
    expect(() => parseHostedModels({ models: [{ ...model, price_per_m_input: -1 }] })).toThrow('no readable record')
  })
  it('rejects malformed envelopes', () => {
    expect(() => parseHostedModels({ models: {} })).toThrow()
    expect(() => parseHostedModels({})).toThrow()
  })
  it('preserves base and long-context cache tariffs and retention flags', () => {
    const billing = {
      currency: 'USD', request_price: 0, unsupported: [],
      input_cache_read_per_million: 0.1, input_cache_write_per_million: 2.5,
      cache_write_variant: true,
      overrides: [{
        min_prompt_tokens: 272000, input_per_million: 4,
        input_cache_read_per_million: 0.2, input_cache_write_per_million: 5,
        cache_write_variant: true,
      }],
    }
    expect(parseHostedModels({ models: [{ ...model, billing }] }).models[0].billing).toEqual(billing)
    expect(() => parseHostedModels({ models: [{
      ...model, billing: { ...billing, overrides: [{ ...billing.overrides[0], input_cache_read_per_million: -1 }] },
    }] })).toThrow()
  })
})

describe('snapshot records', () => {
  it('are readable, with the source and date the pricing service gives a bundled record', () => {
    const record = { ...model, source: 'snapshot', updated_at: '2026-12-22', hugging_face_id: 'owner/Model',
      billing: { currency: 'USD', request_price: 0, input_cache_read_per_million: 0.1, overrides: [], unsupported: [] } }
    expect(parseHostedModels({ models: [record] }).models[0]).toEqual(record)
  })
})
