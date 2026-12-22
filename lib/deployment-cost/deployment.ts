import type { PlanningCostAssumptions } from '@/lib/costing-assumptions'
import {
  resolveRentedCloudOffers,
  type RentedCloudOffer,
  type RentedRateKind,
} from '@/lib/hybrid-savings/cloud-offer-catalog'
import {
  resolveCompatibleServerPurchaseConfigurations,
  type ServerPurchaseConfiguration,
} from '@/lib/hybrid-savings/purchase-catalog'
import {
  finiteNonNegative,
  ownedCapitalCharges,
  ownedEnergyMonthly,
  ownedMaintenanceMonthly,
  ownedServerLayout,
  positive,
  powerIsUnknown,
  rentedInstanceLayout,
} from './primitives'

/**
 * What a fixed deployment costs to run, priced from complete offers.
 *
 * A fixed deployment is one the sizing already produced: a number of replicas
 * of a given width, running for the whole month. It is billed in whole rented
 * instances or bought as whole servers, from the same offers and with the same
 * arithmetic Hybrid Savings uses, so the same configuration costs the same on
 * every page.
 *
 * Items carry a scope. `deployment` items belong to the hardware itself and
 * are what a result page shows as its monthly cost. `platform` items (people,
 * implementation, shared infrastructure) are the same for any deployment size
 * and are shown only in a full-TCO view, never folded silently into a total.
 */

export type CostItemScope = 'deployment' | 'platform'

export interface DeploymentCostItem {
  label: string
  monthlyCost: number
  scope: CostItemScope
}

export interface DeploymentShape {
  systemId: string
  /** GPUs one replica needs. A disaggregated result is one replica spanning both pools. */
  gpusPerReplica: number
  replicas: number
}

export type UnavailableReason =
  | 'invalid-deployment'
  | 'no-offer'
  | 'no-compatible-offer'
  | 'power-unknown'

export interface UnavailableCost {
  available: false
  reason: UnavailableReason
  /** One sentence a page can show beside the missing figure. */
  detail: string
}

export interface PriceProvenance {
  sourceLabel: string
  sourceUrl: string | null
  sourceDate: string | null
  collectionKind: 'automated' | 'curated'
  retrievedAt: string | null
  stale: boolean
}

export interface RentedDeploymentCost {
  available: true
  path: 'rented'
  offerId: string
  provider: string
  providerRegion: string
  instanceName: string
  rateKind: RentedRateKind
  instances: number
  gpusPerInstance: number
  billedGpus: number
  hourlyInstanceCost: number
  billedHours: number
  items: DeploymentCostItem[]
  /** Hardware-scope items only. */
  deploymentMonthlyUsd: number
  /** Every item, platform costs included. */
  fullMonthlyUsd: number
  /** Hardware-scope total over a 60-month analysis, replacements included. */
  deploymentFiveYearUsd: number
  provenance: PriceProvenance
}

export interface OwnedDeploymentCost {
  available: true
  path: 'owned'
  configurationId: string
  servers: number
  gpusPerServer: number
  billedGpus: number
  pricePerServer: number
  installationPerServer: number
  indicative: boolean
  includes: string | null
  tdpWattsPerGpu: number | null
  items: DeploymentCostItem[]
  deploymentMonthlyUsd: number
  fullMonthlyUsd: number
  deploymentFiveYearUsd: number
  provenance: PriceProvenance
}

export type RentedResult = RentedDeploymentCost | UnavailableCost
export type OwnedResult = OwnedDeploymentCost | UnavailableCost

export interface DeploymentCost {
  shape: DeploymentShape
  rented: RentedResult
  owned: OwnedResult
}

export interface DeploymentCostInput {
  shape: DeploymentShape
  rentedOffers: readonly RentedCloudOffer[]
  purchasedServers: readonly ServerPurchaseConfiguration[]
  tdpWattsPerGpu: number | null
  assumptions: PlanningCostAssumptions
  /** Provider or provider.region the reader prefers, as the result pages resolve it. */
  preferredProvider?: string | null
}

const FIVE_YEAR_MONTHS = 60

function sum(items: readonly DeploymentCostItem[], scope?: CostItemScope): number {
  return items.reduce((total, item) => total + (scope === undefined || item.scope === scope ? item.monthlyCost : 0), 0)
}

function validShape(shape: DeploymentShape): boolean {
  return Number.isFinite(shape.gpusPerReplica) && shape.gpusPerReplica > 0 &&
    Number.isFinite(shape.replicas) && shape.replicas > 0
}

