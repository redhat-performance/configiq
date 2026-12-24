import { z } from 'zod'

import {
  COMPARISON_READABLE_VERSIONS,
  COMPARISON_SCHEMA_VERSION,
  COMPARISON_STORAGE_KEY,
  MAX_COMPARISON_BYTES,
  MAX_COMPARISON_ENTRIES,
  emptyComparisonDocument,
  type ComparisonDocument,
  type ComparisonEntry,
  type ComparisonFigures,
} from './types'
import { MEMORY_FIELDS } from './memory-backfill'

const nullableNumber = z.number().finite().nullable()
const positiveNumber = z.number().finite().positive()
const positiveInt = z.number().int().positive()

const phaseSchema = z.object({
  tp: positiveInt,
  pp: positiveInt,
  workers: positiveInt,
})

const goalSchema = z.object({
  kind: z.enum(['latency', 'throughput', 'concurrency']),
  targetRequestLatencyMs: nullableNumber,
  targetTtftMs: nullableNumber,
  targetTpotMs: nullableNumber,
  targetRequestRate: nullableNumber,
  targetConcurrency: nullableNumber,
})

const engineFieldSchema = z.object({
  value: z.union([z.boolean(), z.number().finite(), z.string(), z.null()]),
  source: z.enum(['evaluated', 'requested', 'backend-default', 'not-modeled']),
})

const engineRoleSchema = z.object({
  replicas: engineFieldSchema,
  tensor_parallel_size: engineFieldSchema,
  pipeline_parallel_size: engineFieldSchema,
  data_parallel_size: engineFieldSchema,
  context_parallel_size: engineFieldSchema,
  decode_context_parallel_size: engineFieldSchema,
  moe_tensor_parallel_size: engineFieldSchema,
  moe_expert_parallel_size: engineFieldSchema,
  max_model_len: engineFieldSchema,
  max_num_seqs: engineFieldSchema,
  max_num_batched_tokens: engineFieldSchema,
  block_size: engineFieldSchema,
  gpu_memory_utilization: engineFieldSchema,
  enable_prefix_caching: engineFieldSchema,
  enable_chunked_prefill: engineFieldSchema,
  kv_cache_dtype: engineFieldSchema,
  quantization: engineFieldSchema,
  // Absent from a snapshot saved before these were reported. Defaulting, rather
  // than requiring them, keeps that snapshot renderable: an empty list and an
  // empty map say "the caller added nothing", which is what it recorded.
  extra_args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
})

const engineRouterSchema = z.object({
  policy: z.string().min(1),
  path: z.string().min(1),
  sha256: z.string().min(1),
  version: z.string().nullable(),
})

const engineSectionSchema = z.object({
  model: z.string().min(1),
  backend: z.string().min(1),
  backend_version: z.string().nullable(),
  mode: z.enum(['agg', 'disagg']),
  agg: engineRoleSchema.nullable(),
  prefill: engineRoleSchema.nullable(),
  decode: engineRoleSchema.nullable(),
  // Also absent from an older snapshot, for the same reason.
  router: engineRouterSchema.nullable().default(null),
})

const deploymentSchema = z.object({
  engine: engineSectionSchema,
  modelConfigData: z.record(z.string(), z.unknown()).nullable(),
})

const modelInfoSchema = z.object({
  model: z.string().min(1),
  available: z.boolean(),
  isMoe: z.boolean().nullable(),
  architecture: z.string().nullable(),
  source: z.enum(['resolved', 'supplied-config']).nullable(),
  reason: z.string().nullable(),
})

const costBasisSourceSchema = z.object({
  label: z.string(),
  url: z.string().nullable(),
  date: z.string().nullable(),
  collectionKind: z.enum(['automated', 'curated']),
  stale: z.boolean(),
})

const costBasisUnavailableSchema = z.object({
  status: z.literal('unavailable'),
  reason: z.enum(['invalid-deployment', 'no-offer', 'no-compatible-offer', 'power-unknown']),
  detail: z.string(),
})

