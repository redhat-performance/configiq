import { describe, expect, it } from 'vitest'
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
import { rentalOffer, serverOffer, TEST_OFFERS } from '@/lib/hybrid-savings/__fixtures__/offers'
import { BASIS_ASSUMPTION_KEYS, costBasisOf, figuresFromCost } from './basis'
import { costDeployment } from './deployment'
import { describeDeploymentCost, HARDWARE_SCOPE_NOTE } from './presentation'

const assumptions = { ...DEFAULT_COST_ASSUMPTIONS }

function price(systemId = 'l40s', gpusPerReplica = 1, replicas = 1, tdp: number | null = 350) {
  return costDeployment({
    shape: { systemId, gpusPerReplica, replicas },
    rentedOffers: TEST_OFFERS.rented,
    purchasedServers: TEST_OFFERS.purchased,
    tdpWattsPerGpu: tdp,
    assumptions,
  })
}

describe('figuresFromCost', () => {
  it('maps each priced path to its monthly and five-year figures', () => {
    const cost = price()
    const figures = figuresFromCost(cost)
    expect(cost.rented.available && cost.owned.available).toBe(true)
    if (!cost.rented.available || !cost.owned.available) return
    expect(figures.cloudMonthlyUsd).toBe(cost.rented.deploymentMonthlyUsd)
    expect(figures.cloudFiveYearUsd).toBe(cost.rented.deploymentFiveYearUsd)
    expect(figures.selfHostedMonthlyUsd).toBe(cost.owned.deploymentMonthlyUsd)
    expect(figures.selfHostedFiveYearUsd).toBe(cost.owned.deploymentFiveYearUsd)
  })

  it('leaves an unavailable path null rather than zero', () => {
    const figures = figuresFromCost(price('h200_sxm'))
    expect(figures).toEqual({ cloudMonthlyUsd: null, cloudFiveYearUsd: null, selfHostedMonthlyUsd: null, selfHostedFiveYearUsd: null })
  })
})

describe('costBasisOf', () => {
  const when = new Date('2026-12-22T10:00:00Z')

  it('records the offer, whole units, source and assumptions behind a figure', () => {
    const basis = costBasisOf(price(), assumptions, when)
    expect(basis).toMatchObject({ method: 'whole-units', scope: 'deployment', pricedAt: '2026-12-22T10:00:00.000Z' })
    expect(basis.rented).toMatchObject({
      status: 'priced', offerId: 'aws-g6e-xlarge', instances: 1, billedGpus: 1, hourlyInstanceCost: 1.861,
      source: { label: 'AWS EC2 Linux On-Demand catalogue', collectionKind: 'curated', stale: false },
    })
    expect(basis.owned).toMatchObject({ status: 'priced', configurationId: 'l40s:server:1', servers: 1, indicative: true, tdpWattsPerGpu: 350 })
    expect(Object.keys(basis.assumptions).sort()).toEqual([...BASIS_ASSUMPTION_KEYS].sort())
    expect(basis.assumptions.hardwareLifeYears).toBe(assumptions.hardwareLifeYears)
  })

  it('does not capture assumptions a hardware figure does not depend on', () => {
    const basis = costBasisOf(price(), { ...assumptions, rentedOperationsFte: 9 }, when)
    expect(basis.assumptions).not.toHaveProperty('rentedOperationsFte')
  })

  it('records why a path was not priced', () => {
    const basis = costBasisOf(price('h200_sxm'), assumptions, when)
    expect(basis.rented).toEqual({ status: 'unavailable', reason: 'no-offer', detail: expect.stringContaining('No standard on-demand') })
    expect(basis.owned).toMatchObject({ status: 'unavailable', reason: 'no-offer' })
  })

  it('survives a JSON round trip unchanged', () => {
    const basis = costBasisOf(price(), assumptions, when)
    expect(JSON.parse(JSON.stringify(basis))).toEqual(basis)
  })
})

describe('describeDeploymentCost', () => {
  it('describes what is billed and where the price came from', () => {
    const { rented, owned } = describeDeploymentCost(price('l40s', 1, 3))
    expect(rented.status).toBe('priced')
    expect(rented.basis).toBe('3 instances · EC2 g6e.xlarge · AWS · 3 GPUs billed')
    expect(rented.detail[0]).toBe('3 instances × $1.86/hr × 730 hours')
    expect(rented.detail.at(-1)).toContain('AWS EC2 Linux On-Demand catalogue · 2026-08-23 · curated estimate')
    expect(owned.basis).toBe('1 server · 4-GPU · 4 GPUs installed')
    expect(owned.detail[0]).toBe('1 server at $94,000 each')
    expect(owned.priceNotes).toEqual(['Indicative price: confirm it with a quote.'])
  })

  it('names the spare GPUs a whole instance bills', () => {
    const { rented } = describeDeploymentCost(price('l40s', 3, 1))
    expect(rented.basis).toContain('4 GPUs billed')
  })

  it('shows a reason, never a zero, when a path has no price', () => {
    const { rented, owned } = describeDeploymentCost(price('l40s', 1, 1, null))
    expect(rented.status).toBe('priced')
    expect(owned).toMatchObject({ status: 'unavailable', monthlyUsd: null, fiveYearUsd: null })
    expect(owned.unavailableReason).toContain('board power')
  })

  it('flags stale prices and lists what a server price includes', () => {
    const cost = costDeployment({
      shape: { systemId: 'l40s', gpusPerReplica: 1, replicas: 1 },
      rentedOffers: [rentalOffer({ stale: true })],
      purchasedServers: [serverOffer({ stale: true, indicative: false, includes: 'Chassis and NICs' })],
      tdpWattsPerGpu: 350,
      assumptions,
    })
    const { rented, owned } = describeDeploymentCost(cost)
    expect(rented.priceNotes).toEqual(['This price is stale; check Cost sources.'])
    expect(owned.priceNotes).toEqual(['This price is stale; check Cost sources.'])
    expect(owned.detail).toContain('Price includes: Chassis and NICs')
  })

  it('states the scope of a hardware-only figure', () => {
    expect(HARDWARE_SCOPE_NOTE).toContain('Hybrid savings')
  })
})
