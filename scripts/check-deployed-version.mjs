#!/usr/bin/env node

// Resolve the build identity of a deployed ConfigIQ instance.
//
// The e2e workflows read /api/version before running any case, then check out
// that commit so the specs and the deployment are the same code. Without this,
// a release host that lags main fails every case with assertions about fields
// the deployed build does not send yet.
//
// A host that follows main is replaced by `podman auto-update` without
// warning, and the replacement drops the streams and catalog responses the
// live cases depend on. The public name can also resolve to more than one host
// serving the same build, so the value a run pins is the **build**, not a
// process: the commit and version. The process answering is reported too
// (`instance`, `bootedAt`), and the live suite samples it per case to notice a
// restart that interrupts a case; but a run is not invalid merely because two
// hosts answered for the same commit.
//
// The sampler takes a short stable window of the build:
//
//   --stable 3 --interval 5 --timeout 300
//
// every five seconds until three consecutive answers report the same commit,
// and gives up after five minutes — long enough to wait out a rollout. A host
// that keeps changing build under the sampler exits 75 (EX_TEMPFAIL) so the
// workflow can treat the run as in transit instead of blaming the code under
// test.
//
// Outputs (for GITHUB_OUTPUT): commit, version, instance, bootedAt, identity,
// identityJson, buildJson, stable, drift.
// Exits 1 when the deployment does not report a usable build, and 75 when a
// required build never held still or was replaced before the run started.

import { appendFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const EXIT_TEMPFAIL = 75
export const DEFAULT_STABLE = 1
export const DEFAULT_INTERVAL_MS = 0
export const DEFAULT_TIMEOUT_MS = 60_000
const READ_TIMEOUT_MS = 15_000

const USAGE = `Usage: node scripts/check-deployed-version.mjs [options]

Reads /api/version and pins the deployed build.

Options:
  --stable <n>      consecutive identical identities required (default ${DEFAULT_STABLE})
  --interval <s>    seconds between samples (default ${DEFAULT_INTERVAL_MS / 1000})
  --timeout <s>     give up waiting for a stable identity (default ${DEFAULT_TIMEOUT_MS / 1000})
  --json <path>     write every sample and the decision to a JSON file
  -h, --help        show this help

Environment:
  PLAYWRIGHT_BASE_URL    host to read (required)
  EXPECTED_COMMIT        commit the pinned run expects
  EXPECTED_IDENTITY     a build or a process, as commit|instance|bootedAt or JSON
                        (takes precedence over EXPECTED_COMMIT)
  REQUIRE_MATCH         '1' turns a replacement into EXIT_TEMPFAIL instead of a notice
`

function fail(message, code = 2) {
  console.error(message)
  process.exit(code)
}

/** Parse the CLI arguments into the sampler options. Throws on a bad value. */
export function parseArgs(argv) {
  const options = {
    stable: DEFAULT_STABLE,
    intervalMs: DEFAULT_INTERVAL_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    jsonPath: null,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined) throw new Error(`${flag} needs a value`)
      index += 1
      return next
    }
    switch (flag) {
      case '--stable': {
        const parsed = Number(value())
        if (!Number.isInteger(parsed) || parsed < 1) throw new Error('--stable needs a positive integer')
        options.stable = parsed
        break
      }
      case '--interval': {
        const parsed = Number(value())
        if (!Number.isFinite(parsed) || parsed < 0) throw new Error('--interval needs seconds >= 0')
        options.intervalMs = Math.round(parsed * 1000)
        break
      }
      case '--timeout': {
        const parsed = Number(value())
        if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('--timeout needs seconds > 0')
        options.timeoutMs = Math.round(parsed * 1000)
        break
      }
      case '--json':
        options.jsonPath = value()
        break
      case '-h':
      case '--help':
        options.help = true
        break
      default:
        throw new Error(`unknown argument: ${flag}`)
    }
  }
  return options
}

/** The identity fields of a /api/version body, or null when it is unusable. */
export function readIdentity(body) {
  if (body == null || typeof body !== 'object') return null
  const commit = typeof body.gitCommit === 'string' ? body.gitCommit : ''
  if (!/^[0-9a-f]{40}$/.test(commit)) return null
  return {
    commit,
    version: typeof body.version === 'string' ? body.version : 'unknown',
    instance: typeof body.instance === 'string' ? body.instance : '',
    bootedAt: typeof body.bootedAt === 'string' ? body.bootedAt : '',
  }
}

/**
 * The identity as one comparable string.
 *
 * The commit alone is not enough: a restart of the same build replaces the
 * process and drops in-flight requests, so it counts as a replacement too.
 * `|` is the separator because an ISO boot time contains colons.
 */
export function identityKey(identity) {
  if (!identity) return ''
  return `${identity.commit}|${identity.instance}|${identity.bootedAt}`
}

export function describeIdentity(identity) {
  if (!identity) return 'unknown'
  const short = identity.commit.substring(0, 7)
  const instance = identity.instance || 'unknown'
  const booted = identity.bootedAt || 'unknown boot time'
  return `${short} on ${instance} (booted ${booted})`
}