const costBasisSchema = z.object({
  method: z.literal('whole-units'),
  scope: z.literal('deployment'),
  pricedAt: z.string().min(1),
  assumptions: z.object({
    hoursPerMonth: positiveNumber,
    analysisMonths: positiveNumber,
    hardwareLifeYears: positiveNumber,
    hardwareResidualPct: z.number().finite().nonnegative(),
    annualCostOfCapitalPct: z.number().finite().nonnegative(),
    annualMaintenancePct: z.number().finite().nonnegative(),
    electricityPerKwh: z.number().finite().nonnegative(),
    pue: positiveNumber,
    ownedBaseSystemPowerWattsPerServer: z.number().finite().nonnegative(),
    ownedFacilityMonthlyPerServer: z.number().finite().nonnegative(),
    ownedInstallationPerServer: z.number().finite().nonnegative(),
  }),
  rented: z.union([
    z.object({
      status: z.literal('priced'),
      offerId: z.string().min(1),
      provider: z.string().min(1),
      providerRegion: z.string().min(1),
      instanceName: z.string().min(1),
      rateKind: z.enum(['on_demand', 'spot', 'capacity_block']),
      instances: positiveInt,
      gpusPerInstance: positiveInt,
      billedGpus: positiveInt,
      hourlyInstanceCost: positiveNumber,
      source: costBasisSourceSchema,
    }),
    costBasisUnavailableSchema,
  ]),
  owned: z.union([
    z.object({
      status: z.literal('priced'),
      configurationId: z.string().min(1),
      servers: positiveInt,
      gpusPerServer: positiveInt,
      billedGpus: positiveInt,
      pricePerServer: positiveNumber,
      installationPerServer: z.number().finite().nonnegative(),
      indicative: z.boolean(),
      tdpWattsPerGpu: nullableNumber,
      source: costBasisSourceSchema,
    }),
    costBasisUnavailableSchema,
  ]),
})

const topologySchema = z.object({
  tp: positiveInt.nullable(),
  pp: positiveInt.nullable(),
  replicas: positiveInt.nullable(),
  prefill: phaseSchema.nullable(),
  decode: phaseSchema.nullable(),
})

const figuresSchema = z.object({
  gpus: positiveNumber,
  ttftMs: nullableNumber,
  tpotMs: nullableNumber,
  requestLatencyMs: nullableNumber,
  tokensPerSecond: nullableNumber,
  tokensPerSecondPerGpu: nullableNumber,
  tokensPerSecondPerUser: nullableNumber,
  weightMemoryGb: nullableNumber,
  kvCachePerRequestMb: nullableNumber,
  kvCacheUsedGb: nullableNumber,
  totalVramGb: nullableNumber,
  cloudMonthlyUsd: nullableNumber,
  cloudFiveYearUsd: nullableNumber,
  selfHostedMonthlyUsd: nullableNumber,
  selfHostedFiveYearUsd: nullableNumber,
})

/** Fields every saved entry carries, whichever page produced it. */
const sharedEntryFields = {
  id: z.string().min(1),
  savedAt: z.string().min(1),
  name: z.string().min(1),
  link: z.string().min(1),
  model: z.string().min(1),
  system: z.string().min(1),
  systemLabel: z.string().min(1),
  simulator: z.string().min(1),
  engineVersion: z.string().nullable(),
  backend: z.string().nullable(),
  backendVersion: z.string().nullable(),
  topology: topologySchema,
  figures: figuresSchema,
  // Absent from a snapshot saved before the facts include existed; null when
  // the run requested none or reported them unavailable.
  modelInfo: modelInfoSchema.nullable().optional(),
  deployment: deploymentSchema.nullable().optional(),
  // Absent from an entry saved before cost bases were recorded.
  costBasis: costBasisSchema.nullable().optional(),
}

const resultEntrySchema = z.object({
  kind: z.literal('result'),
  ...sharedEntryFields,
  goal: goalSchema.nullable().optional(),
  demandReplay: z.object({
    meanInFlight: z.number().nonnegative(),
    basis: z.enum(['engine_in_flight', 'estimated_in_flight']),
  }).nullable().optional(),
  mode: z.enum(['agg', 'disagg']),
  workload: z.object({
    isl: positiveInt,
    osl: positiveInt,
    concurrency: positiveInt.nullable(),
    weightPrecision: z.string().min(1),
    kvPrecision: z.string().min(1),
  }),
})

/**
 * A sweep row keeps the workload the sweep was submitted for. Its resident
 * concurrency is not reported, so the schema requires the explicit null instead
 * of accepting a borrowed target.
 */
const candidateEntrySchema = z.object({
  kind: z.literal('candidate'),
  ...sharedEntryFields,
  candidateId: z.string().min(1),
  mode: z.string().min(1).nullable(),
  workload: z.object({
    isl: positiveInt,
    osl: positiveInt,
    concurrency: z.null(),
    weightPrecision: z.string().min(1),
    kvPrecision: z.string().min(1),
  }),
})

const entrySchema = z.discriminatedUnion('kind', [resultEntrySchema, candidateEntrySchema])

const documentSchema = z.object({
  schemaVersion: z.literal(COMPARISON_SCHEMA_VERSION),
  entries: z.array(entrySchema),
})

export type ParseResult =
  | { ok: true; document: ComparisonDocument }
  | { ok: false; problem: string }

export interface ComparisonLoad {
  document: ComparisonDocument
  /** Set when stored data could not be read; the empty set is returned. */
  problem: string | null
}

