import { describe, expect, it } from 'vitest'
import {
  EXIT_TEMPFAIL,
  collectSamples,
  decide,
  describeExpectation,
  describeIdentity,
  identityKey,
  matchesExpectation,
  parseArgs,
  readExpectedIdentity,
  readIdentity,
} from './check-deployed-version.mjs'

const commitA = 'a'.repeat(40)
const commitB = 'b'.repeat(40)

const identityA = { commit: commitA, version: 'v0.4.1', instance: 'container-a', bootedAt: '2026-11-30T07:00:00.000Z' }
const identityB = { commit: commitB, version: 'v0.4.1', instance: 'container-b', bootedAt: '2026-11-30T08:00:00.000Z' }
const restartedA = { ...identityA, instance: 'container-a2', bootedAt: '2026-11-30T09:00:00.000Z' }
// The same build answered by the other host behind the public name.
const otherHostA = { ...identityA, instance: 'host-b', bootedAt: '2026-11-29T21:00:00.000Z' }

function bodyOf(identity) {
  return { version: identity.version, gitCommit: identity.commit, instance: identity.instance, bootedAt: identity.bootedAt }
}

function responding(identity) {
  return async () => ({ ok: true, status: 200, json: async () => bodyOf(identity) })
}

/** A fetch that plays a script of identities, repeating the last one. */
function scripted(identities) {
  let index = 0
  return async () => {
    const identity = identities[Math.min(index, identities.length - 1)]
    index += 1
    return { ok: true, status: 200, json: async () => bodyOf(identity) }
  }
}

function fakeClock() {
  let clock = 0
  return {
    now: () => clock,
    sleep: async ms => { clock += ms },
  }
}

describe('parseArgs', () => {
  it('defaults to a single sample', () => {
    expect(parseArgs([])).toMatchObject({ stable: 1, intervalMs: 0, timeoutMs: 60_000, jsonPath: null, help: false })
  })

  it('accepts a stable window in seconds', () => {
    expect(parseArgs(['--stable', '3', '--interval', '5', '--timeout', '120', '--json', 'out.json']))
      .toMatchObject({ stable: 3, intervalMs: 5_000, timeoutMs: 120_000, jsonPath: 'out.json' })
  })

  it('rejects a window that cannot be sampled', () => {
    expect(() => parseArgs(['--stable', '0'])).toThrow('positive integer')
    expect(() => parseArgs(['--interval', '-1'])).toThrow('seconds >= 0')
    expect(() => parseArgs(['--timeout', '0'])).toThrow('seconds > 0')
    expect(() => parseArgs(['--stable'])).toThrow('needs a value')
    expect(() => parseArgs(['--bogus'])).toThrow('unknown argument')
  })
})

describe('readIdentity', () => {
  it('accepts a full identity', () => {
    expect(readIdentity(bodyOf(identityA))).toEqual(identityA)
  })

  it('defaults the fields a build cannot know yet', () => {
    expect(readIdentity({ version: 'v0.4.1', gitCommit: commitA }))
      .toEqual({ commit: commitA, version: 'v0.4.1', instance: '', bootedAt: '' })
  })

  it('rejects a body without a commit', () => {
    expect(readIdentity({ version: 'v0.4.1' })).toBeNull()
    expect(readIdentity({ gitCommit: 'main' })).toBeNull()
    expect(readIdentity(null)).toBeNull()
    expect(readIdentity('text')).toBeNull()
  })
})

describe('identityKey / describeIdentity', () => {
  it('separates two instances of the same commit', () => {
    expect(identityKey(identityA)).not.toBe(identityKey(restartedA))
    expect(identityKey(null)).toBe('')
  })

  it('names the instance so a rollout reads clearly', () => {
    expect(describeIdentity(identityA)).toBe('aaaaaaa on container-a (booted 2026-11-30T07:00:00.000Z)')
    expect(describeIdentity(null)).toBe('unknown')
  })

  it('describes an expectation by the fields it pins', () => {
    expect(describeExpectation({ commit: commitA, instance: '', bootedAt: '' })).toBe('aaaaaaa')
    expect(describeExpectation(identityA)).toContain('on container-a')
  })
})

describe('readExpectedIdentity', () => {
  it('reads a key', () => {
    expect(readExpectedIdentity(`${commitA}:container-a:2026-11-30T07:00:00.000Z`))
      .toEqual({ commit: commitA, version: '', instance: 'container-a', bootedAt: '2026-11-30T07:00:00.000Z' })
  })

  it('reads the JSON the preflight hands on', () => {
    expect(readExpectedIdentity(JSON.stringify(bodyOf(identityA)))).toEqual(identityA)
  })

  it('reads the build pin it printed for the next job', () => {
    const pin = { commit: commitA, version: 'v0.4.1', instance: '', bootedAt: '' }
    expect(readExpectedIdentity(JSON.stringify(pin))).toEqual(pin)
  })

  it('is absent when unset and invalid when malformed', () => {
    expect(readExpectedIdentity(undefined)).toBeNull()
    expect(readExpectedIdentity('main')).toBeNull()
    expect(readExpectedIdentity('{"commit":"main"}')).toBeNull()
    expect(readExpectedIdentity('{not json')).toBeNull()
  })
})

