/**
 * A model's architecture facts, as returned beside an evaluated answer by
 * `include=model_info`.
 *
 * This is not a sizing input. It lets a client tell an expert-parallel limit
 * that applies from one that is inapplicable on a dense model, using the same
 * resolution the deployment renderer performs. `available` is the answer to
 * "could these facts be established"; when it is false the facts are unknown,
 * never dense by default.
 */

export interface ModelInfo {
  /** The model id the run evaluated. */
  model: string
  /** Whether the config resolved to an architecture. */
  available: boolean
  /** True when expert layers exist. Null when the facts are unavailable. */
  isMoe: boolean | null
  /** The architecture the resolved config states, or null. */
  architecture: string | null
  /** Where the config came from, or null when unavailable. */
  source: 'resolved' | 'supplied-config' | null
  /** Why the facts are unavailable, when `available` is false. */
  reason: string | null
}

/** Parse the `model_info` section; null when the response carried none. */
export function parseModelInfo(value: unknown): ModelInfo | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.model !== 'string' || raw.model.length === 0) return null
  if (typeof raw.available !== 'boolean') return null
  const source = raw.source === 'resolved' || raw.source === 'supplied-config'
    ? raw.source
    : null
  // The service spells fields in snake case; a same-origin route that has
  // already parsed the section passes camel case. Accept both so a round trip
  // through the proxy does not silently drop the verdict.
  const isMoe = raw.is_moe ?? raw.isMoe
  return {
    model: raw.model,
    available: raw.available,
    isMoe: typeof isMoe === 'boolean' ? isMoe : null,
    architecture: typeof raw.architecture === 'string' && raw.architecture.length > 0
      ? raw.architecture
      : null,
    source,
    reason: typeof raw.reason === 'string' && raw.reason.length > 0 ? raw.reason : null,
  }
}
