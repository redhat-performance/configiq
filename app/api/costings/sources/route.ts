// GET /api/costings/sources
// Same-origin proxy for the aicostings /sources endpoint. Returns the raw shape
// { sources: [{ id, label, description }] } describing the available hosted-model
// pricing feeds — the API owns both the feed list and their display labels, so
// the frontend selector is fully API-driven.
//
// The browser must call this route rather than aicostings directly, so the
// per-host gateway is resolved server-side. Keeps the .dev/.io two-host split
// correct client-side (no build-time NEXT_PUBLIC_AICOSTINGS_API_URL).

import { NextResponse } from 'next/server'
import { recordErrorCode } from '@/lib/otel-metrics'
import { costingsAvailability, costingsGatewayUrl } from '@/lib/api/optional-services'

const DEFAULT_TIMEOUT_SECONDS = 30

export async function GET() {
  // No default host: an installation without a pricing service reports that
  // rather than fetching from a public one it may not be able to reach.
  const baseUrl = costingsGatewayUrl()
  if (!baseUrl) {
    recordErrorCode('/api/costings/sources', 'COSTINGS_UNCONFIGURED', 503)
    return NextResponse.json(
      {
        status: 'failed',
        error: { code: 'COSTINGS_UNCONFIGURED', message: costingsAvailability().reason },
      },
      { status: 503, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } },
    )
  }
  const timeoutSeconds =
    parseInt(process.env.AICOSTINGS_TIMEOUT_SECONDS || '', 10) || DEFAULT_TIMEOUT_SECONDS

  try {
    const res = await fetch(`${baseUrl}/sources`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    })

    if (!res.ok) {
      recordErrorCode('/api/costings/sources', 'COSTINGS_ERROR', 502)
      return NextResponse.json(
        {
          status: 'failed',
          error: { code: 'COSTINGS_ERROR', message: `aicostings /sources returned ${res.status}` },
        },
        { status: 502, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } },
      )
    }

    const data = await res.json()
    return NextResponse.json(data, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        // Feed metadata changes rarely; cache generously.
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      },
    })
  } catch (err: unknown) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      recordErrorCode('/api/costings/sources', 'COSTINGS_TIMEOUT', 504)
      return NextResponse.json(
        { status: 'failed', error: { code: 'COSTINGS_TIMEOUT', message: 'aicostings API timed out' } },
        { status: 504, headers: { 'Access-Control-Allow-Origin': '*' } },
      )
    }
    recordErrorCode('/api/costings/sources', 'COSTINGS_UNAVAILABLE', 502)
    return NextResponse.json(
      { status: 'failed', error: { code: 'COSTINGS_UNAVAILABLE', message: 'aicostings API is unreachable' } },
      { status: 502, headers: { 'Access-Control-Allow-Origin': '*' } },
    )
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  })
}
