import { z } from 'zod'
import type { CloudBillingMode, CostLens, CostOption } from './calc'
import type { EvaluationCounts } from './sizing-failures'

/**
 * Saved Hybrid Savings comparisons.
 *
 * A Hybrid comparison prices three ways of serving one workload; it is not a
 * simulator result, so it has no GPU count, latency or memory figures and does
 * not belong in the table of sized results. It is kept in its own browser-local
 * document, with the figures the page showed, the assumptions they rest on, how
 * complete the evaluation was, and the link that reopens the scenario. Nothing is
 * sent to a ConfigIQ service.
 */
export const HYBRID_SAVED_SCHEMA_VERSION = 1 as const
export const HYBRID_SAVED_STORAGE_KEY = 'gc-hybrid-comparison-set'
export const MAX_HYBRID_SAVED_ENTRIES = 50
export const MAX_HYBRID_SAVED_BYTES = 500_000

const money = z.number().finite().nonnegative()
const nullableMoney = money.nullable()
const count = z.number().int().nonnegative()

const optionSchema = z.object({
  key: z.enum(['hosted', 'rented', 'owned']),
  label: z.string().min(1),
  monthlyCost: money,
  costPerMillionOutputTokens: nullableMoney,
  /** The system a self-managed option was sized on. */
  systemId: z.string().min(1).nullable(),
  systemLabel: z.string().min(1).nullable(),
  /** What was priced: a hosted model and provider, an instance, or a server. */
  offer: z.string().nullable(),
  wholeUnits: count.nullable(),
  /** GPUs billed (rented) or installed (purchased). */
  gpus: count.nullable(),
  capacityUsedPct: z.number().finite().nonnegative().nullable(),
  billableInstanceHours: z.number().finite().nonnegative().nullable(),
  priceKind: z.enum(['automated', 'curated']).nullable(),
  indicative: z.boolean(),
  stale: z.boolean(),
})

const entrySchema = z.object({
  id: z.string().min(1),
  savedAt: z.string().min(1),
  name: z.string().min(1),
  /** The shared-view link that reopens this scenario. */
  link: z.string().min(1),
  model: z.string().min(1),
  hostedModel: z.string().nullable(),
  simulator: z.string().min(1),
  backend: z.string().nullable(),
  backendVersion: z.string().nullable(),
  workload: z.object({
    monthlyInputTokens: z.number().finite().nonnegative(),
    monthlyOutputTokens: z.number().finite().nonnegative(),
    averageInputTokens: z.number().finite().positive(),
    averageOutputTokens: z.number().finite().positive(),
    activeHoursPerMonth: z.number().finite().positive(),
    peakToAverage: z.number().finite().positive(),
    peakRequestsPerSecond: z.number().finite().nonnegative(),
    prefixTokens: count,
    targetTtftMs: z.number().finite().positive(),
    targetTpotMs: z.number().finite().positive(),
    targetConcurrency: z.number().int().positive(),
  }),
  basis: z.object({
    costView: z.enum(['fully-loaded', 'marginal']),
    billingMode: z.enum(['scale-to-zero', 'active-window', 'always-on']),
    analysisMonths: z.number().finite().positive(),
    planningCapacityUsePct: z.number().finite().nonnegative(),
  }),
  hardware: z.object({ chosen: z.boolean(), systems: z.array(z.string()) }),
  /** How much of the evaluation the figures rest on. */
  evaluation: z.object({
    evaluated: count, sized: count, sizedAndPriced: count, failed: count, notFinished: count,
    complete: z.boolean(),
  }),
  pricesStale: z.boolean(),
  options: z.array(optionSchema).min(1),
  lowest: z.enum(['hosted', 'rented', 'owned']).nullable(),
})

const documentSchema = z.object({
  schemaVersion: z.literal(HYBRID_SAVED_SCHEMA_VERSION),
  entries: z.array(entrySchema),
})

export type HybridSavedEntry = z.infer<typeof entrySchema>
export type HybridSavedOption = z.infer<typeof optionSchema>
export interface HybridSavedDocument { schemaVersion: typeof HYBRID_SAVED_SCHEMA_VERSION, entries: HybridSavedEntry[] }

export function emptyHybridSavedDocument(): HybridSavedDocument {
  return { schemaVersion: HYBRID_SAVED_SCHEMA_VERSION, entries: [] }
}

