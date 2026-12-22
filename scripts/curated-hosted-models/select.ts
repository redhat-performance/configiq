/**
 * Choose which hosted offers the bundled price snapshot carries.
 *
 * A curated install cannot reach a pricing feed, so the snapshot has to hold a
 * price for every model the product can recommend a comparison for. The rule is
 * stated here rather than being a hand-picked list:
 *
 *   1. tested    every model ConfigIQ measures (`approvedModels` and
 *                `huggingFaceModels` in public/config.json, plus the default
 *                models);
 *   2. known     every model both simulators can size (the intersection of the
 *                AISim and BLIS catalogues), so the comparison exists wherever a
 *                result can;
 *   3. baseline  the hosted comparison models the application itself names
 *                (FRONTIER_MODELS), since a closed model has no checkpoint to match.
 *
 * Tested and known models are matched with resolveHostedPricing, the same
 * function the Hybrid page uses, so the snapshot holds exactly the offers the
 * page would pick and never one it would reject. A model with no offer is
 * reported in `uncovered`, not dropped silently.
 */
import { resolveHostedPricing } from '@/lib/hybrid-savings/hosted-pricing'
import { isStandardTokenOffer } from '@/lib/hybrid-savings/api-models'
import type { FrontierModel as Offer } from '@/lib/api/hosted-models'

export type Reason = 'tested' | 'known' | 'baseline'

export interface SelectionInput {
  /** Tested models, with where each was named. */
  tested: Record<string, string>
  /** Model ids each simulator can size. */
  simulators: Record<string, string[]>
  /** The hosted comparison models the application names: provider and id. */
  baselines: { provider: string, id: string }[]
  /** The feed the snapshot is built from. */
  offers: Offer[]
}

export interface SelectedOffer {
  id: string
  reasons: Reason[]
  models: string[]
}

export interface Selection {
  selected: SelectedOffer[]
  /** Models with no hosted offer, so the gap is visible rather than assumed. */
  uncovered: { model: string, reasons: Reason[] }[]
  knownToBoth: string[]
}

const PROVIDER_SLUG: Record<string, string> = { anthropic: 'anthropic', openai: 'openai', google: 'google' }

export function knownToBoth(simulators: Record<string, string[]>): string[] {
  const lists = Object.values(simulators)
  if (lists.length === 0) return []
  const [first, ...rest] = lists.map(list => new Set(list))
  return [...first].filter(id => rest.every(other => other.has(id))).sort()
}

export function selectCuratedOffers(input: SelectionInput): Selection {
  const priced = input.offers.filter(isStandardTokenOffer)
  const known = knownToBoth(input.simulators)
  const wanted = new Map<string, Set<Reason>>()
  for (const id of Object.keys(input.tested)) wanted.set(id, new Set<Reason>(['tested']))
  for (const id of known) wanted.set(id, (wanted.get(id) ?? new Set<Reason>()).add('known'))

  const byOffer = new Map<string, SelectedOffer>()
  const add = (offer: string, reason: Reason, model: string) => {
    const entry = byOffer.get(offer) ?? { id: offer, reasons: [], models: [] }
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason)
    if (!entry.models.includes(model)) entry.models.push(model)
    byOffer.set(offer, entry)
  }

  const uncovered: Selection['uncovered'] = []
  for (const [model, reasons] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
    const { providerMatches } = resolveHostedPricing(model, priced, 1, 1)
    if (providerMatches.length === 0) {
      uncovered.push({ model, reasons: [...reasons].sort() as Reason[] })
      continue
    }
    for (const offer of providerMatches) for (const reason of [...reasons].sort() as Reason[]) add(offer.id, reason, model)
  }

  for (const baseline of input.baselines) {
    const slug = PROVIDER_SLUG[baseline.provider.toLowerCase()]
    const offer = slug ? priced.find(candidate => candidate.id === `${slug}/${baseline.id}`) : undefined
    if (offer) add(offer.id, 'baseline', baseline.id)
    else uncovered.push({ model: `${baseline.provider}/${baseline.id}`, reasons: ['baseline'] })
  }

  return {
    selected: [...byOffer.values()].sort((a, b) => a.id.localeCompare(b.id)),
    uncovered,
    knownToBoth: known,
  }
}