function rentedItems(
  hourlyInstanceCost: number,
  instances: number,
  assumptions: PlanningCostAssumptions,
): { items: DeploymentCostItem[]; billedHours: number } {
  const billedHours = positive(assumptions.hoursPerMonth, 730)
  return {
    billedHours,
    items: [
      { label: 'Cloud GPU compute', monthlyCost: instances * billedHours * hourlyInstanceCost, scope: 'deployment' },
      { label: 'Infrastructure and observability', monthlyCost: finiteNonNegative(assumptions.rentedDirectInfrastructureMonthly), scope: 'platform' },
      { label: 'Other rented-platform costs', monthlyCost: finiteNonNegative(assumptions.rentedFixedMonthly), scope: 'platform' },
      { label: 'Platform and model operations', monthlyCost: finiteNonNegative(assumptions.rentedOperationsFte) * finiteNonNegative(assumptions.loadedMonthlyCostPerFte), scope: 'platform' },
      { label: 'Implementation amortization', monthlyCost: finiteNonNegative(assumptions.rentedImplementation) / positive(assumptions.analysisMonths, 36), scope: 'platform' },
    ],
  }
}

function provenanceOf(offer: {
  sourceLabel: string; sourceUrl: string | null; sourceDate: string | null
  collectionKind: 'automated' | 'curated'; retrievedAt: string | null; stale: boolean
}): PriceProvenance {
  return {
    sourceLabel: offer.sourceLabel,
    sourceUrl: offer.sourceUrl,
    sourceDate: offer.sourceDate,
    collectionKind: offer.collectionKind,
    retrievedAt: offer.retrievedAt,
    stale: offer.stale,
  }
}

function priceRentedOffer(
  offer: RentedCloudOffer,
  shape: DeploymentShape,
  assumptions: PlanningCostAssumptions,
): RentedDeploymentCost | null {
  const layout = rentedInstanceLayout({
    instanceGpus: offer.gpuCount,
    gpusPerReplica: shape.gpusPerReplica,
    maxInstancesPerReplica: offer.maxInstancesPerReplica,
  }, shape.replicas)
  if (!layout || layout.billedInstances <= 0) return null
  const { items, billedHours } = rentedItems(offer.hourlyCost, layout.billedInstances, assumptions)
  const fiveYear = rentedItems(offer.hourlyCost, layout.billedInstances, { ...assumptions, analysisMonths: FIVE_YEAR_MONTHS })
  return {
    available: true,
    path: 'rented',
    offerId: offer.id,
    provider: offer.provider,
    providerRegion: offer.providerRegion,
    instanceName: offer.instanceName,
    rateKind: offer.rateKind,
    instances: layout.billedInstances,
    gpusPerInstance: offer.gpuCount,
    billedGpus: layout.billedGpuCount,
    hourlyInstanceCost: offer.hourlyCost,
    billedHours,
    items,
    deploymentMonthlyUsd: sum(items, 'deployment'),
    fullMonthlyUsd: sum(items),
    deploymentFiveYearUsd: sum(fiveYear.items, 'deployment') * FIVE_YEAR_MONTHS,
    provenance: provenanceOf(offer),
  }
}

function ownedItems(
  server: ServerPurchaseConfiguration,
  serverCount: number,
  billedGpus: number,
  tdpWattsPerGpu: number | null,
  assumptions: PlanningCostAssumptions,
): DeploymentCostItem[] {
  const acquisition = serverCount * server.purchasePrice
  const installationPerServer = finiteNonNegative(server.installationCost ?? 0) + finiteNonNegative(assumptions.ownedInstallationPerServer)
  const { amortization, installation, capitalCharge } = ownedCapitalCharges(
    acquisition, serverCount * installationPerServer, assumptions,
  )
  return [
    { label: 'Hardware depreciation net of residual', monthlyCost: amortization, scope: 'deployment' },
    { label: 'Cost of capital', monthlyCost: capitalCharge, scope: 'deployment' },
    { label: 'Installation and commissioning', monthlyCost: installation, scope: 'deployment' },
    { label: 'Maintenance and spares', monthlyCost: ownedMaintenanceMonthly(acquisition, assumptions), scope: 'deployment' },
    { label: 'Power including PUE', monthlyCost: ownedEnergyMonthly(serverCount, billedGpus, tdpWattsPerGpu, assumptions), scope: 'deployment' },
    { label: 'Rack and facilities', monthlyCost: serverCount * finiteNonNegative(assumptions.ownedFacilityMonthlyPerServer), scope: 'deployment' },
    { label: 'Shared infrastructure and platform', monthlyCost: finiteNonNegative(assumptions.ownedDirectInfrastructureMonthly), scope: 'platform' },
    { label: 'Other owned-platform costs', monthlyCost: finiteNonNegative(assumptions.ownedFixedMonthly), scope: 'platform' },
    { label: 'Platform and model operations', monthlyCost: finiteNonNegative(assumptions.ownedOperationsFte) * finiteNonNegative(assumptions.loadedMonthlyCostPerFte), scope: 'platform' },
    { label: 'Implementation amortization', monthlyCost: finiteNonNegative(assumptions.ownedImplementation) / positive(assumptions.analysisMonths, 36), scope: 'platform' },
  ]
}

