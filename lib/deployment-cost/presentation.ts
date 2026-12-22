import type { DeploymentCost, OwnedDeploymentCost, PriceProvenance, RentedDeploymentCost } from './deployment'

/**
 * Words and numbers for a result page's cost tiles. The pages draw them with
 * their own tile markup; the wording lives here so Recommend and Predict cannot
 * describe one cost two ways.
 */

export interface CostTile {
  path: 'rented' | 'owned'
  status: 'priced' | 'unavailable'
  monthlyUsd: number | null
  fiveYearUsd: number | null
  /** One line under the value: what is billed. */
  basis: string
  /** Lines for the back of a flip tile: the arithmetic and where the price came from. */
  detail: string[]
  /** Visible when the figure is missing, and the reason. */
  unavailableReason: string | null
  /** Set when the price is an indicative or stale estimate. */
  priceNotes: string[]
}

export const HARDWARE_SCOPE_NOTE =
  'Hardware only. People, implementation and shared platform costs are not included; Hybrid savings shows them.'

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const usdCents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`
}

function sourceLine(provenance: PriceProvenance): string {
  const date = provenance.sourceDate ? ` · ${provenance.sourceDate}` : ''
  const kind = provenance.collectionKind === 'curated' ? 'curated estimate' : 'collected price'
  return `${provenance.sourceLabel}${date} · ${kind}`
}

function priceNotes(provenance: PriceProvenance, indicative = false): string[] {
  const notes: string[] = []
  if (indicative) notes.push('Indicative price: confirm it with a quote.')
  if (provenance.stale) notes.push('This price is stale; check Cost sources.')
  return notes
}

function describeRented(cost: RentedDeploymentCost): CostTile {
  return {
    path: 'rented',
    status: 'priced',
    monthlyUsd: cost.deploymentMonthlyUsd,
    fiveYearUsd: cost.deploymentFiveYearUsd,
    basis: `${plural(cost.instances, 'instance')} · ${cost.instanceName} · ${cost.provider.toUpperCase()} · ${plural(cost.billedGpus, 'GPU')} billed`,
    detail: [
      `${plural(cost.instances, 'instance')} × ${usdCents.format(cost.hourlyInstanceCost)}/hr × ${cost.billedHours.toLocaleString('en-US')} hours`,
      `= ${usd.format(cost.deploymentMonthlyUsd)}/month`,
      sourceLine(cost.provenance),
    ],
    unavailableReason: null,
    priceNotes: priceNotes(cost.provenance),
  }
}

function describeOwned(cost: OwnedDeploymentCost): CostTile {
  const charges = cost.items.filter(item => item.scope === 'deployment' && item.monthlyCost > 0)
  return {
    path: 'owned',
    status: 'priced',
    monthlyUsd: cost.deploymentMonthlyUsd,
    fiveYearUsd: cost.deploymentFiveYearUsd,
    basis: `${plural(cost.servers, 'server')} · ${cost.gpusPerServer}-GPU · ${plural(cost.billedGpus, 'GPU')} installed`,
    detail: [
      `${plural(cost.servers, 'server')} at ${usd.format(cost.pricePerServer)} each`,
      ...charges.map(item => `${item.label}: ${usd.format(item.monthlyCost)}/month`),
      sourceLine(cost.provenance),
      ...(cost.includes ? [`Price includes: ${cost.includes}`] : []),
    ],
    unavailableReason: null,
    priceNotes: priceNotes(cost.provenance, cost.indicative),
  }
}

/** The tiles for a priced deployment. A path with no price carries its reason, never a zero. */
export function describeDeploymentCost(cost: DeploymentCost): { rented: CostTile; owned: CostTile } {
  const unavailable = (path: 'rented' | 'owned', reason: string): CostTile => ({
    path, status: 'unavailable', monthlyUsd: null, fiveYearUsd: null, basis: '', detail: [],
    unavailableReason: reason, priceNotes: [],
  })
  return {
    rented: cost.rented.available ? describeRented(cost.rented) : unavailable('rented', cost.rented.detail),
    owned: cost.owned.available ? describeOwned(cost.owned) : unavailable('owned', cost.owned.detail),
  }
}
