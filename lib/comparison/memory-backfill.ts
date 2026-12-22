import type { EngineSection } from '../api/engine'
import type {
  ComparisonCandidateEntry,
  ComparisonDocument,
  ComparisonEntry,
  ComparisonFigures,
} from './types'

/**
 * Memory figures a saved sweep candidate is completed with just in time.
 *
 * A sweep reports the limits a candidate was evaluated with but no memory, so
 * saving a row records none. When the saved-results page opens, the engine
 * section the row carries is sent back to the memory endpoint, one request per
 * role, and the answer fills the figures that were missing. Nothing is derived
 * here: the endpoint reads the limits from the section, and a refusal or a
 * different simulator's answer leaves the figures unavailable with the reason.
 */

type Role = 'agg' | 'prefill' | 'decode'

export const MEMORY_FIELDS = [
  'weightMemoryGb',
  'kvCachePerRequestMb',
] as const satisfies readonly (keyof ComparisonFigures)[]

/** The figures a memory answer can give a candidate; the others need a load the sweep does not report. */
export type MemoryFigures = Pick<ComparisonFigures, (typeof MEMORY_FIELDS)[number]>

export type MemoryOutcome =
  | { ok: true; figures: MemoryFigures }
  | { ok: false; reason: string }

const GIB = 1024 ** 3

function reported(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export const MEMORY_ENDPOINT = '/api/memory/engine'

/** The roles an engine section describes, in display order. */
export function engineRoles(engine: EngineSection): Role[] {
  if (engine.mode === 'disagg') {
    const roles: Role[] = []
    if (engine.prefill != null) roles.push('prefill')
    if (engine.decode != null) roles.push('decode')
    return roles
  }
  return engine.agg != null ? ['agg'] : []
}

/**
 * True when a candidate can be asked for its memory and has none yet.
 *
 * Only a candidate that kept its evaluated engine can be sized; a result
 * already carries the memory its page showed.
 */
export function missingMemory(entry: ComparisonEntry): entry is ComparisonCandidateEntry {
  return entry.kind === 'candidate'
    && entry.deployment?.engine != null
    && MEMORY_FIELDS.every(field => entry.figures[field] == null)
}

/**
 * What a memory answer was computed from: the model, system, simulator,
 * workload, and engine limits. An answer is only written to an entry that still
 * has exactly these, so one that arrives after the set was replaced cannot fill
 * a different entry that happens to reuse the id.
 */
export function memoryInputsKey(entry: ComparisonCandidateEntry): string {
  return JSON.stringify([
    entry.model,
    entry.system,
    entry.simulator,
    entry.workload.isl,
    entry.workload.osl,
    entry.deployment?.engine ?? null,
    entry.deployment?.modelConfigData ?? null,
  ])
}

interface RoleAnswer {
  weightsBytes: number
  kvPerRequestBytes: number | null
}

function failureReason(body: unknown, status: number): string {
  if (body != null && typeof body === 'object') {
    const error = (body as { error?: { message?: unknown } }).error
    if (typeof error?.message === 'string' && error.message.length > 0) return error.message
  }
  return `The memory estimate failed (${status}).`
}

async function askRole(
  entry: ComparisonCandidateEntry,
  engine: EngineSection,
  role: Role,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; answer: RoleAnswer } | { ok: false; reason: string }> {
  let response: Response
  try {
    response = await fetchImpl(MEMORY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model_path: entry.model,
        system: entry.system,
        simulator: entry.simulator,
        engine,
        role,
        isl: entry.workload.isl,
        osl: entry.workload.osl,
        ...(entry.deployment?.modelConfigData != null ? { model_config: entry.deployment.modelConfigData } : {}),
      }),
      signal,
    })
  } catch {
    return { ok: false, reason: 'The memory estimate could not be reached.' }
  }

  const body: unknown = await response.json().catch(() => null)
  if (!response.ok || body == null || typeof body !== 'object') {
    return { ok: false, reason: failureReason(body, response.status) }
  }
  const result = body as Record<string, unknown>
  if (result.status !== 'completed') return { ok: false, reason: failureReason(body, response.status) }

  // The saved row names the simulator that measured it; an answer from any
  // other is never accepted in its place.
  if (result.simulator !== entry.simulator || result.role !== role) {
    return {
      ok: false,
      reason: `The memory estimate came from ${String(result.simulator)} for ${String(result.role)}, not ${entry.simulator} for ${role}.`,
    }
  }
  const weightsBytes = reported(result.weightsBytes)
  if (weightsBytes == null) return { ok: false, reason: 'The memory estimate reported no weights.' }
  return {
    ok: true,
    answer: {
      weightsBytes,
      kvPerRequestBytes: reported(result.kvPerRequestBytes),
    },
  }
}

