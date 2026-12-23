import { z } from 'zod'

const rate = z.number().nonnegative()
const tokenLimit = z.number().int().positive().nullable().optional()
const billingSchema = z.object({
  currency: z.literal('USD'),
  request_price: rate.default(0),
  input_cache_read_per_million: rate.optional(),
  input_cache_write_per_million: rate.optional(),
  cache_write_variant: z.boolean().optional(),
  // Conditions are evaluated per representative request, never monthly totals.
  overrides: z.array(z.object({
    min_prompt_tokens: z.number().int().nonnegative(),
    input_per_million: rate.optional(),
    output_per_million: rate.optional(),
    request_price: rate.optional(),
    input_cache_read_per_million: rate.optional(),
    input_cache_write_per_million: rate.optional(),
    cache_write_variant: z.boolean().optional(),
  }).strict()).default([]),
  unsupported: z.array(z.string()).default([]),
}).strict()

export const hostedModelSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  provider: z.string(),
  tier: z.enum(['fast', 'balanced', 'frontier']),
  price_per_m_input: rate,
  price_per_m_output: rate,
  context_window: tokenLimit,
  updated_at: z.string().nullable().optional(),
  source: z.enum(['openrouter', 'litellm', 'override', 'snapshot']).optional(),
  hugging_face_id: z.string().nullable().optional(),
  model_author: z.string().optional(),
  serving_provider: z.string().nullable().optional(),
  max_input_tokens: tokenLimit,
  max_output_tokens: tokenLimit,
  max_context_tokens: tokenLimit,
  billing: billingSchema.optional(),
})

export type FrontierModel = z.infer<typeof hostedModelSchema>

/**
 * Read a hosted-model catalogue one record at a time.
 *
 * A record the schema cannot read (a price term this build does not handle, a
 * field a newer pricing service added) is left out and counted, so one record
 * never takes the whole catalogue with it and a site and its pricing service
 * can be updated in either order. A malformed envelope is still rejected as a
 * unit so the hook retains its last-good data.
 *
 * An empty catalogue is a legitimate answer (an install with no hosted prices
 * to serve) and is returned as is. Only a catalogue whose every record is
 * unreadable is rejected, because that is corruption, not an answer.
 */
export function parseHostedModels(raw: unknown) {
  const envelope = z.object({
    models: z.array(z.unknown()),
    updated_at: z.string().nullable().optional(),
    stale: z.boolean().optional(),
  }).parse(raw)
  const parsed = envelope.models.map(record => hostedModelSchema.safeParse(record))
  const models = parsed.flatMap(result => result.success ? [result.data] : [])
  const rejectedModels = parsed.length - models.length
  if (models.length === 0 && rejectedModels > 0) {
    throw new Error(`The hosted-model catalogue has no readable record (${rejectedModels} rejected)`)
  }
  return { models, rejectedModels, updated_at: envelope.updated_at, stale: envelope.stale }
}
