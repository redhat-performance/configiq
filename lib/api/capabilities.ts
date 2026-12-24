/**
 * The shape of `/api/capabilities`, and how the browser reads it.
 *
 * `available` describes configuration, not reachability: it answers "does this
 * deployment have a pricing service at all", while an outage is a transient
 * failure the feature reports on its own. Keeping the two apart is what lets
 * the UI say "no pricing service is configured here" instead of guessing from a
 * failed request.
 *
 * Unknown is treated as available. If the capabilities probe itself fails, the
 * app is already degraded; turning every optional feature off on top of that
 * would assert something about the deployment that was never established. A
 * feature that is genuinely absent still reports its own error when used.
 */

export interface ServiceAvailability {
  available: boolean
  /** Why the service is unavailable; null when it is available. */
  reason: string | null
}

export interface Capabilities {
  costings: ServiceAvailability
  /** Whether this deployment can render a deployment artifact for download. */
  deploy: ServiceAvailability
  hfConfig: ServiceAvailability
  inferencex: ServiceAvailability
  assistant: ServiceAvailability
  /**
   * Whether this deployment can browse the published recipe catalog without a
   * cluster. Unlike the others, anything but an explicit `available: true` is
   * unavailable: it is a page that exists only because a service does, so an
   * unknown answer must not show a link to it.
   */
  recipes: ServiceAvailability
}

const UNKNOWN_SERVICE: ServiceAvailability = { available: true, reason: null }

export const UNKNOWN_CAPABILITIES: Capabilities = {
  costings: UNKNOWN_SERVICE,
  deploy: UNKNOWN_SERVICE,
  hfConfig: UNKNOWN_SERVICE,
  inferencex: UNKNOWN_SERVICE,
  assistant: UNKNOWN_SERVICE,
  recipes: { available: false, reason: null },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseService(value: unknown): ServiceAvailability {
  if (!isRecord(value)) return UNKNOWN_SERVICE
  if (value.available !== false) return UNKNOWN_SERVICE
  return {
    available: false,
    reason: typeof value.reason === 'string' && value.reason.trim().length > 0
      ? value.reason
      : null,
  }
}

function parseOffered(value: unknown): ServiceAvailability {
  if (isRecord(value) && value.available === true) return { available: true, reason: null }
  return {
    available: false,
    reason: isRecord(value) && typeof value.reason === 'string' && value.reason.trim() ? value.reason : null,
  }
}

export function parseCapabilities(payload: unknown): Capabilities {
  const record = isRecord(payload) ? payload : {}
  return {
    costings: parseService(record.costings),
    deploy: parseService(record.deploy),
    hfConfig: parseService(record.hfConfig),
    inferencex: parseService(record.inferencex),
    assistant: parseService(record.assistant),
    recipes: parseOffered(record.recipes),
  }
}