/**
 * Ask the memory endpoint about every role the candidate ran and fold the
 * answers into the two figures a candidate can state.
 *
 * Figures are per GPU. A disaggregated candidate has two pools, and the
 * headline is the larger per-GPU figure, the convention the service uses for a
 * sizing result's memory. Any role that cannot be answered leaves the whole
 * candidate unavailable: half a deployment's memory would read as all of it.
 */
export async function resolveCandidateMemory(
  entry: ComparisonCandidateEntry,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<MemoryOutcome> {
  const engine = entry.deployment?.engine
  if (engine == null) return { ok: false, reason: 'This result kept no engine limits to size.' }
  const roles = engineRoles(engine)
  if (roles.length === 0) return { ok: false, reason: 'The saved engine limits describe no role.' }
  // A P/D deployment is two pools. One pool's memory would read as the whole.
  if (engine.mode === 'disagg' && roles.length < 2) {
    return { ok: false, reason: 'The saved P/D limits do not describe both pools.' }
  }

  const fetchImpl = options.fetchImpl ?? fetch
  const answers = await Promise.all(roles.map(role => askRole(entry, engine, role, fetchImpl, options.signal)))
  const failed = answers.find(answer => !answer.ok)
  if (failed != null && !failed.ok) return { ok: false, reason: failed.reason }

  const answered = answers.flatMap(answer => (answer.ok ? [answer.answer] : []))
  const kv = answered.map(answer => answer.kvPerRequestBytes)
  return {
    ok: true,
    figures: {
      weightMemoryGb: Math.max(...answered.map(answer => answer.weightsBytes)) / GIB,
      // The same GiB-in-thousandths convention a sizing result's per-request
      // figure uses, so the two read on one scale in one table.
      kvCachePerRequestMb: kv.every((bytes): bytes is number => bytes != null)
        ? (Math.max(...kv) / GIB) * 1000
        : null,
    },
  }
}

/**
 * Copy resolved memory onto the set that is in storage now.
 *
 * The page may have loaded the set minutes ago and another tab may have saved
 * or removed a result since. The figures are matched by id and only a figure
 * that is still missing is filled, so nothing removed comes back and nothing a
 * newer save recorded is replaced. An entry that now carries other sizing
 * inputs than the one that was asked is left alone.
 */
export function mergeMemoryFigures(
  current: ComparisonDocument,
  asked: ComparisonCandidateEntry,
  figures: MemoryFigures,
): ComparisonDocument {
  const inputs = memoryInputsKey(asked)
  let changed = false
  const entries = current.entries.map(entry => {
    if (entry.id !== asked.id) return entry
    if (entry.kind !== 'candidate' || memoryInputsKey(entry) !== inputs) return entry
    const next: ComparisonFigures = { ...entry.figures }
    for (const field of MEMORY_FIELDS) {
      if (next[field] == null && figures[field] != null) next[field] = figures[field]
    }
    if (MEMORY_FIELDS.every(field => next[field] === entry.figures[field])) return entry
    changed = true
    return { ...entry, figures: next }
  })
  return changed ? { ...current, entries } : current
}
