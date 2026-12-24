/** Test-only helpers: never imported by production components. */
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
import { costDeployment } from '@/lib/deployment-cost/deployment'
import { rentalOffer, serverOffer } from '@/lib/hybrid-savings/__fixtures__/offers'
import { entryCosting, type EntryCosting } from '../cost'
import type { ComparisonCostSources } from '../backfill'

export const COSTING_NOW = new Date('2026-12-22T10:00:00.000Z')

/** Offers for an H200 system: one 8-GPU rental and the 1- and 8-GPU servers. */
export const H200_RENTED = [rentalOffer({
  id: 'aws-p5e-48xlarge', systemId: 'h200_sxm', instanceName: 'p5e.48xlarge', gpuCount: 8, hourlyCost: 40,
})]
export const H200_SERVERS = [
  serverOffer({ id: 'h200_sxm:server:1', systemId: 'h200_sxm', gpuCount: 1, purchasePrice: 65_000, installationCost: 6_000 }),
  serverOffer({ id: 'h200_sxm:server:8', systemId: 'h200_sxm', gpuCount: 8, purchasePrice: 370_000, installationCost: 18_900 }),
]

export function costSources(overrides: Partial<ComparisonCostSources> = {}): ComparisonCostSources {
  return {
    rentedOffers: H200_RENTED,
    purchasedServers: H200_SERVERS,
    tdpBySystem: new Map([['h200_sxm', 700]]),
    assumptions: { ...DEFAULT_COST_ASSUMPTIONS },
    preferredProvider: null,
    now: COSTING_NOW,
    ...overrides,
  }
}

export function costingFor(
  systemId: string,
  gpusPerReplica: number,
  replicas: number,
  overrides: Partial<ComparisonCostSources> = {},
): EntryCosting {
  const sources = costSources(overrides)
  const cost = costDeployment({
    shape: { systemId, gpusPerReplica, replicas },
    rentedOffers: sources.rentedOffers,
    purchasedServers: sources.purchasedServers,
    tdpWattsPerGpu: sources.tdpBySystem.get(systemId) ?? null,
    assumptions: sources.assumptions,
    preferredProvider: sources.preferredProvider,
  })
  return entryCosting(cost, sources.assumptions, COSTING_NOW)
}