export type ComparisonWrite =
  | { ok: true; document: ComparisonDocument }
  | { ok: false; problem: string }

function bytes(value: string): number {
  return new TextEncoder().encode(value).length
}

function formatLimit(value: number): string {
  return value >= 1_000_000 ? `${value / 1_000_000} MB` : `${Math.round(value / 1000)} KB`
}

function issueMessage(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'the document did not match the comparison schema'
  const path = issue.path.join('.')
  return path ? `${path}: ${issue.message}` : issue.message
}

/**
 * Read a version 1 document into the current shape.
 *
 * Version 1 had one entry kind, so every entry becomes a result entry. The
 * fields themselves are unchanged; only the discriminator and the document
 * version are added. Validation still runs afterwards, so a malformed legacy
 * entry is reported rather than trusted because it is old.
 */
function upgradeVersionOne(value: Record<string, unknown>): Record<string, unknown> {
  // A missing, null, or non-array container is not an empty comparison. Leave
  // the document untouched so validation rejects it; upgrading it to `[]` would
  // let an import replace the saved set with nothing.
  if (!Array.isArray(value.entries)) return value
  return {
    schemaVersion: COMPARISON_SCHEMA_VERSION,
    entries: value.entries.map(entry => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
      const record = entry as Record<string, unknown>
      return 'kind' in record ? record : { ...record, kind: 'result' }
    }),
  }
}

/**
 * Validate a document as a whole, including the bounds an entry may occupy.
 *
 * Import and storage both go through this, so a file cannot introduce an entry
 * the browser would refuse to save, and a partially written document cannot be
 * read as a comparison. Nothing is written unless the whole document passes.
 */
export function parseComparisonDocument(value: unknown): ParseResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: 'The file does not contain a comparison set.' }
  }

  const version = (value as { schemaVersion?: unknown }).schemaVersion
  if (!COMPARISON_READABLE_VERSIONS.some(readable => readable === version)) {
    return {
      ok: false,
      problem: typeof version === 'number'
        ? `Unsupported comparison version ${version}; this build reads versions ${COMPARISON_READABLE_VERSIONS.join(', ')}.`
        : `The comparison set does not declare a comparison schema version.`,
    }
  }

  const record = value as Record<string, unknown>
  const upgraded = version === 1
    ? upgradeVersionOne(record)
    : { ...record, schemaVersion: COMPARISON_SCHEMA_VERSION }
  const parsed = documentSchema.safeParse(upgraded)
  if (!parsed.success) {
    return { ok: false, problem: `The comparison set is not valid: ${issueMessage(parsed.error)}` }
  }

  for (const entry of parsed.data.entries) {
    if (entry.kind !== 'result' || entry.goal?.kind !== 'throughput') continue
    entry.workload.concurrency = null
    entry.figures.kvCachePerRequestMb = null
    // Old demand snapshots stored the aggregate throughput divided by users.
    if (entry.demandReplay === undefined) {
      entry.figures.tokensPerSecondPerUser = null
      entry.demandReplay = null
    }
  }

  if (parsed.data.entries.length > MAX_COMPARISON_ENTRIES) {
    return {
      ok: false,
      problem: `A comparison holds at most ${MAX_COMPARISON_ENTRIES} results; this one has ${parsed.data.entries.length}.`,
    }
  }

  // An identifier names exactly one saved result; two entries sharing one would
  // be removed or refreshed together.
  const ids = new Set<string>()
  for (const entry of parsed.data.entries) {
    if (ids.has(entry.id)) {
      return {
        ok: false,
        problem: `Two results share the identifier ${entry.id}; each saved result needs its own.`,
      }
    }
    ids.add(entry.id)
  }

  const serialized = JSON.stringify(parsed.data)
  if (bytes(serialized) > MAX_COMPARISON_BYTES) {
    return {
      ok: false,
      problem: `The comparison set is larger than ${formatLimit(MAX_COMPARISON_BYTES)}.`,
    }
  }

  return { ok: true, document: parsed.data }
}

function storage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** Read the saved set. Corrupt data yields an empty set and a reason. */
export function loadComparison(): ComparisonLoad {
  const store = storage()
  if (store == null) return { document: emptyComparisonDocument(), problem: null }

  let raw: string | null
  try {
    raw = store.getItem(COMPARISON_STORAGE_KEY)
  } catch {
    return {
      document: emptyComparisonDocument(),
      problem: 'This browser would not let the comparison be read.',
    }
  }
  if (raw == null) return { document: emptyComparisonDocument(), problem: null }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      document: emptyComparisonDocument(),
      problem: 'The saved comparison is not valid JSON. Import a valid file to replace it.',
    }
  }

  const result = parseComparisonDocument(parsed)
  return result.ok
    ? { document: result.document, problem: null }
    : { document: emptyComparisonDocument(), problem: `The saved comparison could not be read: ${result.problem}` }
}

