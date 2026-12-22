import { describe, expect, it } from 'vitest'
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
import { rentalOffer, serverOffer, TEST_OFFERS } from '@/lib/hybrid-savings/__fixtures__/offers'
import { costDeployment, type DeploymentCostInput, type OwnedDeploymentCost, type RentedDeploymentCost } from './deployment'

const assumptions = { ...DEFAULT_COST_ASSUMPTIONS }

function input(overrides: Partial<DeploymentCostInput> = {}): DeploymentCostInput {
  return {
    shape: { systemId: 'l40s', gpusPerReplica: 1, replicas: 1 },
    rentedOffers: TEST_OFFERS.rented,
    purchasedServers: TEST_OFFERS.purchased,
    tdpWattsPerGpu: 350,
    assumptions,
    ...overrides,
  }
}

function rented(result: ReturnType<typeof costDeployment>): RentedDeploymentCost {
  expect(result.rented.available).toBe(true)
  return result.rented as RentedDeploymentCost
}
function owned(result: ReturnType<typeof costDeployment>): OwnedDeploymentCost {
  expect(result.owned.available).toBe(true)
  return result.owned as OwnedDeploymentCost
}

describe('rented deployment cost', () => {
  it('bills whole instances for the whole month and picks the cheapest offer', () => {
    const cost = rented(costDeployment(input()))
    expect(cost).toMatchObject({ offerId: 'aws-g6e-xlarge', instances: 1, billedGpus: 1, billedHours: 730 })
    expect(cost.deploymentMonthlyUsd).toBeCloseTo(1.861 * 730, 6)
    expect(cost.items.filter(item => item.scope === 'deployment').map(item => item.label)).toEqual(['Cloud GPU compute'])
  })

  it('prefers several small instances to one large instance when that is cheaper', () => {
    const cost = rented(costDeployment(input({ shape: { systemId: 'l40s', gpusPerReplica: 1, replicas: 3 } })))
    expect(cost).toMatchObject({ offerId: 'aws-g6e-xlarge', instances: 3 })
    expect(cost.deploymentMonthlyUsd).toBeCloseTo(3 * 1.861 * 730, 6)
  })

  it('bills the whole instance when a replica does not fill it', () => {
    const cost = rented(costDeployment(input({ shape: { systemId: 'l40s', gpusPerReplica: 3, replicas: 1 } })))
    expect(cost).toMatchObject({ offerId: 'aws-g6e-12xlarge', instances: 1, gpusPerInstance: 4, billedGpus: 4 })
    expect(cost.deploymentMonthlyUsd).toBeCloseTo(10.49264 * 730, 6)
  })

  it('says why a replica wider than any instance cannot be rented', () => {
    const result = costDeployment(input({ shape: { systemId: 'l40s', gpusPerReplica: 16, replicas: 1 } }))
    expect(result.rented).toMatchObject({ available: false, reason: 'no-compatible-offer' })
    expect(result.rented.available === false && result.rented.detail).toContain('16-GPU replica')
  })

  it('spans instances only when the offer says a replica may', () => {
    const offers = [rentalOffer({ id: 'multi', gpuCount: 8, hourlyCost: 20, maxInstancesPerReplica: 2 })]
    const cost = rented(costDeployment(input({ rentedOffers: offers, shape: { systemId: 'l40s', gpusPerReplica: 16, replicas: 1 } })))
    expect(cost).toMatchObject({ instances: 2, billedGpus: 16 })
    expect(cost.deploymentMonthlyUsd).toBeCloseTo(2 * 20 * 730, 6)
  })

  it('ignores spot, restricted and other systems’ offers', () => {
    const only = [rentalOffer({ id: 'spot-only', rateKind: 'spot' }), rentalOffer({ id: 'restricted', eligibility: 'inference_platform' })]
    expect(costDeployment(input({ rentedOffers: only })).rented).toMatchObject({ available: false, reason: 'no-offer' })
    expect(costDeployment(input({ shape: { systemId: 'h200_sxm', gpusPerReplica: 1, replicas: 1 } })).rented)
      .toMatchObject({ available: false, reason: 'no-offer' })
  })

  it('honors a provider preference without hiding another provider’s only offer', () => {
    const preferred = rented(costDeployment(input({ preferredProvider: 'coreweave.north-america' })))
    expect(preferred.offerId).toBe('coreweave-l40s-8')
    expect(preferred.billedGpus).toBe(8)
    const fallback = rented(costDeployment(input({ preferredProvider: 'gcp.us-central1' })))
    expect(fallback.provider).toBe('aws')
  })

  it('keeps platform costs out of the deployment total but in the full total', () => {
    const cost = rented(costDeployment(input()))
    const platform = cost.items.filter(item => item.scope === 'platform').reduce((sum, item) => sum + item.monthlyCost, 0)
    expect(platform).toBeGreaterThan(0)
    expect(cost.fullMonthlyUsd).toBeCloseTo(cost.deploymentMonthlyUsd + platform, 6)
  })

  it('reports a five-year total that is sixty months of the monthly figure', () => {
    const cost = rented(costDeployment(input()))
    expect(cost.deploymentFiveYearUsd).toBeCloseTo(cost.deploymentMonthlyUsd * 60, 6)
  })

  it('carries the offer’s provenance', () => {
    const cost = rented(costDeployment(input()))
    expect(cost.provenance).toMatchObject({ sourceLabel: 'AWS EC2 Linux On-Demand catalogue', collectionKind: 'curated', stale: false })
    const stale = rented(costDeployment(input({ rentedOffers: [rentalOffer({ stale: true })] })))
    expect(stale.provenance.stale).toBe(true)
  })
})

