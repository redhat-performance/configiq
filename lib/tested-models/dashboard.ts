/**
 * Server-only dashboard loader shared by the dashboard and classify routes.
 *
 * The pair page draws `throughputCurves`, which dashboard schema v2 introduced.
 * A payload the reader cannot draw must be reported as unavailable instead of
 * being rendered as an empty chart, and the classifier response must not
 * promise a graph that does not exist.
 */

import { readFile } from 'node:fs/promises'

/** The pair page reads `throughputCurves`, which schema v2 introduced. */
export const SUPPORTED_DASHBOARD_SCHEMA_VERSION = 2

const PAIR_ID_PATTERN = /^[a-z0-9_]+$/

export function dashboardPath(pairId: string): string {
  return `${process.env.TESTED_MODELS_DIR ?? '/tested-models'}/dashboard/${pairId}.json`
}

export function dashboardSchemaVersion(payload: unknown): unknown {
  return payload && typeof payload === 'object'
    ? (payload as { schemaVersion?: unknown }).schemaVersion
    : undefined
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * The chart plots `throughput` against `concurrency` and draws a band between
 * `throughputMin` and `throughputMax`, so a point missing any of them cannot be
 * drawn even though it is present in the array.
 */
function isDrawablePoint(point: unknown): boolean {
  if (!point || typeof point !== 'object') return false
  const candidate = point as Record<string, unknown>
  return isFiniteNumber(candidate.concurrency)
    && isFiniteNumber(candidate.throughput)
    && isFiniteNumber(candidate.throughputMin)
    && isFiniteNumber(candidate.throughputMax)
}

/**
 * True when the payload has at least one curve with at least one point the
 * chart can place. A schema-2 payload with no curves, or with points that carry
 * no coordinates, is still not a usable graph.
 */
export function isRenderableDashboard(payload: unknown): boolean {
  if (dashboardSchemaVersion(payload) !== SUPPORTED_DASHBOARD_SCHEMA_VERSION) return false
  const curves = (payload as { throughputCurves?: unknown }).throughputCurves
  if (!Array.isArray(curves)) return false
  return curves.some(curve => {
    if (!curve || typeof curve !== 'object') return false
    const points = (curve as { points?: unknown }).points
    return Array.isArray(points) && points.some(isDrawablePoint)
  })
}

export async function readDashboardPayload(pairId: string): Promise<unknown> {
  if (!PAIR_ID_PATTERN.test(pairId)) throw new Error('Invalid pair ID')
  return JSON.parse(await readFile(dashboardPath(pairId), 'utf8')) as unknown
}

/**
 * Whether a pair's measured graph can actually be drawn. Callers use this
 * before promising a graph, so a missing or stale artifact cannot surface as an
 * empty chart with copy that says the graph is available.
 */
export async function isDashboardAvailable(pairId: string | null | undefined): Promise<boolean> {
  if (!pairId) return false
  try {
    return isRenderableDashboard(await readDashboardPayload(pairId))
  } catch {
    return false
  }
}
