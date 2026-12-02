import { describe, expect, it } from 'vitest'
import { isRenderableDashboard } from './dashboard'

function payload(throughputCurves: unknown, schemaVersion: unknown = 2) {
  return { schemaVersion, id: 'model__h200', throughputCurves }
}

const point = {
  concurrency: 1,
  measuredConcurrency: 1,
  throughput: 100,
  throughputMin: 90,
  throughputMax: 110,
  latency: 10,
  observations: 1,
}

const curve = (points: unknown) => ({
  isl: 1000, osl: 1000, turns: 1, tp: 1, sweepId: 's', points,
})

describe('isRenderableDashboard', () => {
  it('accepts a schema-2 payload with a drawable point', () => {
    expect(isRenderableDashboard(payload([curve([point])]))).toBe(true)
  })

  it('rejects an older schema even when the curves are drawable', () => {
    expect(isRenderableDashboard(payload([curve([point])], 1))).toBe(false)
  })

  it('rejects a payload with no curves or no points', () => {
    expect(isRenderableDashboard(payload([]))).toBe(false)
    expect(isRenderableDashboard(payload([curve([])]))).toBe(false)
  })

  it('rejects points that carry no coordinates', () => {
    expect(isRenderableDashboard(payload([curve([{}])]))).toBe(false)
  })

  it('rejects points missing either axis or a band edge', () => {
    for (const missing of ['concurrency', 'throughput', 'throughputMin', 'throughputMax'] as const) {
      const partial: Record<string, unknown> = { ...point }
      delete partial[missing]
      expect(isRenderableDashboard(payload([curve([partial])])), missing).toBe(false)
    }
  })

  it('rejects non-finite coordinates', () => {
    expect(isRenderableDashboard(payload([curve([{ ...point, throughput: Number.NaN }])]))).toBe(false)
    expect(isRenderableDashboard(payload([curve([{ ...point, concurrency: '1' }])]))).toBe(false)
  })

  it('accepts a drawable point among undrawable ones', () => {
    expect(isRenderableDashboard(payload([curve([{}, point])]))).toBe(true)
  })
})