/**
 * Whether `identity` is the deployment `expected` names.
 *
 * An expectation that only carries a commit still matches any instance of that
 * commit: robustness is the older contract the preflight already had. When the
 * expectation carries an instance and boot time, all three fields must match,
 * which is what catches a restart of the same build.
 */
export function matchesExpectation(identity, expected) {
  if (!identity || !expected) return false
  if (identity.commit !== expected.commit) return false
  if (expected.instance && identity.instance !== expected.instance) return false
  if (expected.bootedAt && identity.bootedAt !== expected.bootedAt) return false
  return true
}

/** Describe an expectation, naming only the fields it actually pins. */
export function describeExpectation(expected) {
  if (!expected) return 'unknown'
  const short = expected.commit.substring(0, 7)
  if (!expected.instance) return short
  const booted = expected.bootedAt ? ` (booted ${expected.bootedAt})` : ''
  return `${short} on ${expected.instance}${booted}`
}

/**
 * Parse EXPECTED_IDENTITY, a key or a JSON object. Returns null when absent.
 *
 * Keys use `|` between fields because an ISO boot time contains colons. A
 * colon-separated key is still read, splitting only at its first two colons.
 */
export function readExpectedIdentity(raw) {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      // Accept both the API body (`gitCommit`) and the pin this script prints
      // (`commit`), so an identity round-trips through GITHUB_OUTPUT.
      return readIdentity({ ...parsed, gitCommit: parsed.gitCommit ?? parsed.commit })
    } catch {
      return null
    }
  }
  const parts = trimmed.includes('|')
    ? trimmed.split('|')
    : splitColonKey(trimmed)
  const [commit, instance = '', bootedAt = ''] = parts
  if (!/^[0-9a-f]{40}$/.test(commit)) return null
  return { commit, version: '', instance, bootedAt }
}

function splitColonKey(trimmed) {
  const firstColon = trimmed.indexOf(':')
  if (firstColon === -1) return [trimmed]
  const commit = trimmed.slice(0, firstColon)
  const rest = trimmed.slice(firstColon + 1)
  const secondColon = rest.indexOf(':')
  if (secondColon === -1) return [commit, rest]
  return [commit, rest.slice(0, secondColon), rest.slice(secondColon + 1)]
}

async function takeSample({ baseUrl, fetchImpl, readTimeoutMs }) {
  const at = new Date().toISOString()
  try {
    const response = await fetchImpl(`${baseUrl}/api/version`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(readTimeoutMs),
    })
    if (!response.ok) {
      return { at, ok: false, error: `HTTP ${response.status}` }
    }
    const body = await response.json().catch(() => null)
    const identity = readIdentity(body)
    if (!identity) {
      return { at, ok: false, error: 'the body does not report a valid git commit' }
    }
    return { at, ok: true, identity }
  } catch (error) {
    return { at, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Sample until `count` consecutive answers report the same commit.
 *
 * The streak is on the build, not the process: a name that resolves to more
 * than one host of the same build is healthy, while a rollout temporarily
 * serves two commits. A failed read breaks the streak, because a rollout that
 * briefly refuses connections is exactly the case this is here to notice.
 */
export async function collectSamples({
  baseUrl,
  count = DEFAULT_STABLE,
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  readTimeoutMs = READ_TIMEOUT_MS,
  now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)),
}) {
  const samples = []
  const deadline = now() + timeoutMs
  let streak = []

  for (;;) {
    const sample = await takeSample({ baseUrl, fetchImpl, readTimeoutMs })
    samples.push(sample)

    if (sample.ok) {
      streak = streak.length > 0 && streak[streak.length - 1].identity.commit === sample.identity.commit
        ? [...streak, sample]
        : [sample]
    } else {
      streak = []
    }

    if (streak.length >= count) {
      return { state: 'stable', samples, identity: sample.identity, streak: streak.length }
    }

    const remaining = deadline - now()
    if (remaining <= 0) break
    if (intervalMs > 0) await sleep(Math.min(intervalMs, remaining))
  }

  const usable = samples.filter(sample => sample.ok)
  if (usable.length === 0) {
    return { state: 'unreachable', samples, identity: null, streak: 0 }
  }
  return { state: 'unstable', samples, identity: null, streak: streak.length }
}

/**
 * Turn the sampler result into an exit code and a reason.
 *
 * `stable` means the host is serving one build. When `expected` is set, a
 * different build is a replaced deployment: the pinned run can no longer
 * describe what it is testing. With REQUIRE_MATCH that is EX_TEMPFAIL so the
 * workflow can abort in transit; without it, it is a notice, which is how the
 * preflight reports that the host lags the triggering ref.
 */
