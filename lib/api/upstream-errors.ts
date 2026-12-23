/**
 * Classify an AISimulators error response into the code the UI acts on.
 *
 * The service answers two different client-actionable conditions with 422: a
 * request it cannot represent (a capability or constraint limit, with a message
 * naming it) and a search that evaluated the workload and found nothing that
 * meets it. Collapsing both into "no configuration" hides the first behind a
 * generic title, so the two get distinct codes and the message is always
 * forwarded unchanged.
 */

export interface UpstreamErrorContext {
  /** The upstream returned a request-validation list instead of one message. */
  validation?: boolean
  /** The service's machine-readable code, when the body carries one. */
  code?: string
}

/**
 * Refusals the service already classified as a workload that cannot fit the
 * selected hardware. They stay distinct because the cheapest fix differs: a
 * model that does not fit needs more memory (more GPUs, a quantized variant),
 * while a batch that exceeds the KV cache is usually resolved by lowering
 * concurrency or shortening the context. `OOM` is here for a gateway that
 * already normalized the refusal to the single code older builds emitted. A
 * `Map` keeps the lookup to declared entries, so an inherited name such as
 * `constructor` in an upstream body stays an unknown code.
 */
const RESOURCE_REFUSAL_CODES = new Map<string, string>([
  ['INSUFFICIENT_MEMORY', 'OOM_MODEL'],
  ['KV_CACHE_CAPACITY', 'OOM_KV_CACHE'],
  ['OOM', 'OOM'],
])

/**
 * The service's own wording for a completed search that found no fit. These
 * are answers, not capability limits: the request was representable, the
 * search simply ran out of configurations that met it.
 */
const NO_FIT_PHRASES = [
  'no configuration meets the specified requirements',
  'no gpu configuration on',
  'reached its time budget',
  'no deployment_mode has a viable parallel config',
  'noviableparallelconfig',
]

export function isNoFitMessage(message: string): boolean {
  const lower = message.toLowerCase()
  return NO_FIT_PHRASES.some(phrase => lower.includes(phrase))
}

/**
 * The UI code for a refusal the upstream already classified, or undefined when
 * the code is absent or unrecognized. A caller that must not lose the
 * classification to a later wording fallback asks this directly.
 */
export function resourceRefusalCode(code: string | undefined): string | undefined {
  return code === undefined ? undefined : RESOURCE_REFUSAL_CODES.get(code)
}

export function classifyUpstreamStatus(
  status: number,
  message: string,
  context: UpstreamErrorContext = {},
): string {
  if (status === 401 || status === 403) return 'AUTH_REQUIRED'
  if (status === 404) return 'MODEL_NOT_FOUND'
  if (status === 429) return 'AISIM_BUSY'
  if (status === 504) return 'AISIM_TIMEOUT'
  if (status >= 500) return 'AISIM_UNAVAILABLE'
  const resourceRefusal = resourceRefusalCode(context.code)
  if (resourceRefusal) return resourceRefusal
  if (status === 422) {
    if (context.validation) return 'INVALID_REQUEST'
    return isNoFitMessage(message) ? 'AISIM_NO_CONFIGURATION' : 'AISIM_UNSUPPORTED'
  }
  if (status >= 400) return 'INVALID_REQUEST'
  return 'AISIM_INVALID_RESPONSE'
}

/**
 * The HTTP status a same-origin route answers with for each error code the
 * AISimulators clients produce. A code no client emits is a fault in this app,
 * so it answers 500. A `Map` keeps the lookup to declared entries.
 */
const ERROR_STATUS = new Map<string, number>([
  ['INVALID_REQUEST', 400],
  ['AISIM_NOT_CONFIGURED', 503],
  ['AISIM_UNAVAILABLE', 502],
  ['AISIM_TIMEOUT', 504],
  ['AISIM_INVALID_RESPONSE', 502],
  ['AISIM_NO_CONFIGURATION', 422],
  ['AISIM_BUSY', 429],
  ['AISIM_UNSUPPORTED', 422],
  ['OOM', 422],
  ['OOM_MODEL', 422],
  ['OOM_KV_CACHE', 422],
  ['SIMULATOR_MISMATCH', 502],
  ['INTERNAL_ERROR', 500],
])

export function errorStatusFor(code: string): number {
  return ERROR_STATUS.get(code) ?? 500
}
