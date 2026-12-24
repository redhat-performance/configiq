import type { PlanningCostAssumptions } from '@/lib/costing-assumptions'
import type {
  DeploymentCost,
  PriceProvenance,
  UnavailableReason,
} from './deployment'
import type { RentedRateKind } from '@/lib/hybrid-savings/cloud-offer-catalog'

/**
 * The record that says how a saved cost figure was priced.
 *
 * A saved figure is only readable beside its basis: the offer, the whole units
 * billed, the price date and the assumptions behind it. An entry saved before
 * this record existed has none, and is read as a legacy per-GPU estimate
 * rather than guessed at.
 */

export interface CostBasisSource {
  label: string
  url: string | null
  date: string | null
  collectionKind: 'automated' | 'curated'
  stale: boolean
}

export interface CostBasisUnavailable {
  status: 'unavailable'
  reason: UnavailableReason
  detail: string
}

export interface RentedCostBasis {
  status: 'priced'
  offerId: string
  provider: string
  providerRegion: string
  instanceName: string
  rateKind: RentedRateKind
  instances: number
  gpusPerInstance: number
  billedGpus: number
  hourlyInstanceCost: number
  source: CostBasisSource
}

export interface OwnedCostBasis {
  status: 'priced'
  configurationId: string
  servers: number
  gpusPerServer: number
  billedGpus: number
  pricePerServer: number
  installationPerServer: number
  indicative: boolean
  tdpWattsPerGpu: number | null
  source: CostBasisSource
}

/** The planning assumptions a deployment-scope figure depends on. */
export const BASIS_ASSUMPTION_KEYS = [
  'hoursPerMonth',
  'analysisMonths',
  'hardwareLifeYears',
  'hardwareResidualPct',
  'annualCostOfCapitalPct',
  'annualMaintenancePct',
  'electricityPerKwh',
  'pue',
  'ownedBaseSystemPowerWattsPerServer',
  'ownedFacilityMonthlyPerServer',
  'ownedInstallationPerServer',
] as const satisfies readonly (keyof PlanningCostAssumptions)[]

export type BasisAssumptions = Pick<PlanningCostAssumptions, (typeof BASIS_ASSUMPTION_KEYS)[number]>

export interface ComparisonCostBasis {
  /** Priced from complete offers, in whole instances and servers. */
  method: 'whole-units'
  /** Hardware-scope items only; people, implementation and shared platform costs are excluded. */
  scope: 'deployment'
  pricedAt: string
  assumptions: BasisAssumptions
  rented: RentedCostBasis | CostBasisUnavailable
  owned: OwnedCostBasis | CostBasisUnavailable
}

/** The four money figures a saved entry carries. */
export interface DeploymentCostFigures {
  cloudMonthlyUsd: number | null
  cloudFiveYearUsd: number | null
  selfHostedMonthlyUsd: number | null
  selfHostedFiveYearUsd: number | null
}

function sourceOf(provenance: PriceProvenance): CostBasisSource {
  return {
    label: provenance.sourceLabel,
    url: provenance.sourceUrl,
    date: provenance.sourceDate,
    collectionKind: provenance.collectionKind,
    stale: provenance.stale,
  }
}

/** Cost figures for a saved entry; an unavailable path stays null, never zero. */
export function figuresFromCost(cost: DeploymentCost): DeploymentCostFigures {
  return {
    cloudMonthlyUsd: cost.rented.available ? cost.rented.deploymentMonthlyUsd : null,
    cloudFiveYearUsd: cost.rented.available ? cost.rented.deploymentFiveYearUsd : null,
    selfHostedMonthlyUsd: cost.owned.available ? cost.owned.deploymentMonthlyUsd : null,
    selfHostedFiveYearUsd: cost.owned.available ? cost.owned.deploymentFiveYearUsd : null,
  }
}

export function costBasisOf(
  cost: DeploymentCost,
  assumptions: PlanningCostAssumptions,
  pricedAt: Date = new Date(),
): ComparisonCostBasis {
  const kept = Object.fromEntries(BASIS_ASSUMPTION_KEYS.map(key => [key, assumptions[key]])) as BasisAssumptions
  const { rented, owned } = cost
  return {
    method: 'whole-units',
    scope: 'deployment',
    pricedAt: pricedAt.toISOString(),
    assumptions: kept,
    rented: rented.available
      ? {
        status: 'priced',
        offerId: rented.offerId,
        provider: rented.provider,
        providerRegion: rented.providerRegion,
        instanceName: rented.instanceName,
        rateKind: rented.rateKind,
        instances: rented.instances,
        gpusPerInstance: rented.gpusPerInstance,
        billedGpus: rented.billedGpus,
        hourlyInstanceCost: rented.hourlyInstanceCost,
        source: sourceOf(rented.provenance),
      }
      : { status: 'unavailable', reason: rented.reason, detail: rented.detail },
    owned: owned.available
      ? {
        status: 'priced',
        configurationId: owned.configurationId,
        servers: owned.servers,
        gpusPerServer: owned.gpusPerServer,
        billedGpus: owned.billedGpus,
        pricePerServer: owned.pricePerServer,
        installationPerServer: owned.installationPerServer,
        indicative: owned.indicative,
        tdpWattsPerGpu: owned.tdpWattsPerGpu,
        source: sourceOf(owned.provenance),
      }
      : { status: 'unavailable', reason: owned.reason, detail: owned.detail },
  }
}
