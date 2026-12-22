import { NextRequest, NextResponse } from 'next/server'
import { EngineMemoryRequestSchema } from '@/lib/api/schemas'
import { callEngineMemory, generateEngineMemoryRequestId } from '@/lib/api/engine-memory'
import { recordErrorCode } from '@/lib/otel-metrics'

const ROUTE = '/api/memory/engine'

const ERROR_STATUS_MAP: Record<string, number> = {
  INVALID_REQUEST: 400,
  AISIM_NOT_CONFIGURED: 503,
  AISIM_UNAVAILABLE: 502,
  AISIM_UNSUPPORTED: 422,
  AISIM_TIMEOUT: 504,
  AISIM_INVALID_RESPONSE: 502,
  SIMULATOR_MISMATCH: 502,
  INTERNAL_ERROR: 500,
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const validated = EngineMemoryRequestSchema.parse(body)
    const result = await callEngineMemory(validated)

    if (result.status === 'failed') {
      const httpStatus = ERROR_STATUS_MAP[result.error.code] ?? 500
      recordErrorCode(ROUTE, result.error.code, httpStatus)
      return NextResponse.json(result, { status: httpStatus })
    }

    return NextResponse.json(result, { status: 200, headers: { 'Cache-Control': 'no-store' } })
  } catch (err: unknown) {
    const requestId = generateEngineMemoryRequestId()

    if (err instanceof Error && err.constructor.name === 'ZodError') {
      recordErrorCode(ROUTE, 'INVALID_REQUEST', 400)
      const zodErr = err as Error & { issues: unknown[] }
      return NextResponse.json(
        {
          requestId,
          status: 'failed',
          error: { code: 'INVALID_REQUEST', message: 'Request validation failed', details: zodErr.issues },
        },
        { status: 400 },
      )
    }

    recordErrorCode(ROUTE, 'INTERNAL_ERROR', 500)
    return NextResponse.json(
      {
        requestId,
        status: 'failed',
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'An unexpected error occurred',
        },
      },
      { status: 500 },
    )
  }
}
