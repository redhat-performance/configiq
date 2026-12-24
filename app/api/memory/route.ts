import { NextRequest, NextResponse } from 'next/server'
import { KvCacheCalcRequestSchema } from '@/lib/api/schemas'
import { callKvCacheCalc, generateKvRequestId } from '@/lib/api/kv-cache-calc'
import { errorStatusFor } from '@/lib/api/upstream-errors'
import { recordErrorCode } from '@/lib/otel-metrics'

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const validated = KvCacheCalcRequestSchema.parse(body)
    const result = await callKvCacheCalc(validated)

    if (result.status === 'failed') {
      const httpStatus = errorStatusFor(result.error.code)
      recordErrorCode('/api/memory', result.error.code, httpStatus)
      return NextResponse.json(result, { status: httpStatus })
    }

    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err: unknown) {
    const requestId = generateKvRequestId()

    if (err instanceof Error && err.constructor.name === 'ZodError') {
      recordErrorCode('/api/memory', 'INVALID_REQUEST', 400)
      const zodErr = err as Error & { issues: unknown[] }
      return NextResponse.json(
        {
          requestId,
          status: 'failed',
          error: {
            code: 'INVALID_REQUEST',
            message: 'Request validation failed',
            details: zodErr.issues,
          },
        },
        { status: 400 }
      )
    }

    recordErrorCode('/api/memory', 'INTERNAL_ERROR', 500)
    return NextResponse.json(
      {
        requestId,
        status: 'failed',
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'An unexpected error occurred',
        },
      },
      { status: 500 }
    )
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  })
}