/** Replace the saved set. Refuses a set over the entry or byte bound. */
export function writeComparison(document: ComparisonDocument): ComparisonWrite {
  const checked = parseComparisonDocument(document)
  if (!checked.ok) return { ok: false, problem: checked.problem }

  const store = storage()
  if (store == null) {
    return { ok: false, problem: 'This browser does not provide local storage, so the result was not saved.' }
  }

  try {
    store.setItem(COMPARISON_STORAGE_KEY, JSON.stringify(checked.document))
  } catch {
    return {
      ok: false,
      problem: 'The comparison could not be saved; the browser may be out of storage for this site.',
    }
  }
  return { ok: true, document: checked.document }
}

/**
 * Identity of a snapshot: the view it came from, the simulator and engine that
 * produced it, and the measured figures themselves. Saving the same result
 * again moves it to the front instead of adding a duplicate; a different figure
 * is a different result and stays a second entry.
 *
 * Cost figures are left out: a run saved with costings off and the same run
 * opened later with price data filled in are one result, not two. A sweep
 * candidate's memory is left out for the same reason: it is completed when the
 * saved results are opened, so a row saved again afterwards is the same row.
 */
export function snapshotKey(entry: ComparisonEntry): string {
  const measured: Partial<ComparisonFigures> = { ...entry.figures }
  delete measured.cloudMonthlyUsd
  delete measured.cloudFiveYearUsd
  delete measured.selfHostedMonthlyUsd
  delete measured.selfHostedFiveYearUsd
  if (entry.kind === 'candidate') {
    for (const field of MEMORY_FIELDS) delete measured[field]
  }
  // A sweep can measure several configurations through one link and one
  // simulator, so the candidate identifier is part of a candidate's identity.
  return entry.kind === 'candidate'
    ? JSON.stringify(['candidate', entry.link, entry.simulator, entry.candidateId, measured])
    : JSON.stringify(['result', entry.link, entry.simulator, entry.engineVersion, measured, entry.demandReplay ?? null])
}

function keptMemory(existing: ComparisonEntry, saved: ComparisonEntry): Partial<ComparisonFigures> {
  const kept: Partial<ComparisonFigures> = {}
  for (const field of MEMORY_FIELDS) {
    if (saved.figures[field] == null && existing.figures[field] != null) {
      kept[field] = existing.figures[field]
    }
  }
  return kept
}

/** Add a snapshot, or refresh the existing one with the same identity. */
export function upsertComparisonEntry(entry: ComparisonEntry): ComparisonWrite {
  const current = loadComparison()
  if (current.problem != null) {
    // Writing would replace a set this build could not read. Replacing it stays
    // an explicit import or clear.
    return { ok: false, problem: `${current.problem} This result was not saved.` }
  }
  const key = snapshotKey(entry)
  const existing = current.document.entries.find(candidate => snapshotKey(candidate) === key)
  const rest = current.document.entries.filter(candidate => candidate.id !== existing?.id)
  // A refreshed candidate keeps the memory it was already completed with; the
  // snapshot being saved never carries any.
  const refreshed: ComparisonEntry = existing?.kind === 'candidate' && entry.kind === 'candidate'
    ? { ...entry, figures: { ...entry.figures, ...keptMemory(existing, entry) } }
    : entry
  const next: ComparisonDocument = {
    ...current.document,
    entries: [{ ...refreshed, id: existing?.id ?? entry.id }, ...rest],
  }
  return writeComparison(next)
}

export function removeComparisonEntry(id: string): ComparisonWrite {
  const current = loadComparison()
  if (current.problem != null) {
    return { ok: false, problem: `${current.problem} Nothing was removed.` }
  }
  return writeComparison({
    ...current.document,
    entries: current.document.entries.filter(entry => entry.id !== id),
  })
}

export function clearComparison(): ComparisonWrite {
  const store = storage()
  if (store == null) {
    return { ok: false, problem: 'This browser does not provide local storage.' }
  }
  try {
    store.removeItem(COMPARISON_STORAGE_KEY)
  } catch {
    return { ok: false, problem: 'The comparison could not be cleared.' }
  }
  return { ok: true, document: emptyComparisonDocument() }
}

/** Read an exported JSON document and replace the saved set with it. */
export function importComparison(raw: string): ComparisonWrite {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { ok: false, problem: 'The selected file is not valid JSON.' }
  }
  const parsed = parseComparisonDocument(value)
  if (!parsed.ok) return { ok: false, problem: parsed.problem }
  return writeComparison(parsed.document)
}

export function exportComparisonJson(document: ComparisonDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`
}
