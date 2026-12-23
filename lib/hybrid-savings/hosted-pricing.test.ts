import { describe, expect, it } from 'vitest'
import type { FrontierModel } from '@/lib/hooks/useCostings'
import { applyHostedCachePricing, hostedPriceForWorkload, hostedProviderIdentity, hostedTokenUsageCost, resolveHostedPricing } from './hosted-pricing'

function pricedModel(
  id: string,
  provider: string,
  input: number,
  output: number,
): FrontierModel {
  return {
    id,
    name: id,
    provider,
    tier: 'balanced',
    price_per_m_input: input,
    price_per_m_output: output,
    context_window: null,
    updated_at: null,
  }
}

describe('hosted pricing resolution', () => {
  const shape = { averageInputTokens: 1000, averageOutputTokens: 100 }
  const billing: NonNullable<FrontierModel['billing']> = { currency: 'USD', request_price: 0, overrides: [], unsupported: [] }

  it('reproduces the IdeaBot session fixture before fixed costs without adding cache tokens to volume', () => {
    const offer = { ...pricedModel('openai/gpt-6.1-sol', 'OpenAI', 2, 10),
      billing: { ...billing, input_cache_read_per_million: 0.1, input_cache_write_per_million: 2.5 } }
    const tokens = { readTokens: 4_980_000, writeTokens: 841_040 }
    expect(hostedTokenUsageCost(offer, 6_030_000, 31_620, shape)).toBeCloseTo(12.3762, 8)
    expect(hostedTokenUsageCost(offer, 6_030_000, 31_620, shape, tokens)).toBeCloseTo(3.33472, 8)
  })

  it('accepts published zero but falls back for missing rates and invalid counts', () => {
    const offer = { ...pricedModel('owner/model', 'A', 2, 10), billing: { ...billing, input_cache_read_per_million: 0 } }
    const price = hostedPriceForWorkload(offer, shape)!
    expect(hostedTokenUsageCost(offer, 1_000_000, 100_000, shape, { readTokens: 1_000_000, writeTokens: 0 })).toBe(1)
    expect(applyHostedCachePricing(price, 1_000_000, { readTokens: 0, writeTokens: 1 })).toMatchObject({
      price, issue: expect.stringContaining('cache-write rate'),
    })
    for (const readTokens of [-1, 1.5, 1_000_001, NaN]) {
      expect(applyHostedCachePricing(price, 1_000_000, { readTokens, writeTokens: 0 })).toMatchObject({
        price, issue: expect.stringContaining('fit within total monthly input'),
      })
    }
  })

  it('uses explicit cache tiers, and keeps the uncached tariff when retention is ambiguous', () => {
    const offer = { ...pricedModel('owner/model', 'A', 1, 2), billing: {
      ...billing, input_cache_read_per_million: 0.1, input_cache_write_per_million: 1.25,
      overrides: [
        { min_prompt_tokens: 1000, input_cache_read_per_million: 0.5 },
        { min_prompt_tokens: 1000, input_per_million: 3, input_cache_write_per_million: 4 },
        { min_prompt_tokens: 2000, cache_write_variant: true },
        { min_prompt_tokens: 3000, input_per_million: 5 },
      ],
    } }
    const at = (averageInputTokens: number) => hostedPriceForWorkload(offer, { ...shape, averageInputTokens })!
    expect(at(1000)).toMatchObject({ cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25 })
    expect(at(1001)).toMatchObject({ cacheReadPerMillion: 0.5, cacheWritePerMillion: 4 })
    expect(at(2001)).toMatchObject({ inputPerMillion: 3, cacheReadPerMillion: 0.5, cacheWritePerMillion: undefined })
    expect(at(3001)).toMatchObject({ inputPerMillion: 5, cacheReadPerMillion: undefined, cacheWritePerMillion: undefined })
  })

  it('includes request fees in offer ranking and usage, independently of token prices', () => {
    const fee = { ...pricedModel('owner/model', 'A', 0.1, 0.1), billing: { ...billing, request_price: 0.01 } }
    const flat = pricedModel('owner/model', 'B', 1, 1)
    expect(hostedTokenUsageCost(fee, 1_000_000, 100_000, shape)).toBeCloseTo(10.11)
    expect(resolveHostedPricing('owner/model', [fee, flat], 1_000_000, 100_000, shape).selected).toBe(flat)
    expect(hostedPriceForWorkload(fee)).toBeNull() // Cannot price requests without their shape.
  })

  it('applies unsorted input and cache overrides in feed order, including split thresholds', () => {
    const offer: FrontierModel = { ...pricedModel('owner/model', 'OpenRouter', 1, 2), source: 'openrouter', billing: {
      ...billing, overrides: [
        { min_prompt_tokens: 2000, input_per_million: 5, input_cache_read_per_million: 0.5, input_cache_write_per_million: 6 },
        { min_prompt_tokens: 1000, input_cache_read_per_million: 0.3 },
        { min_prompt_tokens: 1000, input_per_million: 3, input_cache_write_per_million: 4 },
      ],
    } }
    const longShape = { ...shape, averageInputTokens: 3000 }
    expect(hostedPriceForWorkload(offer, longShape)).toMatchObject({
      inputPerMillion: 3, cacheReadPerMillion: 0.3, cacheWritePerMillion: 4,
    })
    expect(hostedTokenUsageCost(offer, 1_000_000, 0, longShape, {
      readTokens: 500_000, writeTokens: 250_000,
    })).toBeCloseTo(1.9)
  })

  it('does not move interleaved cache-only or text overrides to a threshold’s first position', () => {
    const offer = { ...pricedModel('owner/model', 'OpenRouter', 1, 2), billing: {
      ...billing, overrides: [
        { min_prompt_tokens: 2000, input_per_million: 5 },
        { min_prompt_tokens: 1000, input_per_million: 3, input_cache_write_per_million: 4 },
        { min_prompt_tokens: 2000, input_cache_read_per_million: 0.5 },
      ],
    } }
    expect(hostedPriceForWorkload(offer, { ...shape, averageInputTokens: 3000 })).toMatchObject({
      inputPerMillion: 3, cacheReadPerMillion: 0.5, cacheWritePerMillion: 4,
    })
  })

  it('uses representative prompt length, strict thresholds and ordered partial overrides', () => {
    const offer = { ...pricedModel('owner/model', 'A', 1, 2), billing: { ...billing, overrides: [
      { min_prompt_tokens: 1000, input_per_million: 3 },
      { min_prompt_tokens: 1000, output_per_million: 4 },
      { min_prompt_tokens: 2000, input_per_million: 5 },
    ] } }
    expect(hostedPriceForWorkload(offer, shape)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(hostedPriceForWorkload(offer, { ...shape, averageInputTokens: 1001 })).toMatchObject({ inputPerMillion: 3, outputPerMillion: 4 })
    expect(hostedPriceForWorkload(offer, { ...shape, averageInputTokens: 2001 })).toMatchObject({ inputPerMillion: 5, outputPerMillion: 4 })
    expect(hostedTokenUsageCost(offer, 1_000_000_000, 100_000_000, shape)).toBe(1200)
  })

  it.each([
    { max_input_tokens: 999 }, { max_output_tokens: 99 }, { max_context_tokens: 1099 },
    { source: 'openrouter' as const, context_window: 1099 },
    { source: 'litellm' as const, context_window: 999 },
  ])('rejects request shapes exceeding published limits: %j', limits => {
    const offer = { ...pricedModel('owner/model', 'A', 1, 2), ...limits }
    expect(resolveHostedPricing('owner/model', [offer], 1_000_000, 100_000, shape).selected).toBeNull()
  })

  it('accepts exact limits, treats LiteLLM input limits separately and applies no guessed cache discount', () => {
    const offer = { ...pricedModel('owner/model', 'A', 1, 2), source: 'litellm' as const,
      context_window: 1000, max_output_tokens: 100,
      billing: { ...billing, input_cache_read_per_million: 0.01, input_cache_write_per_million: 1.25 } }
    expect(hostedTokenUsageCost(offer, 1_000_000, 100_000, shape)).toBe(1.2)
    expect(hostedPriceForWorkload({ ...offer, max_context_tokens: 1100 }, shape)).not.toBeNull()
  })

  it('excludes explicitly unsupported conditions and invalid representative lengths', () => {
    const offer = pricedModel('owner/model', 'A', 1, 2)
    expect(hostedPriceForWorkload({ ...offer, billing: { ...billing, unsupported: ['Time window'] } }, shape)).toBeNull()
    for (const value of [NaN, Infinity, 0, 0.5]) expect(hostedPriceForWorkload(offer, { ...shape, averageInputTokens: value })).toBeNull()
  })

  it('does not confuse the OpenRouter author namespace with its serving provider', () => {
    const offer = { ...pricedModel('owner/model', 'Author', 1, 2), source: 'openrouter' as const }
    expect(hostedProviderIdentity(offer)).toBe('OpenRouter')
    expect(hostedProviderIdentity({ ...offer, serving_provider: 'Actual host' })).toBe('Actual host')
  })
  it.each([
    ['Qwen/Qwen3-Coder-480B-A35B-Instruct', 'qwen/qwen3-coder'],
    ['deepseek-ai/DeepSeek-V3', 'deepseek/deepseek-chat'],
  ])('uses canonical checkpoint identity for %s', (checkpoint, id) => {
    const price = { ...pricedModel(id, 'OpenRouter', 1, 2), hugging_face_id: checkpoint }
    expect(resolveHostedPricing(checkpoint, [price], 2_000_000, 1_000_000).selected).toBe(price)
  })

  it.each([
    'another-owner/Qwen3-8B',
    'Qwen/Qwen3-8B-Instruct',
    'deepseek-ai/DeepSeek-R1-Distill-Qwen-8B',
    'Qwen/Qwen3-8B-0528',
    'malformed-checkpoint',
  ])('does not override conflicting canonical identity %s with a matching slug', checkpoint => {
    const price = { ...pricedModel('qwen/qwen3-8b', 'OpenRouter', 1, 2), hugging_face_id: checkpoint }
    expect(resolveHostedPricing('Qwen/Qwen3-8B', [price], 1, 1).selected).toBeNull()
  })

  it('preserves explicit serving-format aliases with canonical metadata', () => {
    const price = { ...pricedModel('provider/unrelated-slug', 'Provider', 1, 2), hugging_face_id: 'Qwen/Qwen3-32B' }
    expect(resolveHostedPricing('Qwen/Qwen3-32B-FP8', [price], 1, 1).selected).toBe(price)
    const llama = { ...price, hugging_face_id: 'meta-llama/Meta-Llama-3.1-70B-Instruct' }
    expect(resolveHostedPricing('nvidia/Llama-3.1-70B-Instruct-FP8', [llama], 1, 1).selected).toBe(llama)
  })

  it.each([null, undefined, ''])('retains legacy matching without a canonical identity: %s', checkpoint => {
    const price = { ...pricedModel('qwen/qwen3-8b', 'Provider', 1, 2), hugging_face_id: checkpoint }
    expect(resolveHostedPricing('Qwen/Qwen3-8B', [price], 1, 1).selected).toBe(price)
  })

  it('selects the cheapest provider for the actual token mix', () => {
    const prices = [
      pricedModel('deepinfra/deepseek-ai/DeepSeek-R1', 'DeepInfra', 0.4, 2),
      pricedModel('openrouter/deepseek/deepseek-r1', 'OpenRouter', 0.5, 1),
      pricedModel('deepseek-ai/DeepSeek-R1', 'DeepSeek', 0.8, 0.8),
    ]

    const inputHeavy = resolveHostedPricing('deepseek-ai/DeepSeek-R1', prices, 20_000_000, 1_000_000)
    const outputHeavy = resolveHostedPricing('deepseek-ai/DeepSeek-R1', prices, 1_000_000, 20_000_000)

    expect(inputHeavy.selected?.provider).toBe('DeepInfra')
    expect(outputHeavy.selected?.provider).toBe('DeepSeek')
    expect(inputHeavy.matches).toHaveLength(3)
  })

  it('keeps only the cheapest offer per provider for the compact selector', () => {
    const prices = [
      pricedModel('route-a/owner/model-a', 'Provider A', 1, 2),
      pricedModel('route-b/owner/model-a', 'Provider A', 2, 3),
      pricedModel('route-c/owner/model-a', 'Provider B', 1.5, 2),
      pricedModel('route-d/owner/model-a', 'Provider C', 3, 3),
    ]

    const result = resolveHostedPricing('owner/model-a', prices, 2_000_000, 1_000_000)

    expect(result.matches).toHaveLength(4)
    expect(result.providerMatches.map(offer => offer.provider)).toEqual([
      'Provider A',
      'Provider B',
      'Provider C',
    ])
    expect(result.providerMatches[0].id).toBe('route-a/owner/model-a')
  })

  it('does not treat a derived checkpoint ending in the same slug as the requested model', () => {
    const prices = [
      pricedModel('llamagate/qwen3-8b', 'Llamagate', 0.04, 0.14),
      pricedModel('openrouter/qwen/qwen3-8b', 'OpenRouter', 0.117, 0.455),
      pricedModel('novita/deepseek/deepseek-r1-0528-qwen3-8b', 'Novita', 0.01, 0.01),
    ]

    const result = resolveHostedPricing('Qwen/Qwen3-8B', prices, 2_000_000_000, 500_000_000)

    expect(result.selected?.provider).toBe('Llamagate')
    expect(result.matches.map(match => match.provider)).toEqual(['Llamagate', 'OpenRouter'])
  })

  it('preserves distinct pricing sources while deduplicating aliases within each source', () => {
    const prices: FrontierModel[] = [
      { ...pricedModel('route-a/owner/model-a', 'Provider A', 1, 2), source: 'openrouter' },
      { ...pricedModel('route-b/owner/model-a', ' Provider A ', 2, 3), source: 'openrouter' },
      { ...pricedModel('route-c/owner/model-a', 'provider a', 1.5, 2), source: 'litellm' },
    ]
    const originalOrder = prices.map(offer => offer.id)
    const result = resolveHostedPricing('owner/model-a', prices, 2_000_000, 1_000_000)

    expect(result.providerMatches.map(offer => offer.id)).toEqual([
      'route-a/owner/model-a', 'route-c/owner/model-a',
    ])
    expect(result.selected).toBe(prices[0])
    expect(result.matches).toHaveLength(3)
    expect(prices.map(offer => offer.id)).toEqual(originalOrder)
  })

  it('uses the same hosted model price for a serving-format checkpoint', () => {
    const prices = [pricedModel('qwen/qwen3-32b', 'Qwen', 0.08, 0.28)]
    const result = resolveHostedPricing(
      'Qwen/Qwen3-32B-FP8-Static-PerTensor',
      prices,
      20_000_000,
      5_000_000,
    )

    expect(result.selected?.provider).toBe('Qwen')
    expect(result.matches).toHaveLength(1)
  })

  it('does not silently use an instruction-tuned offer for a base checkpoint', () => {
    const prices = [
      pricedModel('meta-llama/llama-3.1-8b-instruct', 'Hosted provider', 0.1, 0.2),
      pricedModel('hyperbolic/meta-llama/meta-llama-3.1-405b-instruct', 'Hosted provider', 0.2, 0.5),
      pricedModel('google/gemma-4-26b-a4b-it', 'Hosted provider', 0.2, 0.4),
    ]

    expect(resolveHostedPricing(
      'meta-llama/Meta-Llama-3.1-8B', prices, 1_000_000, 1_000_000,
    ).selected).toBeNull()
    expect(resolveHostedPricing(
      'google/gemma-4-26b-a4b', prices, 1_000_000, 1_000_000,
    ).selected).toBeNull()
    expect(resolveHostedPricing(
      'meta-llama/Meta-Llama-3.1-405B', prices, 1_000_000, 1_000_000,
    ).selected).toBeNull()
    expect(resolveHostedPricing(
      'nvidia/gemma-4-26b-a4b', prices, 1_000_000, 1_000_000,
    ).selected).toBeNull()
  })

  it('resolves explicit serving-format and instruction aliases', () => {
    const prices = [
      pricedModel('meta-llama/llama-3.1-70b-instruct', 'Meta', 0.4, 0.4),
      pricedModel('qwen/qwen3-235b-a22b', 'Qwen', 0.2, 0.6),
    ]

    expect(resolveHostedPricing(
      'nvidia/Llama-3.1-70B-Instruct-FP8', prices, 1_000_000, 1_000_000,
    ).selected?.provider).toBe('Meta')
    expect(resolveHostedPricing(
      'nvidia/Qwen3-235B-A22B-NVFP4', prices, 1_000_000, 1_000_000,
    ).selected?.provider).toBe('Qwen')
  })

  it('prices a RedHatAI re-quantised checkpoint as the checkpoint it republishes', () => {
    const prices = [
      pricedModel('google/gemma-4-26b-a4b-it', 'Google', 0.1, 0.3),
      pricedModel('z-ai/glm-5.2', 'Z.ai', 1, 3),
      pricedModel('z-ai/glm-5.3', 'Z.ai', 1.5, 4.5),
      pricedModel('meta-llama/llama-4-scout', 'Meta', 0.1, 0.3),
      pricedModel('nvidia/nemotron-3-ultra-550b-a55b', 'NVIDIA', 2, 6),
    ]
    const provider = (id: string) => resolveHostedPricing(id, prices, 1_000_000, 1_000_000).selected?.id
    expect(provider('RedHatAI/gemma-4-26B-A4B-it')).toBe('google/gemma-4-26b-a4b-it')
    expect(provider('RedHatAI/gemma-4-26B-A4B-it-FP8-dynamic')).toBe('google/gemma-4-26b-a4b-it')
    expect(provider('RedHatAI/gemma-4-26B-A4B-it-NVFP4')).toBe('google/gemma-4-26b-a4b-it')
    expect(provider('RedHatAI/GLM-5.2-FP8')).toBe('z-ai/glm-5.2')
    expect(provider('RedHatAI/GLM-5.2-NVFP4-FP8')).toBe('z-ai/glm-5.2')
    expect(provider('RedHatAI/GLM-5.3-MXFP4')).toBe('z-ai/glm-5.3')
    expect(provider('RedHatAI/Llama-4-Scout-17B-16E-Instruct-FP8-dynamic')).toBe('meta-llama/llama-4-scout')
    expect(provider('RedHatAI/NVIDIA-Nemotron-3-Ultra-550B-A55B-FP8-block')).toBe('nvidia/nemotron-3-ultra-550b-a55b')
  })

  it('keeps a RedHatAI checkpoint apart from a different version or size of the same family', () => {
    const prices = [pricedModel('z-ai/glm-5.3', 'Z.ai', 1, 3), pricedModel('google/gemma-4-31b-it', 'Google', 1, 3)]
    const match = (id: string) => resolveHostedPricing(id, prices, 1_000_000, 1_000_000).selected
    expect(match('RedHatAI/GLM-5.2-FP8')).toBeNull()
    expect(match('RedHatAI/gemma-4-26B-A4B-it')).toBeNull()
  })

  it('ignores invalid price records', () => {
    const prices = [
      pricedModel('provider/model-a', 'Invalid', Number.NaN, 1),
      pricedModel('other/model-a', 'Valid', 1, 2),
    ]
    const result = resolveHostedPricing('owner/model-a', prices, 1_000_000, 1_000_000)

    expect(result.selected?.provider).toBe('Valid')
    expect(result.matches).toHaveLength(1)
  })
})
