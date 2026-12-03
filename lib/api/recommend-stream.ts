import type { RecommendResponse } from './recommend'

/**
 * A failure reading a recommendation response. `code` is the API's error code
 * when the server sent one, so callers can explain the failure without
 * re-parsing the message.
 */
export class RecommendStreamError extends Error {
  readonly code: string | null

  constructor(message: string, code: string | null = null) {
    super(message)
    this.name = 'RecommendStreamError'
    this.code = code
  }
}

/**
 * Read the server-sent event response produced by the `/api/recommend` route
 * and return its terminal recommendation.
 *
 * The service owns the GPU search window, so the stream carries exactly one
 * `completed` event; the parser still tolerates an already-normalized JSON
 * response from an older ConfigIQ gateway.
 */
export async function readRecommendStream(
  response: Response,
): Promise<RecommendResponse> {
  if (!response.ok) {
    let message = `Recommendation request failed (${response.status})`
    let code: string | null = null
    try {
      const body = await response.json() as {
        error?: { message?: unknown; code?: unknown }
        detail?: unknown
      }
      if (typeof body.error?.message === 'string') message = body.error.message
      else if (typeof body.detail === 'string') message = body.detail
      if (typeof body.error?.code === 'string') code = body.error.code
    } catch { /* retain the HTTP error */ }
    throw new RecommendStreamError(message, code)
  }

  // Older ConfigIQ gateways may return already-normalized JSON even when
  // streaming was requested. Keep that response compatible with the SSE path.
  if (response.headers.get('content-type')?.includes('application/json')) {
    const body: unknown = await response.json()
    if (
      body && typeof body === 'object' &&
      ((body as RecommendResponse).status === 'completed' || (body as RecommendResponse).status === 'failed')
    ) {
      return body as RecommendResponse
    }
    throw new RecommendStreamError('Recommendation API returned an invalid JSON response')
  }

  if (!response.body) throw new RecommendStreamError('Recommendation stream unavailable')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let completed: RecommendResponse | null = null

  const handleBlock = (block: string) => {
    const dataLine = block
      .split('\n')
      .map(line => line.trimEnd())
      .find(line => line.startsWith('data:'))
    if (!dataLine) return

    const event = JSON.parse(dataLine.slice(5).trimStart()) as { type?: string; response?: RecommendResponse }
    if (event.type === 'completed' && event.response) completed = event.response
  }

  while (true) {
    const { value, done } = await reader.read()
    buffer = (buffer + decoder.decode(value, { stream: !done })).replaceAll('\r\n', '\n')
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() ?? ''
    blocks.forEach(handleBlock)
    if (done) break
  }

  if (buffer.trim()) handleBlock(buffer)
  if (!completed) throw new RecommendStreamError('Recommendation stream ended before a result was received')
  return completed
}
