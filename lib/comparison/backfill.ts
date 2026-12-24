import type { PlanningCostAssumptions } from '../costing-assumptions'
import { costDeployment } from '../deployment-cost/deployment'
import type { RentedCloudOffer } from '../hybrid-savings/cloud-offer-catalog'
import type { ServerPurchaseConfiguration } from '../hybrid-savings/purchase-catalog'
import { costingFigures, deploymentShapeOf, entryCosting } from './cost'
import type { ComparisonDocument, ComparisonEntry, ComparisonFigures } from './types'

/**
 * Cost figures a saved snapshot can be completed or recomputed from prices
 * after the fact.
 *
 * A result page records what it could see at save time. When costings were off,
 * or the offer catalogue had not arrived yet, the four money figures stayed
 * null and the saved result looked free. Completion prices those entries from
 * the current catalogue with the same whole-unit costing the result pages use,
 * and records how. It never touches an entry that already carries a figure.
 *
 * An entry saved before cost bases existed carries per-GPU figures with no
 * record of how they were priced. It is read as a legacy estimate and is only
 * repriced when the reader asks.
 */

export interface ComparisonCostSources {
  rentedOffers: readonly RentedCloudOffer[]
  purchasedServers: readonly ServerPurchaseConfiguration[]
  /** Board power per GPU for each system, as the simulator catalogue states it. */
  tdpBySystem: ReadonlyMap<string, number | null>
  assumptions: PlanningCostAssumptions
  /** Provider the reader prefers, as the result pages resolve their offer. */
  preferredProvider?: string | null
  /** Overrides for tests. */
  now?: Date
}

export interface ComparisonBackfill {
  document: ComparisonDocument
  /** Entries that gained a cost; zero when nothing was missing. */
  filled: number
  /**
   * Entries that gained only the reason they have no cost: no offer qualified,
   * so the figures stay null and the basis says why.
   */
  recorded: number
}

export interface ComparisonRecompute {
  document: ComparisonDocument
  /** Legacy entries repriced. */
  recomputed: number
}

const COST_FIELDS = [
  'cloudMonthlyUsd',
  'cloudFiveYearUsd',
  'selfHostedMonthlyUsd',
  'selfHostedFiveYearUsd',
] as const satisfies readonly (keyof ComparisonFigures)[]

function hasAnyCost(entry: ComparisonEntry): boolean {
  return COST_FIELDS.some(field => entry.figures[field] != null)
}

/** True when a snapshot carries no money figure at all. */
export function missingCost(entry: ComparisonEntry): boolean {
  return !hasAnyCost(entry)
}

/** Figures saved with no record of how they were priced: the per-GPU estimate of earlier builds. */
export function isLegacyCost(entry: ComparisonEntry): boolean {
  return hasAnyCost(entry) && entry.costBasis == null
}

function priced(entry: ComparisonEntry, sources: ComparisonCostSources): ComparisonEntry | null {
  const shape = deploymentShapeOf(entry)
  if (!shape) return null
  const cost = costDeployment({
    shape,
    rentedOffers: sources.rentedOffers,
    purchasedServers: sources.purchasedServers,
    tdpWattsPerGpu: sources.tdpBySystem.get(entry.system) ?? null,
    assumptions: sources.assumptions,
    preferredProvider: sources.preferredProvider,
  })
  const costing = entryCosting(cost, sources.assumptions, sources.now)
  return { ...entry, figures: { ...entry.figures, ...costingFigures(costing) }, costBasis: costing.basis }
}

function gained(before: ComparisonEntry, after: ComparisonEntry): boolean {
  return COST_FIELDS.some(field => before.figures[field] == null && after.figures[field] != null)
}

/**
 * Price entries that carry no money figure.
 *
 * The returned document is a new object only when an entry gained a price or a
 * reason, so a caller can persist it without writing on every render. An entry
 * whose system has no offer stays unpriced rather than being given a zero, and
 * records why once; it is still priced later if an offer appears, because
 * completion reads the figures, not the basis.
 */
export function backfillComparisonCosts(
  document: ComparisonDocument,
  sources: ComparisonCostSources,
): ComparisonBackfill {
  let filled = 0
  let recorded = 0
  const entries = document.entries.map(entry => {
    if (!missingCost(entry)) return entry
    const next = priced(entry, sources)
    if (!next) return entry
    if (gained(entry, next)) {
      filled += 1
      return next
    }
    // Nothing qualified. Keep the figures null and remember the reason, once.
    if (entry.costBasis == null && next.costBasis != null) {
      recorded += 1
      return { ...entry, costBasis: next.costBasis }
    }
    return entry
  })
  return { document: filled + recorded === 0 ? document : { ...document, entries }, filled, recorded }
}

/**
 * Reprice legacy entries with the whole-unit costing.
 *
 * Every four figures of a legacy entry are replaced together, so a row cannot
 * show a monthly figure from one basis and a total from another. A path that
 * has no offer becomes unavailable rather than keeping its old figure, because
 * the old figure described a different thing.
 */
export function recomputeLegacyCosts(
  document: ComparisonDocument,
  sources: ComparisonCostSources,
): ComparisonRecompute {
  let recomputed = 0
  const entries = document.entries.map(entry => {
    if (!isLegacyCost(entry)) return entry
    const next = priced(entry, sources)
    if (!next) return entry
    recomputed += 1
    return next
  })
  return { document: recomputed === 0 ? document : { ...document, entries }, recomputed }
}

/**
 * Copy completed cost figures onto the set that is in storage now.
 *
 * The set this page loaded can be out of date by the time prices arrive: another
 * tab may have saved or removed a result. Writing the loaded set back would
 * restore what was removed or drop what was added, so the priced entries are
 * matched to the current ones by id. Only an entry that is still unpriced in
 * storage takes the figures and basis; one another tab priced meanwhile, or
 * recomputed, is left as stored.
 */
export function mergeCostFigures(
  current: ComparisonDocument,
  filled: ComparisonDocument,
): ComparisonDocument {
  const completed = new Map(filled.entries.map(entry => [entry.id, entry]))
  let changed = false

  const entries = current.entries.map(entry => {
    const source = completed.get(entry.id)
    if (source == null || !missingCost(entry)) return entry
    if (!hasAnyCost(source)) {
      // Only the reason is new, and only where storage has none yet.
      if (source.costBasis == null || entry.costBasis != null) return entry
      changed = true
      return { ...entry, costBasis: source.costBasis }
    }
    changed = true
    return { ...entry, figures: { ...entry.figures, ...pickCost(source) }, costBasis: source.costBasis ?? null }
  })

  return changed ? { ...current, entries } : current
}

/** Replace legacy entries in storage with their repriced versions, by id. */
export function mergeRecomputedCosts(
  current: ComparisonDocument,
  recomputed: ComparisonDocument,
): ComparisonDocument {
  const repriced = new Map(recomputed.entries.map(entry => [entry.id, entry]))
  let changed = false
  const entries = current.entries.map(entry => {
    const source = repriced.get(entry.id)
    if (source == null || !isLegacyCost(entry) || source.costBasis == null) return entry
    changed = true
    return { ...entry, figures: { ...entry.figures, ...pickCost(source) }, costBasis: source.costBasis }
  })
  return changed ? { ...current, entries } : current
}

function pickCost(entry: ComparisonEntry): Pick<ComparisonFigures, (typeof COST_FIELDS)[number]> {
  return Object.fromEntries(COST_FIELDS.map(field => [field, entry.figures[field]])) as Pick<ComparisonFigures, (typeof COST_FIELDS)[number]>
}

