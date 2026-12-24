import type { PlanningCostAssumptions } from '@/lib/costing-assumptions'

/**
 * The arithmetic every cost view shares: how many whole instances or servers a
 * deployment occupies, and what owning one costs each month. Hybrid Savings and
 * the fixed-deployment costing both build on these, so a change to a formula
 * cannot reach one view and miss the other.
 */

const MAX_REPLACEMENT_CYCLES = 100

export function finiteNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(value, 0) : 0
}

export function positive(value: number, fallback = 1): number {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** What a rental layout needs to know about an offer and the deployment. */
export interface RentedLayoutTerms {
  /** GPUs in one rented instance. */
  instanceGpus: number
  /** GPUs one replica needs. */
  gpusPerReplica: number
  /** Most instances one replica may span; null means the offer is single-instance only. */
  maxInstancesPerReplica: number | null
}

export interface RentedLayout {
  billedInstances: number
  billedGpuCount: number
  replicasPerInstance: number
  instancesPerReplica: number
}

/** Whole instances for `replicas` replicas, or null when the offer cannot host one replica. */
export function rentedInstanceLayout(terms: RentedLayoutTerms, replicas: number): RentedLayout | null {
  const instanceGpuCount = Math.max(Math.ceil(positive(terms.instanceGpus)), 1)
  const gpusPerReplica = Math.max(Math.ceil(positive(terms.gpusPerReplica)), 1)

  if (gpusPerReplica <= instanceGpuCount) {
    const replicasPerInstance = Math.max(Math.floor(instanceGpuCount / gpusPerReplica), 1)
    const billedInstances = replicas > 0 ? Math.ceil(replicas / replicasPerInstance) : 0
    return {
      billedInstances,
      billedGpuCount: billedInstances * instanceGpuCount,
      replicasPerInstance,
      instancesPerReplica: 1,
    }
  }

  const instancesPerReplica = Math.ceil(gpusPerReplica / instanceGpuCount)
  const supportedMaximum = terms.maxInstancesPerReplica ?? 1
  if (instancesPerReplica > supportedMaximum) return null
  const billedInstances = replicas * instancesPerReplica
  return {
    billedInstances,
    billedGpuCount: billedInstances * instanceGpuCount,
    replicasPerInstance: 1,
    instancesPerReplica,
  }
}

export interface OwnedLayoutTerms {
  /** GPUs one replica needs. */
  gpusPerReplica: number
  /** GPUs installed in one complete server. */
  gpusPerServer: number
}

export interface OwnedLayout {
  replicasPerServer: number
  serverCount: number
  billedGpuCount: number
}

/** Whole servers for `replicas` replicas, or null when one server cannot host a replica. */
export function ownedServerLayout(terms: OwnedLayoutTerms, replicas: number): OwnedLayout | null {
  const gpusPerReplica = Math.max(Math.ceil(positive(terms.gpusPerReplica)), 1)
  const gpusPerServer = Math.max(Math.ceil(positive(terms.gpusPerServer)), 1)
  if (gpusPerReplica > gpusPerServer) return null
  const replicasPerServer = Math.max(Math.floor(gpusPerServer / gpusPerReplica), 1)
  const serverCount = replicas > 0 ? Math.ceil(replicas / replicasPerServer) : 0
  return { replicasPerServer, serverCount, billedGpuCount: serverCount * gpusPerServer }
}

export interface OwnedCapitalCharges {
  /** Hardware depreciation net of residual value, per month over the analysis period. */
  amortization: number
  installation: number
  capitalCharge: number
}

/**
 * Monthly capital charges for whole servers bought up front: depreciation net
 * of residual, installation and the cost of capital, across the analysis
 * period. Replacement purchases are charged when the period outlasts the
 * hardware's life, and a shorter period charges only the share it consumes.
 */
export function ownedCapitalCharges(
  acquisition: number,
  installationAcquisition: number,
  assumptions: PlanningCostAssumptions,
): OwnedCapitalCharges {
  const lifeMonths = positive(assumptions.hardwareLifeYears, 4) * 12
  const analysisMonths = positive(assumptions.analysisMonths, 36)
  const residualValue = acquisition * Math.min(finiteNonNegative(assumptions.hardwareResidualPct), 100) / 100
  const annualCostOfCapital = finiteNonNegative(assumptions.annualCostOfCapitalPct) / 100

  const completedCycles = Math.min(
    Math.max(Math.ceil(analysisMonths / lifeMonths) - 1, 0),
    MAX_REPLACEMENT_CYCLES,
  )
  const elapsedMonths = completedCycles * lifeMonths
  let depreciationConsumed = completedCycles * (acquisition - residualValue)
  let installationConsumed = completedCycles * installationAcquisition
  let capitalChargeTotal = completedCycles *
    ((acquisition + installationAcquisition + residualValue) / 2) *
    annualCostOfCapital *
    (lifeMonths / 12)

  if (elapsedMonths < analysisMonths) {
    const heldMonths = Math.min(lifeMonths, analysisMonths - elapsedMonths)
    const heldFraction = heldMonths / lifeMonths
    const endingHardwareBookValue = acquisition - (acquisition - residualValue) * heldFraction
    const endingInstallationBookValue = installationAcquisition * (1 - heldFraction)
    const openingBookValue = acquisition + installationAcquisition
    const endingBookValue = endingHardwareBookValue + endingInstallationBookValue

    depreciationConsumed += acquisition - endingHardwareBookValue
    installationConsumed += installationAcquisition - endingInstallationBookValue
    capitalChargeTotal +=
      ((openingBookValue + endingBookValue) / 2) *
      annualCostOfCapital *
      (heldMonths / 12)
  }

  return {
    amortization: depreciationConsumed / analysisMonths,
    installation: installationConsumed / analysisMonths,
    capitalCharge: capitalChargeTotal / analysisMonths,
  }
}

export function ownedMaintenanceMonthly(acquisition: number, assumptions: PlanningCostAssumptions): number {
  return acquisition * finiteNonNegative(assumptions.annualMaintenancePct) / 100 / 12
}

/**
 * Monthly electricity for whole installed servers. The acquisition price and
 * capacity represent the complete installed server, so every installed GPU is
 * charged, not only the ones a deployment uses. TDP is a planning proxy; a
 * production case should replace it with metered draw.
 */
export function ownedEnergyMonthly(
  serverCount: number,
  billedGpuCount: number,
  tdpWattsPerGpu: number | null,
  assumptions: PlanningCostAssumptions,
): number {
  return (serverCount * finiteNonNegative(assumptions.ownedBaseSystemPowerWattsPerServer) +
    billedGpuCount * finiteNonNegative(tdpWattsPerGpu ?? 0)) /
    1_000 *
    positive(assumptions.hoursPerMonth, 730) *
    positive(assumptions.pue, 1) *
    finiteNonNegative(assumptions.electricityPerKwh)
}

/** Unknown GPU power is not zero power: it blocks a purchase price when electricity is costed. */
export function powerIsUnknown(tdpWattsPerGpu: number | null | undefined, assumptions: PlanningCostAssumptions): boolean {
  return assumptions.electricityPerKwh > 0 &&
    (tdpWattsPerGpu == null || !Number.isFinite(tdpWattsPerGpu) || tdpWattsPerGpu <= 0)
}
