import { describe, expect, it } from 'vitest'
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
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

const assumptions = { ...DEFAULT_COST_ASSUMPTIONS }

describe('number guards', () => {
  it('treats non-finite and negative values as zero or the fallback', () => {
    expect(finiteNonNegative(Number.NaN)).toBe(0)
    expect(finiteNonNegative(-3)).toBe(0)
    expect(finiteNonNegative(Number.POSITIVE_INFINITY)).toBe(0)
    expect(finiteNonNegative(4)).toBe(4)
    expect(positive(0)).toBe(1)
    expect(positive(-1, 7)).toBe(7)
    expect(positive(Number.NaN, 5)).toBe(5)
    expect(positive(2.5)).toBe(2.5)
  })
})

describe('rentedInstanceLayout', () => {
  const terms = { instanceGpus: 8, gpusPerReplica: 2, maxInstancesPerReplica: null }

  it('packs whole replicas into whole instances', () => {
    expect(rentedInstanceLayout(terms, 5)).toEqual({
      billedInstances: 2, billedGpuCount: 16, replicasPerInstance: 4, instancesPerReplica: 1,
    })
    expect(rentedInstanceLayout(terms, 4)?.billedInstances).toBe(1)
    expect(rentedInstanceLayout(terms, 0)?.billedInstances).toBe(0)
  })

  it('does not split a replica that does not divide an instance', () => {
    const layout = rentedInstanceLayout({ ...terms, gpusPerReplica: 3 }, 3)
    expect(layout).toMatchObject({ replicasPerInstance: 2, billedInstances: 2, billedGpuCount: 16 })
  })

  it('refuses a replica wider than the instance unless the offer allows several', () => {
    const wide = { instanceGpus: 8, gpusPerReplica: 16, maxInstancesPerReplica: null }
    expect(rentedInstanceLayout(wide, 1)).toBeNull()
    expect(rentedInstanceLayout({ ...wide, maxInstancesPerReplica: 1 }, 1)).toBeNull()
    expect(rentedInstanceLayout({ ...wide, maxInstancesPerReplica: 2 }, 3)).toEqual({
      billedInstances: 6, billedGpuCount: 48, replicasPerInstance: 1, instancesPerReplica: 2,
    })
    expect(rentedInstanceLayout({ ...wide, gpusPerReplica: 17, maxInstancesPerReplica: 2 }, 1)).toBeNull()
  })
})

describe('ownedServerLayout', () => {
  it('buys whole servers', () => {
    expect(ownedServerLayout({ gpusPerReplica: 2, gpusPerServer: 8 }, 5)).toEqual({
      replicasPerServer: 4, serverCount: 2, billedGpuCount: 16,
    })
    expect(ownedServerLayout({ gpusPerReplica: 2, gpusPerServer: 8 }, 0)?.serverCount).toBe(0)
  })

  it('refuses a replica wider than a server', () => {
    expect(ownedServerLayout({ gpusPerReplica: 9, gpusPerServer: 8 }, 1)).toBeNull()
  })
})

describe('ownedCapitalCharges', () => {
  const base = { ...assumptions, hardwareLifeYears: 4, hardwareResidualPct: 20, annualCostOfCapitalPct: 0 }

  it('spreads depreciation net of residual over the hardware life', () => {
    const charges = ownedCapitalCharges(35_000, 0, { ...base, analysisMonths: 48 })
    expect(charges.amortization).toBeCloseTo(28_000 / 48, 9)
    expect(charges.installation).toBe(0)
    expect(charges.capitalCharge).toBe(0)
  })

  it('charges only the share an analysis shorter than the life consumes', () => {
    const charges = ownedCapitalCharges(35_000, 4_800, { ...base, analysisMonths: 24 })
    expect(charges.amortization).toBeCloseTo(28_000 / 48, 9)
    expect(charges.installation).toBeCloseTo(4_800 / 48, 9)
  })

  it('charges a replacement when the analysis outlasts the life', () => {
    const sixty = ownedCapitalCharges(35_000, 0, { ...base, analysisMonths: 60 })
    expect(sixty.amortization * 60).toBeCloseTo(28_000 + 28_000 / 4, 6)
    const ninetySix = ownedCapitalCharges(35_000, 0, { ...base, analysisMonths: 96 })
    expect(ninetySix.amortization * 96).toBeCloseTo(56_000, 6)
  })

  it('charges the cost of capital on the average book value', () => {
    const charges = ownedCapitalCharges(100_000, 0, {
      ...base, hardwareResidualPct: 0, annualCostOfCapitalPct: 10, analysisMonths: 48,
    })
    expect(charges.capitalCharge * 48).toBeCloseTo(((100_000 + 0) / 2) * 0.1 * 4, 6)
  })

  it('bounds replacement cycles for an absurd analysis period', () => {
    const charges = ownedCapitalCharges(10_000, 0, { ...base, analysisMonths: 1e9 })
    expect(Number.isFinite(charges.amortization)).toBe(true)
  })
})

describe('ownedEnergyMonthly and maintenance', () => {
  it('charges every installed GPU plus the server base draw, with PUE', () => {
    const kwh = (2 * 450 + 16 * 700) / 1000 * 730
    expect(ownedEnergyMonthly(2, 16, 700, assumptions)).toBeCloseTo(kwh * 1.4 * 0.12, 6)
  })

  it('charges maintenance as a share of the purchase price', () => {
    expect(ownedMaintenanceMonthly(120_000, assumptions)).toBeCloseTo(120_000 * 0.05 / 12, 6)
  })

  it('does not treat unknown power as zero when electricity is costed', () => {
    expect(powerIsUnknown(null, assumptions)).toBe(true)
    expect(powerIsUnknown(0, assumptions)).toBe(true)
    expect(powerIsUnknown(Number.NaN, assumptions)).toBe(true)
    expect(powerIsUnknown(700, assumptions)).toBe(false)
    expect(powerIsUnknown(null, { ...assumptions, electricityPerKwh: 0 })).toBe(false)
  })
})
