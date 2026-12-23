import type { EngineMemoryRequest } from './schemas'
import { gatewayTimeoutSeconds } from './timeout'

/**
 * Memory for one role of an evaluated engine section.
 *
 * `POST /memory` reads the role's limits from the section, so this client
 * forwards what a saved result carries and never translates a limit into a
 * sizing field. Figures are per GPU, as the service reports them.
 */

export interface EngineMemoryResult {
  requestId: string
  status: 'completed'
  /** Simulator that answered, as the API reported it. */
  simulator: string
  /** The role the API sized. */
  role: 'agg' | 'prefill' | 'decode'
  weightsBytes: number
  /** KV cache one request of the stated workload holds on one GPU. */
  kvPerRequestBytes: number | null
  warnings: string[]
}

export interface EngineMemoryErrorResponse {
  requestId: string
  status: 'failed'
  error: { code: string; message: string }
}

export type EngineMemoryResponse = EngineMemoryResult | EngineMemoryErrorResponse

export function generateEngineMemoryRequestId(): string {
  return 'em_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12)
}

function makeError(requestId: string, code: string, message: string): EngineMemoryErrorResponse {
  return { requestId, status: 'failed', error: { code, message } }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function isRole(value: unknown): value is EngineMemoryResult['role'] {
  return value === 'agg' || value === 'prefill' || value === 'decode'
}

export async function callEngineMemory(request: EngineMemoryRequest): Promise<EngineMemoryResponse> {
  const requestId = generateEngineMemoryRequestId()
  const baseUrl = process.env.AISIMULATORS_GATEWAY_URL
  const timeoutSeconds = gatewayTimeoutSeconds()

  if (!baseUrl) {
    return makeError(requestId, 'AISIM_NOT_CONFIGURED', 'AISimulators API URL is not configured')
  }

  const payload: Record<string, unknown> = {
    model_path: request.model_path,
    system: request.system,
    simulator: request.simulator,
    engine: request.engine,
    role: request.role,
    isl: request.isl,
    osl: request.osl,
  }
  if (request.model_config != null) payload.model_config = request.model_config

  let response: Response
  try {
    response = await fetch(`${baseUrl}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    })
  } catch (err: unknown) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return makeError(requestId, 'AISIM_TIMEOUT', `The AISimulators API did not respond within ${timeoutSeconds} seconds`)
    }
    return makeError(requestId, 'AISIM_UNAVAILABLE', 'AISimulators API is unreachable')
  }

  if (!response.ok) {
    let detail = `AISimulators API returned HTTP ${response.status}`
    try {
      const body = await response.json() as { detail?: unknown; error?: { message?: unknown } }
      if (typeof body.detail === 'string') detail = body.detail
      else if (typeof body.error?.message === 'string' && body.error.message.length > 0) {
        detail = body.error.message
      }
    } catch { /* keep the status text */ }
    // A 422 is the API's explicit statement that it cannot answer this request.
    return makeError(requestId, response.status === 422 ? 'AISIM_UNSUPPORTED' : 'AISIM_UNAVAILABLE', detail)
  }

  let data: Record<string, unknown>
  try {
    const parsed: unknown = await response.json()
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return makeError(requestId, 'AISIM_INVALID_RESPONSE', 'AISimulators returned no memory data')
    }
    data = parsed as Record<string, unknown>
  } catch {
    return makeError(requestId, 'AISIM_INVALID_RESPONSE', 'AISimulators API returned non-JSON response')
  }

  // The caller named a simulator, so the answer must say it came from that one.
  const answered = typeof data.simulator === 'string' ? data.simulator.trim() : ''
  if (answered !== request.simulator) {
    return makeError(
      requestId,
      'SIMULATOR_MISMATCH',
      answered.length === 0
        ? `Requested ${request.simulator}, but the API did not say which simulator answered. No fallback was accepted.`
        : `Requested ${request.simulator}, but the API confirmed ${answered}. No fallback was accepted.`,
    )
  }

  const breakdown = data.memory_breakdown != null && typeof data.memory_breakdown === 'object'
    ? data.memory_breakdown as Record<string, unknown>
    : {}
  const weightsBytes = finiteNumber(breakdown.weights_bytes)
  if (weightsBytes == null || !isRole(data.role)) {
    return makeError(requestId, 'AISIM_INVALID_RESPONSE', 'The memory answer did not report weights and the role it sized')
  }
  if (data.role !== request.role) {
    return makeError(requestId, 'AISIM_INVALID_RESPONSE', `Asked for the ${request.role} role, but the API sized ${data.role}`)
  }

  return {
    requestId,
    status: 'completed',
    simulator: answered,
    role: data.role,
    weightsBytes,
    kvPerRequestBytes: finiteNumber(data.kv_per_request_bytes),
    warnings: Array.isArray(data.warnings)
      ? data.warnings.filter((warning): warning is string => typeof warning === 'string')
      : [],
  }
}
