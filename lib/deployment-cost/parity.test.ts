import { describe, expect, it } from 'vitest'
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
import {
  ownedCostForCandidate,
  rentedCostForCandidate,
  type CostAssumptions,
  type HybridWorkload,
  type InfrastructureCandidate,
} from '@/lib/hybrid-savings/calc'
import { rentalOffer, serverOffer } from '@/lib/hybrid-savings/__fixtures__/offers'
import { costDeployment } from './deployment'

/**
 * A fixed deployment costed on a result page and the same configuration costed
 * by the Hybrid Savings engine must agree, or two pages would give two prices
 * for one configuration.
 */

const workload: HybridWorkload = {
  monthlyInputTokens: 2_400_000_000,
  monthlyOutputTokens: 150_000_000,
  averageInputTokens: 2_048,
  averageOutputTokens: 128,
  activeHoursPerMonth: 730,
  peakToAverage: 1,
}

const assumptions: CostAssumptions = { ...DEFAULT_COST_ASSUMPTIONS, costLens: 'fully-loaded', cloudBillingMode: 'always-on' }

function candidateFor(gpusPerReplica: number, replicas: number): InfrastructureCandidate {
  const offer = rentalOffer({ id: 'h200-8', systemId: 'h200_sxm', gpuCount: 8, hourlyCost: 40 })
  const server = serverOffer({ id: 'h200:server:8', systemId: 'h200_sxm', gpuCount: 8, purchasePrice: 370_000, installationCost: 18_900 })
  return {
    systemId: 'h200_sxm', label: 'H200', gpusPerReplica, replicasNeeded: replicas,
    clusterOutputTokensPerSecond: 5_000 * replicas,
    cloudHourlyCostPerInstance: offer.hourlyCost, cloudRatePerGpuHour: offer.hourlyCost / offer.gpuCount,
    cloudGpusPerInstance: offer.gpuCount, cloudProvider: offer.provider, cloudRateKind: 'on_demand',
    purchaseGpusPerServer: server.gpuCount, purchasePricePerReplica: server.purchasePrice,
    purchaseInstallationPerReplica: server.installationCost, purchasePriceIndicative: true,
    purchasePriceSource: server.sourceLabel, purchasePriceSourceUrl: null, purchasePriceSourceDate: null,
    tdpWattsPerGpu: 700,
  }
}

function breakdown(items: { label: string; monthlyCost: number }[], label: string): number {
  return items.find(item => item.label === label)?.monthlyCost ?? Number.NaN
}

describe.each([
  { gpusPerReplica: 1, replicas: 1 },
  { gpusPerReplica: 2, replicas: 5 },
  { gpusPerReplica: 4, replicas: 3 },
  { gpusPerReplica: 8, replicas: 2 },
])('$replicas × $gpusPerReplica-GPU replicas', ({ gpusPerReplica, replicas }) => {
  const candidate = candidateFor(gpusPerReplica, replicas)
  const slots = Math.floor(8 / gpusPerReplica) * Math.ceil(replicas / Math.floor(8 / gpusPerReplica))
  const frozen = { availableReplicaSlots: slots }
  const volume = 1_000_000_000

  const fixed = costDeployment({
    shape: { systemId: 'h200_sxm', gpusPerReplica, replicas },
    rentedOffers: [rentalOffer({ id: 'h200-8', systemId: 'h200_sxm', gpuCount: 8, hourlyCost: 40 })],
    purchasedServers: [serverOffer({ id: 'h200:server:8', systemId: 'h200_sxm', gpuCount: 8, purchasePrice: 370_000, installationCost: 18_900 })],
    tdpWattsPerGpu: 700,
    assumptions,
  })

  it('rents the same whole instances at the same compute cost', () => {
    const hybrid = rentedCostForCandidate(workload, candidate, assumptions, volume, frozen)!
    expect(fixed.rented.available).toBe(true)
    if (!fixed.rented.available) return
    expect(fixed.rented.instances).toBe(hybrid.deployment!.wholeUnits)
    expect(fixed.rented.billedGpus).toBe(hybrid.billedGpuCount)
    expect(breakdown(fixed.rented.items, 'Cloud GPU compute')).toBeCloseTo(breakdown(hybrid.breakdown, 'Cloud GPU compute'), 6)
    expect(fixed.rented.fullMonthlyUsd).toBeCloseTo(hybrid.fullyLoadedMonthlyCost, 6)
  })

  it('buys the same servers at the same hardware, power and facility cost', () => {
    const hybrid = ownedCostForCandidate(workload, candidate, assumptions, volume, frozen)!
    expect(fixed.owned.available).toBe(true)
    if (!fixed.owned.available) return
    expect(fixed.owned.servers).toBe(hybrid.deployment!.wholeUnits)
    expect(fixed.owned.billedGpus).toBe(hybrid.billedGpuCount)
    for (const label of [
      'Hardware depreciation net of residual', 'Cost of capital', 'Installation and commissioning',
      'Maintenance and spares', 'Power including PUE',
    ]) {
      expect(breakdown(fixed.owned.items, label)).toBeCloseTo(breakdown(hybrid.breakdown, label), 6)
    }
    const facilities = breakdown(fixed.owned.items, 'Rack and facilities') +
      breakdown(fixed.owned.items, 'Shared infrastructure and platform')
    expect(facilities).toBeCloseTo(breakdown(hybrid.breakdown, 'Rack, facilities and infrastructure'), 6)
    expect(fixed.owned.fullMonthlyUsd).toBeCloseTo(hybrid.fullyLoadedMonthlyCost, 6)
  })
})