export type HybridSavedWrite = { ok: true, document: HybridSavedDocument } | { ok: false, problem: string }
export type HybridSavedParse = HybridSavedWrite

const OPTION_LABELS = { hosted: 'Hosted API', rented: 'Rented GPU', owned: 'Purchased hardware' } as const

export interface HybridSaveInput {
  id: string
  savedAt: string
  link: string
  model: string
  hostedModel: string | null
  /** The hosted offer's label, such as the provider. */
  hostedOffer: string | null
  simulator: string
  backend: string | null
  backendVersion: string | null
  workload: HybridSavedEntry['workload']
  costView: CostLens
  billingMode: CloudBillingMode
  analysisMonths: number
  planningCapacityUsePct: number
  hardware: { chosen: boolean, systems: string[] }
  counts: EvaluationCounts
  pricesStale: boolean
  options: readonly CostOption[]
  lowest: CostOption['key'] | null
}

/** Why the page cannot save right now, or null when it can. */
export function hybridSaveDisabledReason(state: { hasComparison: boolean, isSizing: boolean, isStale: boolean }): string | null {
  if (state.isSizing) return 'Wait for sizing to finish.'
  if (state.isStale) return 'The inputs changed. Calculate again, then save.'
  if (!state.hasComparison) return 'Calculate a comparison first.'
  return null
}

function savedOption(option: CostOption, input: HybridSaveInput): HybridSavedOption {
  const candidate = option.candidate
  const deployment = option.deployment
  const owned = option.key === 'owned'
  const kind = candidate == null ? null : (owned ? candidate.purchasePriceCollectionKind : candidate.cloudPriceCollectionKind) ?? null
  return {
    key: option.key,
    label: OPTION_LABELS[option.key],
    monthlyCost: option.monthlyCost,
    costPerMillionOutputTokens: option.costPerMillionOutputTokens,
    systemId: candidate?.systemId ?? null,
    systemLabel: candidate?.label ?? null,
    offer: option.key === 'hosted'
      ? [input.hostedModel, input.hostedOffer].filter(Boolean).join(' · ') || null
      : owned ? candidate?.purchasePriceSource ?? null
        : [candidate?.cloudProvider, candidate?.cloudInstanceName].filter(Boolean).join(' · ') || null,
    wholeUnits: deployment?.wholeUnits ?? null,
    gpus: deployment?.billedGpus ?? null,
    capacityUsedPct: deployment?.planningCapacityUsedPct ?? null,
    billableInstanceHours: deployment?.billableInstanceHours ?? null,
    priceKind: kind === 'automated' || kind === 'curated' ? kind : null,
    indicative: owned && candidate?.purchasePriceIndicative === true,
    stale: (owned ? candidate?.purchasePriceStale : candidate?.cloudPriceStale) === true,
  }
}

export function buildHybridSavedEntry(input: HybridSaveInput): HybridSavedEntry {
  const total = input.workload.monthlyInputTokens + input.workload.monthlyOutputTokens
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(total)
  return {
    id: input.id,
    savedAt: input.savedAt,
    name: `${input.model.split('/').at(-1) ?? input.model} · ${compact} tokens/month`,
    link: input.link,
    model: input.model,
    hostedModel: input.hostedModel,
    simulator: input.simulator,
    backend: input.backend,
    backendVersion: input.backendVersion,
    workload: input.workload,
    basis: {
      costView: input.costView, billingMode: input.billingMode,
      analysisMonths: input.analysisMonths, planningCapacityUsePct: input.planningCapacityUsePct,
    },
    hardware: input.hardware,
    evaluation: {
      evaluated: input.counts.evaluated, sized: input.counts.sized, sizedAndPriced: input.counts.sizedAndPriced,
      failed: input.counts.failed, notFinished: input.counts.notFinished,
      complete: input.counts.failed === 0 && input.counts.notFinished === 0,
    },
    pricesStale: input.pricesStale,
    options: input.options.map(option => savedOption(option, input)),
    lowest: input.lowest,
  }
}

function bytes(value: string): number {
  return new TextEncoder().encode(value).length
}

