import { describe, expect, it } from 'vitest'

import { comparisonCsv } from './csv'
import { COMPARISON_SCHEMA_VERSION, type ComparisonCandidateEntry, type ComparisonEntry, type ComparisonResultEntry } from './types'

function entry(overrides: Partial<ComparisonResultEntry> = {}): ComparisonEntry {
  return {
    kind: 'result',
    id: 'entry-1',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200',
    link: '/predict?model=llama&system=h200',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200',
    systemLabel: 'H200',
    simulator: 'aisimulate',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    mode: 'agg',
    workload: {
      isl: 2048,
      osl: 128,
      concurrency: 32,
      weightPrecision: 'FP8',
      kvPrecision: 'FP16',
    },
    topology: { tp: 8, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      gpus: 8,
      ttftMs: 180,
      tpotMs: 22.5,
      requestLatencyMs: 3060,
      tokensPerSecond: 1600,
      tokensPerSecondPerGpu: 200,
      tokensPerSecondPerUser: 50,
      weightMemoryGb: 140,
      kvCachePerRequestMb: 2500,
      kvCacheUsedGb: 80,
      totalVramGb: 640,
      cloudMonthlyUsd: 14_600,
      cloudFiveYearUsd: 876_000,
      selfHostedMonthlyUsd: 4_000,
      selfHostedFiveYearUsd: 240_000,
    },
    ...overrides,
  }
}

function parse(text: string): string[][] {
  return text.trimEnd().split('\n').map(line => line.split(','))
}

describe('comparisonCsv', () => {
  it('writes one metric per row and one result per column', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry(), entry({ id: 'b', name: 'Llama · H100', link: '/predict?n=2', figures: { ...entry().figures, gpus: 16 } })],
    })
    const rows = parse(csv)

    expect(rows[0]).toEqual(['Metric', 'Llama · H200', 'Llama · H100'])
    const gpus = rows.find(row => row[0] === 'GPUs')
    expect(gpus).toEqual(['GPUs', '8', '16'])
  })

  it('writes raw figures, not the table formatting', () => {
    const csv = comparisonCsv({ schemaVersion: COMPARISON_SCHEMA_VERSION, entries: [entry()] })
    const rows = parse(csv)

    expect(rows.find(row => row[0] === 'Rented GPU cost / month')?.[1]).toBe('14600')
    expect(rows.find(row => row[0] === 'TTFT (ms)')?.[1]).toBe('180')
  })

  it('writes the runtime as one row', () => {
    const rows = parse(comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry()],
    }))

    expect(rows.find(row => row[0] === 'Simulator / backend / engine')?.[1])
      .toBe('AISim · vLLM 0.14.0 (requested 0.9.0)')
    expect(rows.some(row => row[0] === 'Simulator')).toBe(false)
    expect(rows.some(row => row[0] === 'Engine version')).toBe(false)
    expect(rows.some(row => row[0] === 'Backend')).toBe(false)
  })

  it('leaves an unreported metric empty', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({ figures: { ...entry().figures, ttftMs: null } })],
    })

    expect(parse(csv).find(row => row[0] === 'TTFT (ms)')?.[1]).toBe('')
  })

  it('writes the sizing goal as text, and nothing for a predicted result', () => {
    const rows = parse(comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({
        goal: {
          kind: 'latency',
          targetRequestLatencyMs: null,
          targetTtftMs: 300,
          targetTpotMs: 30,
          targetRequestRate: null,
          targetConcurrency: null,
        },
      })],
    }))

    expect(rows.find(row => row[0] === 'Sizing goal')?.[1]).toBe('TTFT ≤ 300 ms · TPOT ≤ 30 ms')
    expect(parse(comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry()],
    })).find(row => row[0] === 'Sizing goal')?.[1]).toBe('—')
  })

  it('identifies a sweep candidate beside a result', () => {
    const candidate: ComparisonCandidateEntry = {
      ...entry(),
      kind: 'candidate',
      candidateId: 'candidate-000001',
      mode: 'agg',
      workload: { isl: 2048, osl: 128, concurrency: null, weightPrecision: 'FP16', kvPrecision: 'FP16' },
    }

    const rows = parse(comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry(), candidate],
    }))

    expect(rows.find(row => row[0] === 'Source')?.slice(1))
      .toEqual(['Performance prediction', 'Pareto sweep candidate'])
    expect(rows.find(row => row[0] === 'Candidate')?.slice(1))
      .toEqual(['', 'candidate-000001'])
    expect(rows.find(row => row[0] === 'Workload')?.[2])
      .toBe('ISL 2048 · OSL 128 · load chosen by the sweep')
  })

  it('quotes a name that contains a comma', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({ name: 'Llama, H200' })],
    })

    expect(csv.split('\n')[0]).toBe('Metric,"Llama, H200"')
  })

  it('neutralises a name a spreadsheet would evaluate as a formula', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({ name: '=HYPERLINK("http://example.test")' })],
    })

    expect(csv.split('\n')[0]).toBe('Metric,"\'=HYPERLINK(""http://example.test"")"')
  })

  it('neutralises a link that starts with a formula character', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({ link: '@SUM(1)' })],
    })

    expect(csv.split('\n').find(row => row.startsWith('Link,'))).toBe("Link,'@SUM(1)")
  })

  it('writes a negative figure as a number, not as text', () => {
    const csv = comparisonCsv({
      schemaVersion: COMPARISON_SCHEMA_VERSION,
      entries: [entry({ figures: { ...entry().figures, cloudMonthlyUsd: -1200 } })],
    })

    expect(parse(csv).find(row => row[0] === 'Rented GPU cost / month')?.[1]).toBe('-1200')
  })

  it('ends with a newline', () => {
    expect(comparisonCsv({ schemaVersion: COMPARISON_SCHEMA_VERSION, entries: [] }).endsWith('\n')).toBe(true)
  })
})