export function decide({ result, expected, requireMatch }) {
  if (result.state === 'unreachable') {
    const lastError = result.samples.at(-1)?.error ?? 'no usable /api/version response'
    return { exitCode: 1, drift: false, reason: `Could not read /api/version: ${lastError}` }
  }

  if (result.state === 'unstable') {
    const seen = [...new Set(result.samples.filter(s => s.ok).map(s => identityKey(s.identity)))]
    const detail = seen.length > 1 ? `${seen.length} different builds` : 'no stable answer'
    return {
      exitCode: EXIT_TEMPFAIL,
      drift: true,
      reason: `The deployment did not hold still while sampling (${detail}).`,
    }
  }

  const identity = result.identity
  if (!expected) {
    return { exitCode: 0, drift: false, reason: '' }
  }

  if (!matchesExpectation(identity, expected)) {
    const message = `The deployment is serving ${describeIdentity(identity)}, not ${describeExpectation(expected)}`
    if (requireMatch) {
      return { exitCode: EXIT_TEMPFAIL, drift: true, reason: `${message}. Refusing to run tests against a different deployment.` }
    }
    return { exitCode: 0, drift: false, notice: `${message}. This run is pinned to the deployed identity.` }
  }

  return { exitCode: 0, drift: false, reason: '' }
}

function buildPin(identity) {
  if (!identity) return null
  // The pin names the build only. A name that resolves to more than one host
  // serves the same commit from each, and a run must accept any of them.
  return { commit: identity.commit, version: identity.version, instance: '', bootedAt: '' }
}

function writeOutputs({ identity, stable, drift }) {
  if (!process.env.GITHUB_OUTPUT) return
  const pin = buildPin(identity)
  const lines = [
    `commit=${identity?.commit ?? ''}`,
    `version=${identity?.version ?? 'unknown'}`,
    `instance=${identity?.instance ?? ''}`,
    `bootedAt=${identity?.bootedAt ?? ''}`,
    `identity=${identity ? identityKey(identity) : ''}`,
    `identityJson=${identity ? JSON.stringify(identity) : ''}`,
    `buildJson=${pin ? JSON.stringify(pin) : ''}`,
    `stable=${stable ? 'true' : 'false'}`,
    `drift=${drift ? 'true' : 'false'}`,
  ]
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

function describeState(state, decision) {
  if (state === 'unreachable') return '- State: **unreachable** — no sample got an answer'
  if (decision.drift) return '- State: **in transit** — the deployment moved while sampling'
  return '- State: stable'
}

function writeSummary({ baseUrl, identity, samples, state, decision }) {
  if (!process.env.GITHUB_STEP_SUMMARY) return
  const rows = samples
    .slice(-10)
    .map(sample => `| ${sample.at} | ${sample.ok ? describeIdentity(sample.identity) : sample.error} |`)
  const lines = [
    '### Deployed build',
    '',
    `- Host: ${baseUrl}`,
    `- Version: ${identity?.version ?? 'unknown'}`,
    `- Commit: ${identity?.commit?.substring(0, 7) ?? 'unknown'}`,
    `- Instance: ${identity?.instance ?? 'unknown'}`,
    `- Booted at: ${identity?.bootedAt ?? 'unknown'}`,
    describeState(state, decision),
    '',
    '| Sampled at | Identity |',
    '| --- | --- |',
    ...rows,
    '',
  ]
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`)
    return
  }

  if (options.help) {
    console.log(USAGE)
    return
  }

  const baseUrl = (process.env.PLAYWRIGHT_BASE_URL ?? '').replace(/\/+$/, '')
  if (!baseUrl) fail('PLAYWRIGHT_BASE_URL is required (for example https://configiq.dev)')

  const expectedIdentity = readExpectedIdentity(process.env.EXPECTED_IDENTITY)
  const expectedCommit = process.env.EXPECTED_COMMIT ?? ''
  if (process.env.EXPECTED_IDENTITY && !expectedIdentity) {
    fail('EXPECTED_IDENTITY is not a commit|instance|bootedAt key or a JSON identity')
  }
  const expected = expectedIdentity
    ?? (/^[0-9a-f]{40}$/.test(expectedCommit) ? { commit: expectedCommit, version: '', instance: '', bootedAt: '' } : null)
  const requireMatch = process.env.REQUIRE_MATCH === '1'

  const result = await collectSamples({
    baseUrl,
    count: options.stable,
    intervalMs: options.intervalMs,
    timeoutMs: options.timeoutMs,
  })

  const decision = decide({ result, expected, requireMatch })

  const identity = result.identity ?? result.samples.filter(sample => sample.ok).at(-1)?.identity ?? null
  if (identity) console.log(`Deployed ${baseUrl}: ${identity.version} (${describeIdentity(identity)})`)

  if (decision.notice) console.log(`::notice::${decision.notice}`)
  if (decision.reason) console.error(`${decision.reason}${decision.drift ? ' Reporting the run as in transit.' : ''}`)

  writeOutputs({ identity, stable: result.state === 'stable', drift: decision.drift })
  writeSummary({ baseUrl, identity, samples: result.samples, state: result.state, decision })

  if (options.jsonPath) {
    writeFileSync(resolve(options.jsonPath), JSON.stringify({
      baseUrl,
      expected,
      state: result.state,
      drift: decision.drift,
      reason: decision.reason,
      samples: result.samples,
    }, null, 2))
  }

  if (decision.exitCode !== 0) process.exit(decision.exitCode)
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  await main()
}