export function parseHybridSavedDocument(value: unknown): HybridSavedParse {
  const parsed = documentSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.join('.')
    return { ok: false, problem: `The saved Hybrid comparisons are not valid${issue ? `: ${where ? `${where}: ` : ''}${issue.message}` : '.'}` }
  }
  if (parsed.data.entries.length > MAX_HYBRID_SAVED_ENTRIES) {
    return { ok: false, problem: `At most ${MAX_HYBRID_SAVED_ENTRIES} Hybrid comparisons can be kept; this set has ${parsed.data.entries.length}.` }
  }
  const ids = new Set<string>()
  for (const entry of parsed.data.entries) {
    if (ids.has(entry.id)) return { ok: false, problem: `Two Hybrid comparisons share the identifier ${entry.id}.` }
    ids.add(entry.id)
  }
  if (bytes(JSON.stringify(parsed.data)) > MAX_HYBRID_SAVED_BYTES) {
    return { ok: false, problem: `The saved Hybrid comparisons are larger than ${MAX_HYBRID_SAVED_BYTES / 1000} KB.` }
  }
  return { ok: true, document: parsed.data }
}

function store(): Storage | null {
  if (typeof window === 'undefined') return null
  try { return window.localStorage } catch { return null }
}

export function loadHybridSaved(): { document: HybridSavedDocument, problem: string | null } {
  const area = store()
  if (area == null) return { document: emptyHybridSavedDocument(), problem: null }
  let raw: string | null
  try { raw = area.getItem(HYBRID_SAVED_STORAGE_KEY) } catch {
    return { document: emptyHybridSavedDocument(), problem: 'This browser would not let the saved Hybrid comparisons be read.' }
  }
  if (raw == null) return { document: emptyHybridSavedDocument(), problem: null }
  let value: unknown
  try { value = JSON.parse(raw) } catch {
    return { document: emptyHybridSavedDocument(), problem: 'The saved Hybrid comparisons are not valid JSON. Import a valid file to replace them.' }
  }
  const parsed = parseHybridSavedDocument(value)
  return parsed.ok
    ? { document: parsed.document, problem: null }
    : { document: emptyHybridSavedDocument(), problem: `The saved Hybrid comparisons could not be read: ${parsed.problem}` }
}

export function writeHybridSaved(document: HybridSavedDocument): HybridSavedWrite {
  const checked = parseHybridSavedDocument(document)
  if (!checked.ok) return checked
  const area = store()
  if (area == null) return { ok: false, problem: 'This browser does not provide local storage, so the result was not saved.' }
  try { area.setItem(HYBRID_SAVED_STORAGE_KEY, JSON.stringify(checked.document)) } catch {
    return { ok: false, problem: 'The comparison could not be saved; the browser may be out of storage for this site.' }
  }
  return checked
}

/**
 * Identity of a saved comparison: the scenario, the simulator and the figures.
 * Saving the same result again refreshes it; a changed price is a different
 * result and is kept alongside.
 */
export function hybridSavedKey(entry: HybridSavedEntry): string {
  return JSON.stringify([entry.link, entry.simulator, entry.options.map(o => [o.key, Math.round(o.monthlyCost * 100)])])
}

export function upsertHybridSaved(entry: HybridSavedEntry): HybridSavedWrite {
  const current = loadHybridSaved()
  if (current.problem != null) return { ok: false, problem: `${current.problem} This result was not saved.` }
  const key = hybridSavedKey(entry)
  const existing = current.document.entries.find(candidate => hybridSavedKey(candidate) === key)
  const rest = current.document.entries.filter(candidate => candidate.id !== existing?.id)
  return writeHybridSaved({ ...current.document, entries: [{ ...entry, id: existing?.id ?? entry.id }, ...rest] })
}

export function removeHybridSaved(id: string): HybridSavedWrite {
  const current = loadHybridSaved()
  if (current.problem != null) return { ok: false, problem: `${current.problem} Nothing was removed.` }
  return writeHybridSaved({ ...current.document, entries: current.document.entries.filter(entry => entry.id !== id) })
}

export function clearHybridSaved(): HybridSavedWrite {
  const area = store()
  if (area == null) return { ok: false, problem: 'This browser does not provide local storage.' }
  try { area.removeItem(HYBRID_SAVED_STORAGE_KEY) } catch { return { ok: false, problem: 'The saved comparisons could not be cleared.' } }
  return { ok: true, document: emptyHybridSavedDocument() }
}

export function importHybridSaved(raw: string): HybridSavedWrite {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return { ok: false, problem: 'The selected file is not valid JSON.' } }
  const parsed = parseHybridSavedDocument(value)
  return parsed.ok ? writeHybridSaved(parsed.document) : parsed
}

export function exportHybridSavedJson(document: HybridSavedDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`
}
