import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GRACE_MS,
  EXIT_TEMPFAIL,
  classifyDrift,
  collectResults,
  identityKey,
  mergeDriftReports,
  parseArgs,
  readExpectedIdentity,
} from './classify-e2e-drift.mjs'

const commitA = 'a'.repeat(40)
const commitB = 'b'.repeat(40)

const identityA = { commit: commitA, instance: 'container-a', bootedAt: '2026-11-30T07:00:00.000Z' }
const identityB = { commit: commitB, instance: 'container-b', bootedAt: '2026-11-30T08:00:00.000Z' }

function sample(at, identity, phase = 'before') {
  return identity
    ? { at, phase, title: 'Recommend sizing / model / gpu / live', identity }
    : { at, phase, title: 'Recommend sizing / model / gpu / live', identity: null, error: 'HTTP 502' }
}

/** A Playwright JSON report with one attempt per entry. */
function report(attempts) {
  return {
    suites: [{
      title: 'recommend-real.spec.ts',
      specs: attempts.map((attempt, index) => ({
        title: attempt.title ?? `case ${index}`,
        file: 'e2e/recommend-real.spec.ts',
        tests: [{
          results: [{
            status: attempt.status ?? 'passed',
            startTime: attempt.startTime,
            duration: attempt.duration ?? 1_000,
            retry: attempt.retry ?? 0,
          }],
        }],
      })),
    }],
  }
}

describe('parseArgs', () => {
  it('requires a report and a sample directory', () => {
    expect(parseArgs(['--report', 'r.json', '--samples', 'test-results'])).toMatchObject({
      report: 'r.json',
      samples: 'test-results',
      graceMs: DEFAULT_GRACE_MS,
    })
  })

  it('rejects a negative grace window', () => {
    expect(() => parseArgs(['--grace', '-1'])).toThrow('seconds >= 0')
  })
})

describe('readExpectedIdentity', () => {
  it('accepts the JSON identity the preflight publishes', () => {
    expect(readExpectedIdentity(JSON.stringify(identityA))).toEqual(identityA)
  })

  it('accepts a key', () => {
    expect(readExpectedIdentity(`${commitA}:container-a:boot`)).toEqual({ commit: commitA, instance: 'container-a', bootedAt: 'boot' })
  })

  it('rejects anything else', () => {
    expect(readExpectedIdentity('main')).toBeNull()
    expect(readExpectedIdentity('{oops')).toBeNull()
  })
})

describe('collectResults', () => {
  it('flattens nested suites', () => {
    const nested = {
      suites: [{
        specs: [],
        suites: [{
          file: 'e2e/nested.spec.ts',
          specs: [{ title: 'inner', tests: [{ results: [{ status: 'failed', startTime: '2026-11-30T07:00:00.000Z', duration: 10 }] }] }],
        }],
      }],
    }
    const results = collectResults(nested)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ title: 'inner', file: 'e2e/nested.spec.ts', status: 'failed' })
  })
})

describe('classifyDrift', () => {
  it('is stable when every case ran on one identity', () => {
    const result = classifyDrift({
      results: collectResults(report([{ status: 'passed', startTime: '2026-11-30T07:10:00.000Z' }])),
      samples: [sample('2026-11-30T07:10:00.000Z', identityA), sample('2026-11-30T07:10:30.000Z', identityA, 'after')],
      expected: identityA,
    })
    expect(result).toMatchObject({ drift: false, exitCode: 0 })
  })

  it('keeps a failure that completed before the move red', () => {
    // The real failure ended at 07:32:07; the replacement was first seen at 07:32:13.
    const result = classifyDrift({
      results: collectResults(report([{ status: 'failed', startTime: '2026-11-30T07:32:00.000Z', duration: 7_000 }])),
      samples: [
        sample('2026-11-30T07:10:00.000Z', identityA),
        sample('2026-11-30T07:32:13.000Z', identityB),
      ],
      expected: identityA,
    })
    expect(result.drift).toBe(true)
    expect(result.realFailures).toHaveLength(1)
    expect(result.driftedFailures).toHaveLength(0)
    expect(result.exitCode).toBe(1)
  })

  it('reports a failure that ran across the move as in transit', () => {
    const result = classifyDrift({
      results: collectResults(report([{ status: 'failed', startTime: '2026-11-30T07:32:05.000Z', duration: 30_000 }])),
      samples: [
        sample('2026-11-30T07:32:05.000Z', identityA),
        sample('2026-11-30T07:32:35.000Z', identityB, 'after'),
      ],
      expected: identityA,
    })
    expect(result).toMatchObject({ drift: true, exitCode: EXIT_TEMPFAIL })
    expect(result.realFailures).toHaveLength(0)
    expect(result.driftedFailures).toHaveLength(1)
  })

  it('is in transit when everything passed but the deployment moved', () => {
    const result = classifyDrift({
      results: collectResults(report([{ status: 'passed', startTime: '2026-11-30T07:10:00.000Z' }])),
      samples: [sample('2026-11-30T07:10:00.000Z', identityA), sample('2026-11-30T07:40:00.000Z', identityB)],
      expected: identityA,
    })
    expect(result).toMatchObject({ drift: true, exitCode: EXIT_TEMPFAIL })
  })

  it('stays red when the host never answers, rather than blaming a move', () => {
    const result = classifyDrift({
      results: collectResults(report([{ status: 'failed', startTime: '2026-11-30T07:10:00.000Z' }])),
      samples: [sample('2026-11-30T07:10:00.000Z', null)],
      expected: identityA,
    })
    expect(result.drift).toBe(false)
    expect(result.realFailures).toHaveLength(1)
    expect(result.exitCode).toBe(1)
  })

  it('uses the first sample as the baseline for a local run', () => {
    const result = classifyDrift({
      results: [],
      samples: [sample('2026-11-30T07:10:00.000Z', identityA), sample('2026-11-30T07:11:00.000Z', identityB)],
      expected: null,
    })
    expect(result.drift).toBe(true)
    expect(identityKey(result.baseline)).toBe(identityKey(identityA))
  })

  it('accepts any instance of a commit-only pin', () => {
    const result = classifyDrift({
      results: [],
      samples: [sample('2026-11-30T07:10:00.000Z', identityA)],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result).toMatchObject({ drift: false, exitCode: 0 })
  })
})

describe('mergeDriftReports', () => {
  it('takes the worst outcome across shards', () => {
    const merged = mergeDriftReports([
      { drift: false, realFailures: [] },
      { drift: true, firstDriftAt: '2026-11-30T07:32:13.000Z', realFailures: [] },
    ])
    expect(merged).toMatchObject({ drift: true, shards: 2, shardsInTransit: 1, exitCode: EXIT_TEMPFAIL })
  })

  it('stays red when any shard has a real failure', () => {
    const merged = mergeDriftReports([
      { drift: true, realFailures: [{ title: 'case' }] },
      { drift: true, realFailures: [] },
    ])
    expect(merged.exitCode).toBe(1)
  })

  it('passes when every shard was stable', () => {
    expect(mergeDriftReports([{ drift: false, realFailures: [] }])).toMatchObject({ drift: false, exitCode: 0 })
  })
})