describe('matchesExpectation', () => {
  it('accepts any instance when only a commit is pinned', () => {
    expect(matchesExpectation(identityA, { commit: commitA, instance: '', bootedAt: '' })).toBe(true)
    expect(matchesExpectation(restartedA, { commit: commitA, instance: '', bootedAt: '' })).toBe(true)
  })

  it('rejects a restart of the same commit once the instance is pinned', () => {
    expect(matchesExpectation(restartedA, identityA)).toBe(false)
    expect(matchesExpectation(identityA, identityA)).toBe(true)
  })

  it('rejects a different commit', () => {
    expect(matchesExpectation(identityB, identityA)).toBe(false)
  })
})

describe('collectSamples', () => {
  it('stops as soon as the window agrees', async () => {
    const clock = fakeClock()
    const result = await collectSamples({
      baseUrl: 'https://example.test',
      count: 3,
      intervalMs: 5_000,
      timeoutMs: 120_000,
      fetchImpl: responding(identityA),
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(result.state).toBe('stable')
    expect(result.samples).toHaveLength(3)
    expect(result.streak).toBe(3)
  })

  it('settles when one build is answered by more than one host', async () => {
    const clock = fakeClock()
    const result = await collectSamples({
      baseUrl: 'https://example.test',
      count: 3,
      intervalMs: 5_000,
      timeoutMs: 120_000,
      fetchImpl: scripted([identityA, otherHostA, identityA, otherHostA]),
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(result.state).toBe('stable')
    expect(result.identity.commit).toBe(commitA)
  })

  it('keeps waiting through a rollout and settles on the replacement', async () => {
    const clock = fakeClock()
    const result = await collectSamples({
      baseUrl: 'https://example.test',
      count: 2,
      intervalMs: 5_000,
      timeoutMs: 120_000,
      fetchImpl: scripted([identityA, identityB, identityB]),
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(result.state).toBe('stable')
    expect(identityKey(result.identity)).toBe(identityKey(identityB))
  })

  it('reports unstable when the host keeps changing', async () => {
    const clock = fakeClock()
    const result = await collectSamples({
      baseUrl: 'https://example.test',
      count: 3,
      intervalMs: 5_000,
      timeoutMs: 20_000,
      fetchImpl: scripted([identityA, identityB, identityA, identityB]),
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(result.state).toBe('unstable')
    expect(result.identity).toBeNull()
  })

  it('reports unreachable when nothing answers', async () => {
    const clock = fakeClock()
    const result = await collectSamples({
      baseUrl: 'https://example.test',
      count: 2,
      intervalMs: 5_000,
      timeoutMs: 10_000,
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED') },
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(result.state).toBe('unreachable')
    expect(result.samples[0].error).toContain('ECONNREFUSED')
  })
})

describe('decide', () => {
  const stable = identity => ({ state: 'stable', samples: [], identity, streak: 1 })

  it('passes a matching identity', () => {
    expect(decide({ result: stable(identityA), expected: identityA, requireMatch: true }))
      .toMatchObject({ exitCode: 0, drift: false })
  })

  it('accepts any instance of a commit-only expectation', () => {
    expect(decide({ result: stable(restartedA), expected: { commit: commitA, instance: '', bootedAt: '' }, requireMatch: true }))
      .toMatchObject({ exitCode: 0, drift: false })
  })

  it('treats a replacement as in transit when the run is pinned', () => {
    const decision = decide({ result: stable(identityB), expected: identityA, requireMatch: true })
    expect(decision).toMatchObject({ exitCode: EXIT_TEMPFAIL, drift: true })
    expect(decision.reason).toContain('Refusing to run tests')
  })

  it('only notices a lagging host when the run is not pinned', () => {
    const decision = decide({ result: stable(identityB), expected: identityA, requireMatch: false })
    expect(decision).toMatchObject({ exitCode: 0, drift: false })
    expect(decision.notice).toContain('pinned to the deployed identity')
  })

  it('reports an unstable host as in transit', () => {
    expect(decide({ result: { state: 'unstable', samples: [], identity: null, streak: 1 }, expected: identityA, requireMatch: true }))
      .toMatchObject({ exitCode: EXIT_TEMPFAIL, drift: true })
  })

  it('fails when the host never answers', () => {
    expect(decide({ result: { state: 'unreachable', samples: [], identity: null, streak: 0 }, expected: null, requireMatch: false }))
      .toMatchObject({ exitCode: 1, drift: false })
  })

  it('passes a stable host with no expectation', () => {
    expect(decide({ result: stable(identityA), expected: null, requireMatch: false }))
      .toMatchObject({ exitCode: 0, drift: false })
  })
})
