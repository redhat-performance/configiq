import { NextResponse } from 'next/server'
import {
  SUPPORTED_DASHBOARD_SCHEMA_VERSION,
  dashboardSchemaVersion,
  isRenderableDashboard,
  readDashboardPayload,
} from '@/lib/tested-models/dashboard'

export const dynamic = 'force-dynamic'

export async function GET(_request: Request, context: { params: Promise<{ pairId: string }> }) {
  const { pairId } = await context.params
  if (!/^[a-z0-9_]+$/.test(pairId)) {
    return NextResponse.json({ error: 'Invalid pair ID' }, { status: 400 })
  }

  let payload: unknown
  try {
    payload = await readDashboardPayload(pairId)
  } catch {
    return NextResponse.json({ error: 'Dashboard data unavailable' }, { status: 404 })
  }

  const schemaVersion = dashboardSchemaVersion(payload)
  // An older file cannot be rendered as an empty chart: reject it so the page
  // can explain the version skew instead of claiming the pair has no curves.
  if (schemaVersion !== SUPPORTED_DASHBOARD_SCHEMA_VERSION) {
    return NextResponse.json(
      { error: `Dashboard schema ${String(schemaVersion)} is not supported` },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  if (!isRenderableDashboard(payload)) {
    return NextResponse.json(
      { error: 'Dashboard has no measured curves' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } })
}
