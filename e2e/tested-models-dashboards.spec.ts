import { expect, type APIRequestContext } from '@playwright/test'
import { test } from './live-build'
import type { RegistryPair, TestedModelsRegistry } from '../lib/tested-models/registry-types'

/**
 * The measured-envelope contract for a deployed tested-model bundle.
 *
 * The bundle is installed independently of the webapp image, so its payloads
 * can lag what the reader expects. That skew is invisible to a type checker
 * and to unit tests, because the page simply draws no curves: a stale bundle
 * once served empty envelopes under copy that said the graph was available.
 *
 * These cases hold the deployment to the contract the reader enforces. Every
 * pair that declares a dashboard must serve a schema-2 payload with at least
 * one point the chart can place, and the pair page must draw that envelope
 * rather than the unsupported-schema or missing-data notice.
 */

const UNSUPPORTED_NOTICE = 'Dashboard data uses a schema this build does not support'
const MISSING_NOTICE = 'Dashboard data is unavailable for this pair'
const NO_CURVE_NOTICE = 'No throughput curve is available yet.'
const NOTICE_PATTERN = new RegExp(`(${UNSUPPORTED_NOTICE}|${MISSING_NOTICE})`)

/** The fields the chart reads: two axes plus the two edges of the band. */
interface DashboardPoint {
  concurrency?: unknown
  throughput?: unknown
  throughputMin?: unknown
  throughputMax?: unknown
}

interface DashboardPayload {
  schemaVersion?: unknown
  throughputCurves?: { points?: DashboardPoint[] }[]
}

function isCoordinate(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value)
}

function drawablePoints(payload: DashboardPayload): number {
  return (payload.throughputCurves ?? [])
    .flatMap(curve => curve.points ?? [])
    .filter(point => isCoordinate(point.concurrency)
      && isCoordinate(point.throughput)
      && isCoordinate(point.throughputMin)
      && isCoordinate(point.throughputMax))
    .length
}

async function readRegistry(request: APIRequestContext): Promise<TestedModelsRegistry> {
  const response = await request.get('/api/tested-models')
  expect(response.status(), 'GET /api/tested-models').toBe(200)
  return await response.json() as TestedModelsRegistry
}

function dashboardUrl(pair: RegistryPair): string {
  return `/api/tested-models/dashboard/${encodeURIComponent(pair.id)}`
}

function declaredDashboards(registry: TestedModelsRegistry): RegistryPair[] {
  return registry.pairs.filter(pair => pair.dashboardPath !== null)
}

test('every pair that declares a dashboard serves a payload the chart can draw', async ({ request }) => {
  const declared = declaredDashboards(await readRegistry(request))
  test.skip(declared.length === 0, 'The deployed registry declares no measured dashboard')

  // Soft assertions so one stale pair reports its own failure instead of
  // hiding the rest behind the first error.
  for (const pair of declared) {
    const response = await request.get(dashboardUrl(pair))
    expect.soft(response.status(), `${pair.id}: dashboard route`).toBe(200)
    if (response.status() !== 200) continue

    const payload = await response.json() as DashboardPayload
    expect.soft(payload.schemaVersion, `${pair.id}: dashboard schema`).toBe(2)
    expect.soft(drawablePoints(payload), `${pair.id}: drawable points`).toBeGreaterThan(0)
  }
})

test('the pair page draws the envelope the API can serve', async ({ page, request }) => {
  const declared = declaredDashboards(await readRegistry(request))
  test.skip(declared.length === 0, 'The deployed registry declares no measured dashboard')

  // Prefer a pair the API can serve, so this exercises the chart itself; when
  // every dashboard is unavailable it checks the notice that replaces it.
  let servable: RegistryPair | null = null
  for (const pair of declared) {
    if ((await request.get(dashboardUrl(pair))).status() === 200) {
      servable = pair
      break
    }
  }
  const pair = servable ?? declared[0]

  await page.goto(`/tested-models/${pair.id}`)
  const notice = page.getByText(NOTICE_PATTERN)

  if (!servable) {
    await expect(notice, `${pair.id}: unavailable notice`).toBeVisible()
    await expect(page.getByText(NO_CURVE_NOTICE), `${pair.id}: empty chart`).toBeVisible()
    return
  }

  await expect(notice, `${pair.id}: unavailable notice`).toHaveCount(0)
  await expect(page.locator('[aria-label="Chart legend"]'), `${pair.id}: chart legend`).toBeVisible()
  await expect(page.getByText(NO_CURVE_NOTICE), `${pair.id}: empty chart`).toHaveCount(0)
})