describe('owned deployment cost', () => {
  it('buys the cheapest whole server that holds the deployment', () => {
    const cost = owned(costDeployment(input()))
    expect(cost).toMatchObject({ configurationId: 'l40s:server:1', servers: 1, gpusPerServer: 1, billedGpus: 1 })
    expect(cost.items.find(item => item.label === 'Hardware depreciation net of residual')!.monthlyCost)
      .toBeCloseTo(35_000 * 0.8 / 48, 6)
    expect(cost.items.find(item => item.label === 'Maintenance and spares')!.monthlyCost)
      .toBeCloseTo(35_000 * 0.05 / 12, 6)
    expect(cost.items.find(item => item.label === 'Rack and facilities')!.monthlyCost).toBe(200)
    expect(cost.items.find(item => item.label === 'Power including PUE')!.monthlyCost)
      .toBeCloseTo((450 + 350) / 1000 * 730 * 1.4 * 0.12, 6)
  })

  it('counts installed GPUs, not only used ones, when a server is larger than the deployment', () => {
    const cost = owned(costDeployment(input({
      purchasedServers: [serverOffer({ id: 'only-8', gpuCount: 8, purchasePrice: 150_000, installationCost: 10_500 })],
      shape: { systemId: 'l40s', gpusPerReplica: 2, replicas: 1 },
    })))
    expect(cost).toMatchObject({ servers: 1, billedGpus: 8 })
    expect(cost.items.find(item => item.label === 'Power including PUE')!.monthlyCost)
      .toBeCloseTo((450 + 8 * 350) / 1000 * 730 * 1.4 * 0.12, 6)
  })

  it('moves to a larger server when a replica needs it', () => {
    const cost = owned(costDeployment(input({ shape: { systemId: 'l40s', gpusPerReplica: 3, replicas: 1 } })))
    expect(cost).toMatchObject({ configurationId: 'l40s:server:4', gpusPerServer: 4 })
  })

  it('does not price a purchase when GPU power is unknown', () => {
    expect(costDeployment(input({ tdpWattsPerGpu: null })).owned).toMatchObject({ available: false, reason: 'power-unknown' })
    const free = costDeployment(input({ tdpWattsPerGpu: null, assumptions: { ...assumptions, electricityPerKwh: 0 } }))
    expect(free.owned.available).toBe(true)
  })

  it('reports no offer and no compatible server separately', () => {
    expect(costDeployment(input({ shape: { systemId: 'h200_sxm', gpusPerReplica: 1, replicas: 1 } })).owned)
      .toMatchObject({ available: false, reason: 'no-offer' })
    const tooWide = costDeployment(input({ shape: { systemId: 'l40s', gpusPerReplica: 16, replicas: 1 } }))
    expect(tooWide.owned).toMatchObject({ available: false, reason: 'no-compatible-offer' })
  })

  it('charges a replacement in the five-year total when the hardware life is shorter', () => {
    const cost = owned(costDeployment(input()))
    const depreciation = 35_000 * 0.8
    const fiveYearDepreciation = depreciation + depreciation / 4
    const monthlyOther = cost.items
      .filter(item => item.scope === 'deployment' && item.label !== 'Hardware depreciation net of residual' &&
        item.label !== 'Cost of capital' && item.label !== 'Installation and commissioning')
      .reduce((sum, item) => sum + item.monthlyCost, 0)
    expect(cost.deploymentFiveYearUsd).toBeGreaterThan(fiveYearDepreciation + monthlyOther * 60)
  })

  it('does not add platform or people costs to the deployment figure', () => {
    const cost = owned(costDeployment(input()))
    const labels = cost.items.filter(item => item.scope === 'platform').map(item => item.label)
    expect(labels).toEqual(expect.arrayContaining(['Platform and model operations', 'Implementation amortization', 'Shared infrastructure and platform']))
    expect(cost.fullMonthlyUsd).toBeGreaterThan(cost.deploymentMonthlyUsd)
  })

  it('marks an indicative price and says what the server includes', () => {
    const cost = owned(costDeployment(input({ purchasedServers: [serverOffer({ includes: 'Chassis, CPUs and NICs' })] })))
    expect(cost.indicative).toBe(true)
    expect(cost.includes).toBe('Chassis, CPUs and NICs')
  })
})

describe('invalid deployments', () => {
  it.each([
    { gpusPerReplica: 0, replicas: 1 },
    { gpusPerReplica: 1, replicas: 0 },
    { gpusPerReplica: Number.NaN, replicas: 1 },
    { gpusPerReplica: 1, replicas: -2 },
  ])('prices nothing for %j', shape => {
    const result = costDeployment(input({ shape: { systemId: 'l40s', ...shape } }))
    expect(result.rented).toMatchObject({ available: false, reason: 'invalid-deployment' })
    expect(result.owned).toMatchObject({ available: false, reason: 'invalid-deployment' })
  })
})
