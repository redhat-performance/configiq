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

/**
 * True when the payload has at least one curve with at least one point, so the
 * chart has something to draw. A schema-2 payload with no curves is still not a
 * usable graph.
 */
export function isRenderableDashboard(payload: unknown): boolean {
  if (dashboardSchemaVersion(payload) !== SUPPORTED_DASHBOARD_SCHEMA_VERSION) return false
  const curves = (payload as { throughputCurves?: unknown }).throughputCurves
  if (!Array.isArray(curves)) return false
  return curves.some(curve => {
    if (!curve || typeof curve !== 'object') return false
    const points = (curve as { points?: unknown }).points
    return Array.isArray(points) && points.length > 0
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
