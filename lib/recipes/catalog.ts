/**
 * The published recipe catalog, read through the site's same-origin proxy.
 *
 * Nothing here is cluster-specific, so none of it carries a project, a hardware
 * class or a verdict: a recipe is shown as published, with its evidence.
 */

import { z } from 'zod'

import { benchmarkSchema, recipeCardSchema } from '@/shared/embed-protocol/recipes'

export const catalogRecipeSchema = z.object({
  entryId: z.string(),
  sourceSha: z.string().nullable(),
  path: z.string().nullable(),
  precision: z.string().nullable(),
  model: z.string(),
  recipe: z.string(),
  checkpoint: z.string(),
  platform: z.string(),
  gpu: z.string().nullable(),
  maturity: z.string(),
  scope: z.string(),
  configuration: z.string(),
  servingArgs: z.string(),
  notes: z.string(),
  benchmarks: z.array(benchmarkSchema),
  manifest: z.object({ available: z.boolean(), reason: z.string().nullable() }),
})

export const catalogBrowseSchema = z.object({
  revision: z.string().nullable(),
  cards: z.array(recipeCardSchema),
  gpus: z.array(z.string()),
  platforms: z.array(z.string()),
  recipes: z.array(catalogRecipeSchema).nullable(),
})

export type CatalogRecipe = z.infer<typeof catalogRecipeSchema>
export type CatalogBrowse = z.infer<typeof catalogBrowseSchema>

export interface CatalogQuery {
  model?: string
  gpu?: string
  platform?: string
}

/** A refusal with the code the service (or the proxy) gave, so a caller never reads the message. */
export class CatalogError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message)
    this.name = 'CatalogError'
  }
}

async function refusal(response: Response, fallback: string): Promise<CatalogError> {
  let payload: unknown = null
  try { payload = await response.json() } catch { /* not JSON */ }
  const body = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  return new CatalogError(
    typeof body.code === 'string' ? body.code : 'recipes_failed',
    typeof body.message === 'string' && body.message ? body.message : fallback,
    response.status,
  )
}

/** The query parameters the catalog request carries for a view. */
export function catalogParams(query: CatalogQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query)) if (value) params.set(name, value)
  return params
}

export async function fetchCatalog(query: CatalogQuery, signal?: AbortSignal): Promise<CatalogBrowse> {
  const params = catalogParams(query)
  let response: Response
  try {
    response = await fetch(`/api/recipes/catalog?${params}`, { headers: { Accept: 'application/json' }, signal })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new CatalogError('recipes_unavailable', 'The recipes service could not be reached.', 0)
  }
  if (!response.ok) throw await refusal(response, 'The recipes could not be loaded.')
  const parsed = catalogBrowseSchema.safeParse(await response.json())
  if (!parsed.success) throw new CatalogError('invalid_response', 'The recipes service answered with something unexpected.', 502)
  return parsed.data
}

/** Where a recipe's verified source manifest is downloaded from. */
export function manifestHref(entryId: string): string {
  return `/api/recipes/manifest?entryId=${encodeURIComponent(entryId)}`
}

export async function fetchManifest(entryId: string, signal?: AbortSignal): Promise<string> {
  let response: Response
  try {
    response = await fetch(manifestHref(entryId), { headers: { Accept: 'application/yaml' }, signal })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new CatalogError('recipes_unavailable', 'The recipes service could not be reached.', 0)
  }
  if (!response.ok) throw await refusal(response, 'The manifest could not be loaded.')
  return response.text()
}