function priceOwnedServer(
  server: ServerPurchaseConfiguration,
  shape: DeploymentShape,
  tdpWattsPerGpu: number | null,
  assumptions: PlanningCostAssumptions,
): OwnedDeploymentCost | null {
  const layout = ownedServerLayout({ gpusPerReplica: shape.gpusPerReplica, gpusPerServer: server.gpuCount }, shape.replicas)
  if (!layout || layout.serverCount <= 0) return null
  const items = ownedItems(server, layout.serverCount, layout.billedGpuCount, tdpWattsPerGpu, assumptions)
  const fiveYear = ownedItems(server, layout.serverCount, layout.billedGpuCount, tdpWattsPerGpu,
    { ...assumptions, analysisMonths: FIVE_YEAR_MONTHS })
  return {
    available: true,
    path: 'owned',
    configurationId: server.id,
    servers: layout.serverCount,
    gpusPerServer: server.gpuCount,
    billedGpus: layout.billedGpuCount,
    pricePerServer: server.purchasePrice,
    installationPerServer: finiteNonNegative(server.installationCost ?? 0),
    indicative: server.indicative,
    includes: server.includes ?? null,
    tdpWattsPerGpu,
    items,
    deploymentMonthlyUsd: sum(items, 'deployment'),
    fullMonthlyUsd: sum(items),
    deploymentFiveYearUsd: sum(fiveYear, 'deployment') * FIVE_YEAR_MONTHS,
    provenance: provenanceOf(server),
  }
}

function cheapest<T extends { deploymentMonthlyUsd: number }>(options: T[]): T | null {
  let best: T | null = null
  for (const option of options) {
    if (best === null || option.deploymentMonthlyUsd < best.deploymentMonthlyUsd) best = option
  }
  return best
}

function priceRented(input: DeploymentCostInput): RentedResult {
  const { shape, assumptions } = input
  const offers = resolveRentedCloudOffers(input.rentedOffers, shape.systemId, input.preferredProvider)
  if (offers.length === 0) {
    return { available: false, reason: 'no-offer', detail: 'No standard on-demand cloud offer is listed for this GPU system.' }
  }
  const priced = offers.flatMap(offer => priceRentedOffer(offer, shape, assumptions) ?? [])
  const best = cheapest(priced)
  if (best) return best
  return {
    available: false,
    reason: 'no-compatible-offer',
    detail: `No listed instance can host a ${Math.round(shape.gpusPerReplica)}-GPU replica.`,
  }
}

function priceOwned(input: DeploymentCostInput): OwnedResult {
  const { shape, assumptions } = input
  if (!input.purchasedServers.some(server => server.systemId === shape.systemId)) {
    return { available: false, reason: 'no-offer', detail: 'No complete-server purchase price is listed for this GPU system.' }
  }
  if (powerIsUnknown(input.tdpWattsPerGpu, assumptions)) {
    return {
      available: false,
      reason: 'power-unknown',
      detail: 'The selected simulator does not state this GPU’s board power, so electricity cannot be costed.',
    }
  }
  const servers = resolveCompatibleServerPurchaseConfigurations(input.purchasedServers, shape.systemId, shape.gpusPerReplica)
  const priced = servers.flatMap(server => priceOwnedServer(server, shape, input.tdpWattsPerGpu, assumptions) ?? [])
  const best = cheapest(priced)
  if (best) return best
  return {
    available: false,
    reason: 'no-compatible-offer',
    detail: `No listed server holds a ${Math.round(shape.gpusPerReplica)}-GPU replica.`,
  }
}

/**
 * Price a fixed deployment on every path.
 *
 * Each path picks the cheapest eligible offer for the whole deployment and says
 * why when none qualifies. A missing price is reported as unavailable, never as
 * zero.
 */
export function costDeployment(input: DeploymentCostInput): DeploymentCost {
  if (!validShape(input.shape)) {
    const invalid: UnavailableCost = {
      available: false,
      reason: 'invalid-deployment',
      detail: 'The deployment has no GPUs or replicas to price.',
    }
    return { shape: input.shape, rented: invalid, owned: invalid }
  }
  return { shape: input.shape, rented: priceRented(input), owned: priceOwned(input) }
}
