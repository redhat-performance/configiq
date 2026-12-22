/**
 * The engine limits an answer was evaluated with, as returned by
 * `include=engine`.
 *
 * These are reported facts, not a request echo: a limit the caller left out is
 * still published with whatever the simulation resolved, and a limit nothing
 * could state is published as `not-modeled` rather than omitted. `POST /deploy`
 * renders exactly this section, so the deployment is the measured
 * configuration instead of a re-derivation of it.
 */

/** Why an engine limit holds the value it holds. */
export type EngineSource = 'evaluated' | 'requested' | 'backend-default' | 'not-modeled'

export interface EngineField {
  /** The limit, or null when the run states no value for it. */
  value: boolean | number | string | null
  source: EngineSource
}

/** Limits for one serving role (an aggregated deployment, or one P/D pool). */
export type EngineRole = {
  [K in (typeof LIMIT_FIELDS)[number]]: EngineField
} & {
  /** Model-server arguments the recipe needs beyond the limits. Opaque here. */
  extra_args: string[]
  /** Environment variables set on the role's model-server container. */
  env: Record<string, string>
  /**
   * A limit this build does not name is still carried to the renderer, so a
   * field added by the service is not silently dropped on the way to `/deploy`.
   */
  [field: string]: EngineRoleValue
}

/** A value the renderer forwards untouched, rather than a resolved limit. */
type EngineRoleValue = EngineField | string[] | Record<string, string>

/** The router configuration the evaluated run routed with. */
export interface EngineRouter {
  /** The reference policy, as the simulator's router build names it. */
  policy: string
  /** The configuration file inside that build. */
  path: string
  /** The digest of the configuration text the run evaluated. */
  sha256: string
  /** The router module version the simulator embeds, when it reports one. */
  version: string | null
}

/** The exact engine limits one answer evaluated. */
export interface EngineSection {
  model: string
  backend: string
  backend_version: string | null
  mode: 'agg' | 'disagg'
  agg: EngineRole | null
  prefill: EngineRole | null
  decode: EngineRole | null
  /** Null when the simulator reports no router configuration. */
  router: EngineRouter | null
}

const SOURCES = new Set<EngineSource>([
  'evaluated',
  'requested',
  'backend-default',
  'not-modeled',
])

/**
 * The limits every role must state.
 *
 * A role that omits one is still reported with `not-modeled` for it, so a
 * renderer reads the same shape whether the simulator answered or not. Keys
 * outside this list are carried too: the parser is field-driven, so a limit
 * added by the service is not dropped here while this list catches up.
 */
const LIMIT_FIELDS = [
  'replicas',
  'tensor_parallel_size',
  'pipeline_parallel_size',
  'data_parallel_size',
  'context_parallel_size',
  'decode_context_parallel_size',
  'moe_tensor_parallel_size',
  'moe_expert_parallel_size',
  'max_model_len',
  'max_num_seqs',
  'max_num_batched_tokens',
  'block_size',
  'gpu_memory_utilization',
  'enable_prefix_caching',
  'enable_chunked_prefill',
  'kv_cache_dtype',
  'quantization',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * One reported limit.
 *
 * A missing or unrecognized entry becomes `not-modeled` rather than an invented
 * number: the safe direction, because a deployment that needs the field then
 * refuses instead of rendering a value nobody stated.
 */
function parseEngineField(value: unknown): EngineField {
  if (!isRecord(value) || !SOURCES.has(value.source as EngineSource)) {
    return { value: null, source: 'not-modeled' }
  }
  const raw = value.value
  const valid = raw === null
    || typeof raw === 'boolean'
    || typeof raw === 'number'
    || typeof raw === 'string'
  return valid
    ? { value: raw, source: value.source as EngineSource }
    : { value: null, source: 'not-modeled' }
}

function parseEngineRole(value: unknown): EngineRole | null {
  if (!isRecord(value)) return null
  const role: Record<string, EngineRoleValue> = {}
  for (const field of LIMIT_FIELDS) {
    role[field] = parseEngineField(value[field])
  }
  // Everything else is carried as sent, so a value the renderer understands
  // but this file does not name still reaches it.
  for (const [name, raw] of Object.entries(value)) {
    if (name in role) continue
    const parsed = parseEngineRoleValue(raw)
    if (parsed !== undefined) role[name] = parsed
  }
  role.extra_args ??= []
  role.env ??= {}
  return role as EngineRole
}

/** A value the renderer forwards untouched, or undefined if it is not one. */
function parseEngineRoleValue(value: unknown): EngineRoleValue | undefined {
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === 'string') ? [...value] : undefined
  }
  if (!isRecord(value)) return undefined
  if ('source' in value) return parseEngineField(value)
  const entries = Object.entries(value)
  return entries.every(([, item]) => typeof item === 'string')
    ? (Object.fromEntries(entries) as Record<string, string>)
    : undefined
}

/** A router the section reports, or null when it reports none. */
function parseEngineRouter(value: unknown): EngineRouter | null {
  if (!isRecord(value)) return null
  const { policy, path, sha256, version } = value
  if (typeof policy !== 'string' || policy.length === 0) return null
  if (typeof path !== 'string' || path.length === 0) return null
  if (typeof sha256 !== 'string' || sha256.length === 0) return null
  return {
    policy,
    path,
    sha256,
    version: typeof version === 'string' && version.length > 0 ? version : null,
  }
}

/**
 * Validate an engine section from an API response.
 *
 * Returns null when the value is not a section at all, so a caller disables the
 * deploy action instead of forwarding a malformed section to the renderer.
 */
export function parseEngineSection(value: unknown): EngineSection | null {
  if (!isRecord(value)) return null
  const { model, backend, backend_version: backendVersion, mode } = value
  if (typeof model !== 'string' || model.length === 0) return null
  if (typeof backend !== 'string' || backend.length === 0) return null
  if (mode !== 'agg' && mode !== 'disagg') return null
  return {
    model,
    backend,
    backend_version: typeof backendVersion === 'string' && backendVersion.length > 0
      ? backendVersion
      : null,
    mode,
    agg: parseEngineRole(value.agg),
    prefill: parseEngineRole(value.prefill),
    decode: parseEngineRole(value.decode),
    router: parseEngineRouter(value.router),
  }
}

/**
 * The roles a section reports, in display order.
 *
 * A P/D section has no aggregated role and an aggregated section has no pools;
 * callers render exactly the roles they were given.
 */
export function engineRoles(section: EngineSection): Array<{ role: 'agg' | 'prefill' | 'decode'; label: string; limits: EngineRole }> {
  const rows: Array<{ role: 'agg' | 'prefill' | 'decode'; label: string; limits: EngineRole }> = []
  if (section.agg) rows.push({ role: 'agg', label: 'Aggregated', limits: section.agg })
  if (section.prefill) rows.push({ role: 'prefill', label: 'Prefill', limits: section.prefill })
  if (section.decode) rows.push({ role: 'decode', label: 'Decode', limits: section.decode })
  return rows
}
