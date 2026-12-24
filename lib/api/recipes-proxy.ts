/**
 * Same-origin proxies for the published recipe catalog.
 *
 * The browser never reaches the recipes service directly: its host differs per
 * deployment and is not public. These forward a bounded, allow-listed set of query
 * parameters, keep the status and the coded error the service chose, and pass a
 * manifest through as bytes so it is saved as published.
 */

import { NextRequest, NextResponse } from 'next/server'

import { gatewayTimeoutSeconds } from './timeout'
import { deployGatewayUrl } from './optional-services'
import { recordErrorCode } from '@/lib/otel-metrics'

const CATALOG_ROUTE = '/api/recipes/catalog'
const MANIFEST_ROUTE = '/api/recipes/manifest'

/** What each route may forward, and the longest a value may be. */
const CATALOG_PARAMS = { model: 200, gpu: 64, platform: 64 } as const
const MANIFEST_PARAMS = { entryId: 512 } as const

function failure(route: string, code: string, status: number, message: string): NextResponse {
  recordErrorCode(route, code, status)
  return NextResponse.json({ code, message }, { status })
}

function notConfigured(route: string): NextResponse {
  return failure(
    route,
    'AIMANIFESTS_NOT_CONFIGURED',
    503,
    'This deployment has no recipes service (AIMANIFESTS_GATEWAY_URL is unset).',
  )
}

function unavailable(route: string, status: 502 | 504): NextResponse {
  return status === 504
    ? failure(route, 'AIMANIFESTS_TIMEOUT', 504, 'The recipes service timed out')
    : failure(route, 'AIMANIFESTS_UNAVAILABLE', 502, 'The recipes service is unreachable')
}

/** Only the named parameters, each present once and within its bound. Null when one is not. */
function allowed(req: NextRequest, limits: Record<string, number>): URLSearchParams | null {
  const out = new URLSearchParams()
  for (const [name, limit] of Object.entries(limits)) {
    const values = req.nextUrl.searchParams.getAll(name)
    if (values.length > 1 || (values[0] ?? '').length > limit) return null
    if (values[0]) out.set(name, values[0])
  }
  return out
}

async function forward(
  req: NextRequest,
  route: string,
  path: string,
  limits: Record<string, number>,
  accept: string,
): Promise<{ response: Response } | { refusal: NextResponse }> {
  const baseUrl = deployGatewayUrl()
  if (!baseUrl) return { refusal: notConfigured(route) }
  const params = allowed(req, limits)
  if (!params) return { refusal: failure(route, 'INVALID_REQUEST', 422, 'Check the request.') }
  try {
    const response = await fetch(`${baseUrl}${path}?${params}`, {
      method: 'GET',
      headers: { Accept: accept },
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(gatewayTimeoutSeconds() * 1000)]),
    })
    return { response }
  } catch (err: unknown) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      if (req.signal.aborted) throw err
      return { refusal: unavailable(route, 504) }
    }
    return { refusal: unavailable(route, 502) }
  }
}

/** The service's own refusal, with its status, or a plain one when it sent none. */
async function relayRefusal(response: Response, route: string): Promise<NextResponse> {
  let payload: unknown = null
  try { payload = await response.json() } catch { /* not JSON */ }
  // Metrics take a bounded set of codes, so the service's own are mapped to ours.
  const served = payload && typeof payload === 'object' && 'code' in payload ? payload.code : null
  const code = served === 'invalid_request'
    ? 'INVALID_REQUEST'
    : served === 'manifest_unavailable' ? 'MANIFEST_UNAVAILABLE' : 'RECIPES_FAILED'
  recordErrorCode(route, code, response.status)
  return NextResponse.json(
    payload ?? { code: 'recipes_failed', message: 'The recipes service could not answer.' },
    { status: response.status, headers: { 'Cache-Control': 'no-store' } },
  )
}

/** GET /api/recipes/catalog -> the recipes service's GET /recipes/catalog. */
export async function handleCatalog(req: NextRequest): Promise<NextResponse> {
  const result = await forward(req, CATALOG_ROUTE, '/recipes/catalog', CATALOG_PARAMS, 'application/json')
  if ('refusal' in result) return result.refusal
  const { response } = result
  if (!response.ok) return relayRefusal(response, CATALOG_ROUTE)
  // The body can still fail after the headers arrived (a dropped connection
  // mid-transfer), and that is the service being unavailable, not invalid JSON
  // worth a framework 500.
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return failure(CATALOG_ROUTE, 'AIMANIFESTS_INVALID_RESPONSE', 502, 'The recipes service did not answer with JSON.')
  }
  return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } })
}

/** GET /api/recipes/manifest -> the recipes service's GET /recipes/manifest, as the bytes it sent. */
export async function handleManifest(req: NextRequest): Promise<NextResponse> {
  const result = await forward(req, MANIFEST_ROUTE, '/recipes/manifest', MANIFEST_PARAMS, 'application/yaml')
  if ('refusal' in result) return result.refusal
  const { response } = result
  if (!response.ok) return relayRefusal(response, MANIFEST_ROUTE)
  if (!(response.headers.get('content-type') ?? '').includes('application/yaml')) {
    // A mislabelled body would be saved as a corrupt manifest; fail loudly.
    // Cancel the transfer rather than leave it running behind a refused request.
    void response.body?.cancel().catch(() => {})
    return failure(MANIFEST_ROUTE, 'AIMANIFESTS_INVALID_RESPONSE', 502, 'The recipes service did not return a manifest.')
  }
  const headers = new Headers({
    'Content-Type': 'application/yaml; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  const disposition = response.headers.get('content-disposition')
  if (disposition) headers.set('Content-Disposition', disposition)
  return new NextResponse(response.body, { status: 200, headers })
}
