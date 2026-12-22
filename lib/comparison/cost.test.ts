import { describe, expect, it } from 'vitest'
import { COSTING_NOW, costingFor } from './__fixtures__/costing'
import { costingFigures, deploymentShapeOf, NO_COST_FIGURES } from './cost'
import type { ComparisonEntry } from './types'

function shapeEntry(overrides: Partial<Pick<ComparisonEntry, 'topology' | 'figures'>> & { gpus?: number } = {}) {
  const { gpus = 8, ...rest } = overrides
  return {
    system: 'h200_sxm',
    topology: { tp: 4, pp: 1, replicas: 2, prefill: null, decode: null },
    figures: { gpus } as ComparisonEntry['figures'],
    ...rest,
  }
}

describe('entryCosting', () => {
  it('pairs the four figures with the record of how they were priced', () => {
    const costing = costingFor('h200_sxm', 8, 1)
    expect(costing.figures.cloudMonthlyUsd).toBe(40 * 730)
    expect(costing.basis.pricedAt).toBe(COSTING_NOW.toISOString())
    expect(costing.basis.rented).toMatchObject({ status: 'priced', hourlyInstanceCost: 40 })
  })
})

describe('costingFigures', () => {
  it('copies the figures so a caller cannot change the record', () => {
    const costing = costingFor('h200_sxm', 8, 1)
    const figures = costingFigures(costing)
    expect(figures).toEqual(costing.figures)
    figures.cloudMonthlyUsd = 1
    expect(costing.figures.cloudMonthlyUsd).toBe(40 * 730)
  })

  it('is all null when nothing was priced, never zero', () => {
    expect(costingFigures(null)).toEqual(NO_COST_FIGURES)
    expect(costingFigures(undefined)).toEqual(NO_COST_FIGURES)
    expect(Object.values(costingFigures(null)).every(value => value === null)).toBe(true)
  })
})

describe('deploymentShapeOf', () => {
  it('splits an aggregated deployment into its replicas', () => {
    expect(deploymentShapeOf(shapeEntry())).toEqual({ systemId: 'h200_sxm', gpusPerReplica: 4, replicas: 2 })
  })

  it('treats a single replica, and a disaggregated deployment, as one replica of every GPU', () => {
    expect(deploymentShapeOf(shapeEntry({ topology: { tp: 8, pp: 1, replicas: 1, prefill: null, decode: null } })))
      .toEqual({ systemId: 'h200_sxm', gpusPerReplica: 8, replicas: 1 })
    expect(deploymentShapeOf(shapeEntry({
      gpus: 40,
      topology: { tp: null, pp: null, replicas: null, prefill: { tp: 4, pp: 1, workers: 2 }, decode: { tp: 8, pp: 1, workers: 4 } },
    }))).toEqual({ systemId: 'h200_sxm', gpusPerReplica: 40, replicas: 1 })
  })

  it('does not guess when the GPU total does not divide into the replicas', () => {
    expect(deploymentShapeOf(shapeEntry({ gpus: 7 })))
      .toEqual({ systemId: 'h200_sxm', gpusPerReplica: 7, replicas: 1 })
  })

  it.each([0, -4, 2.5, Number.NaN])('has no deployment for %s GPUs', gpus => {
    expect(deploymentShapeOf(shapeEntry({ gpus }))).toBeNull()
  })
})
