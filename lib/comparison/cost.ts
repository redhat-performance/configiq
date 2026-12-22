import type { PlanningCostAssumptions } from '../costing-assumptions'
import { costBasisOf, figuresFromCost, type ComparisonCostBasis, type DeploymentCostFigures } from '../deployment-cost/basis'
import type { DeploymentCost, DeploymentShape } from '../deployment-cost/deployment'
import type { ComparisonEntry, ComparisonFigures } from './types'

/**
 * A saved entry's cost figures and the record of how they were priced.
 *
 * The figures come from the shared fixed-deployment costing, so a saved row and
 * the result page it came from agree, and the basis says which offer, whole
 * units and assumptions produced them. A path with no price is null, never
 * zero.
 */

export type CostFigures = Pick<
  ComparisonFigures,
  'cloudMonthlyUsd' | 'cloudFiveYearUsd' | 'selfHostedMonthlyUsd' | 'selfHostedFiveYearUsd'
>

export interface EntryCosting {
  figures: DeploymentCostFigures
  basis: ComparisonCostBasis
}

export const NO_COST_FIGURES: CostFigures = {
  cloudMonthlyUsd: null,
  cloudFiveYearUsd: null,
  selfHostedMonthlyUsd: null,
  selfHostedFiveYearUsd: null,
}

export function entryCosting(
  cost: DeploymentCost,
  assumptions: PlanningCostAssumptions,
  now: Date = new Date(),
): EntryCosting {
  return { figures: figuresFromCost(cost), basis: costBasisOf(cost, assumptions, now) }
}

/** Figures for an entry; a result saved with no costing carries none. */
export function costingFigures(costing: EntryCosting | null | undefined): CostFigures {
  return costing ? { ...costing.figures } : { ...NO_COST_FIGURES }
}

/**
 * The deployment a saved entry describes, for pricing it later.
 *
 * An aggregated entry reports its replica count, so the replica width is the
 * GPU total over it. A disaggregated entry is one replica spanning both pools.
 * Nothing is guessed: an entry whose total does not divide into its replicas is
 * priced as a single replica of every GPU.
 */
export function deploymentShapeOf(entry: Pick<ComparisonEntry, 'system' | 'topology' | 'figures'>): DeploymentShape | null {
  const gpus = entry.figures.gpus
  if (!Number.isFinite(gpus) || gpus <= 0 || !Number.isInteger(gpus)) return null
  const replicas = entry.topology.replicas
  if (replicas != null && replicas > 1 && gpus % replicas === 0) {
    return { systemId: entry.system, gpusPerReplica: gpus / replicas, replicas }
  }
  return { systemId: entry.system, gpusPerReplica: gpus, replicas: 1 }
}
