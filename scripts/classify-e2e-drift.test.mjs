import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GRACE_MS,
  EXIT_TEMPFAIL,
  classifyDrift,
  collectResults,
  identityKey,
  mergeDriftReports,
  pairSamples,
  parseArgs,
  readExpectedIdentity,
} from './classify-e2e-drift.mjs'

const commitA = 'a'.repeat(40)
const commitB = 'b'.repeat(40)

const title = 'Recommend sizing / model / gpu / live'
const identityA = { commit: commitA, instance: 'container-a', bootedAt: '2026-11-30T07:00:00.000Z' }
const identityB = { commit: commitB, instance: 'container-b', bootedAt: '2026-11-30T08:00:00.000Z' }
// The same build answered by a second host, and a restarted container of it.
const identityAHost2 = { commit: commitA, instance: 'container-a2', bootedAt: '2026-11-29T22:00:00.000Z' }
const identityARestarted = { commit: commitA, instance: 'container-a3', bootedAt: '2026-11-30T07:32:30.000Z' }

function sample(at, identity, phase = 'before', name = title) {
  return identity
    ? { at, phase, title: name, identity }
    : { at, phase, title: name, identity: null, error: 'HTTP 502' }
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

  it('accepts an API body as well as a pin', () => {
    const body = { version: 'v0.4.1', gitCommit: commitA, instance: 'container-a', bootedAt: 'boot' }
    expect(readExpectedIdentity(JSON.stringify(body))).toEqual({ commit: commitA, instance: 'container-a', bootedAt: 'boot' })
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

  function retried(statuses) {
    return {
      suites: [{
        file: 'e2e/recommend-real.spec.ts',
        specs: [{
          title: 'retried case',
          file: 'e2e/recommend-real.spec.ts',
          tests: [{
            projectName: 'chromium-live',
            results: statuses.map((status, retry) => ({
              status,
              startTime: `2026-11-30T07:1${retry}:00.000Z`,
              duration: 1_000,
              retry,
            })),
          }],
        }],
      }],
    }
  }

  it('drops a failed attempt that a later retry passed', () => {
    // Playwright reports the final attempt as the outcome; an earlier failure
    // that was recovered must not turn the shard red.
    expect(collectResults(retried(['failed', 'passed']))).toHaveLength(0)
  })

  it('keeps every attempt when the final retry still fails', () => {
    expect(collectResults(retried(['failed', 'failed']))).toHaveLength(2)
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

  it('is stable when two hosts answer for the same build', () => {
    // The public name resolves to more than one host. Each case stayed on one
    // of them, so no case crossed a process and the build never changed.
    const result = classifyDrift({
      samples: [
        sample('2026-11-30T07:10:00.000Z', identityA, 'before', 'case one'),
        sample('2026-11-30T07:10:05.000Z', identityA, 'after', 'case one'),
        sample('2026-11-30T07:10:10.000Z', identityAHost2, 'before', 'case two'),
        sample('2026-11-30T07:10:15.000Z', identityAHost2, 'after', 'case two'),
        sample('2026-11-30T07:10:20.000Z', identityA, 'before', 'case three'),
        sample('2026-11-30T07:10:25.000Z', identityA, 'after', 'case three'),
      ],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result).toMatchObject({ drift: false, exitCode: 0 })
    expect(result.observed).toHaveLength(2)
  })

  it('stays stable when a case lands on another host that was already up', () => {
    // The load balancer may answer one case from each host. Only a process that
    // started during the case is a restart.
    const result = classifyDrift({
      samples: [
        sample('2026-11-30T07:10:00.000Z', identityA, 'before', 'case one'),
        sample('2026-11-30T07:10:10.000Z', identityAHost2, 'after', 'case one'),
      ],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result).toMatchObject({ drift: false, exitCode: 0 })
  })

  it('marks a case that crossed a restart of the same build as in transit', () => {
    const result = classifyDrift({
      samples: [
        sample('2026-11-30T07:32:04.000Z', identityA, 'before', 'case one'),
        sample('2026-11-30T07:32:36.000Z', identityARestarted, 'after', 'case one'),
      ],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result).toMatchObject({ drift: true, exitCode: EXIT_TEMPFAIL })
    expect(result.crossedCases).toEqual(['case one'])
  })

  it('separates failures on either side of a restart even when a later case saw it', () => {
    // The restart is at 07:32:30. A failure that ended at 07:32:15 predates it
    // and stays real; one that ended at 07:32:45 crossed it and is drifted,
    // even though the crossed case only sampled the new process at 07:33:00.
    const result = classifyDrift({
      results: collectResults(report([
        { title: 'early', status: 'failed', startTime: '2026-11-30T07:32:05.000Z', duration: 10_000 },
        { title: 'late', status: 'failed', startTime: '2026-11-30T07:32:35.000Z', duration: 10_000 },
      ])),
      samples: [
        sample('2026-11-30T07:32:00.000Z', identityA, 'before', 'case one'),
        sample('2026-11-30T07:33:00.000Z', identityARestarted, 'after', 'case one'),
      ],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result.realFailures.map(failure => failure.title)).toEqual(['early'])
    expect(result.driftedFailures.map(failure => failure.title)).toEqual(['late'])
    expect(result.exitCode).toBe(1)
  })

  it('does not excuse a failure that finished before a same-build restart', () => {
    const result = classifyDrift({
      results: collectResults(report([{ title: 'case one', status: 'failed', startTime: '2026-11-30T07:32:00.000Z', duration: 7_000 }])),
      samples: [
        sample('2026-11-30T07:32:04.000Z', identityA, 'before', 'case one'),
        sample('2026-11-30T07:32:36.000Z', identityARestarted, 'after', 'case one'),
      ],
      expected: { commit: commitA, instance: '', bootedAt: '' },
    })
    expect(result.drift).toBe(true)
    expect(result.realFailures).toHaveLength(1)
    expect(result.exitCode).toBe(1)
  })
})

describe('pairSamples', () => {
  it('pairs each before with the after of the same case, including a retry', () => {
    const pairs = pairSamples([
      sample('2026-11-30T07:10:00.000Z', identityA, 'before', 'case one'),
      sample('2026-11-30T07:10:05.000Z', identityA, 'after', 'case one'),
      sample('2026-11-30T07:10:10.000Z', identityA, 'before', 'case two'),
      sample('2026-11-30T07:10:15.000Z', identityA, 'after', 'case two'),
      sample('2026-11-30T07:10:20.000Z', identityA, 'before', 'case one'),
      sample('2026-11-30T07:10:25.000Z', identityA, 'after', 'case one'),
    ])
    expect(pairs).toHaveLength(3)
    expect(pairs.map(pair => pair.before.title)).toEqual(['case one', 'case two', 'case one'])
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
