#!/usr/bin/env node

// Decide whether a live e2e shard failed because of the code under test or
// because the deployment moved while it ran.
//
// The suite samples /api/version before and after every case (see
// e2e/live-build.ts). This script joins those samples with the Playwright JSON
// report:
//
//   - a commit that changes during the run means a rollout, so the run
//     describes no single build;
//   - a case whose after sample came from a process that started during the
//     case ran across a restart, even when the commit did not change;
//   - a failure that completed before the first change is still a real failure
//     and stays red, even when the deployment moved afterwards;
//   - a run that passed while the deployment moved is also in transit, because
//     it did not verify one build either.
//
// Two processes answering for the same commit are not drift: the public name
// can resolve to more than one host of the same build, and consecutive requests
// may land on either host. The commit is the pin. A process is only evidence of
// a restart when it started while the case was running, which is what separates
// "the load balancer moved me" from "a replacement interrupted me".
//
// Exit codes: 0 stable, 1 a real failure, 75 in transit (EX_TEMPFAIL).
// The workflow turns 75 into an aborted run and a fresh dispatch instead of a
// red check, so a busy main branch cannot masquerade as a broken product.

import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const EXIT_TEMPFAIL = 75
export const DEFAULT_GRACE_MS = 5_000

const FAILURE_STATUSES = new Set(['failed', 'timedOut', 'interrupted'])

const USAGE = `Usage: node scripts/classify-e2e-drift.mjs [options]

Options:
  --report <path>     Playwright JSON report
  --samples <dir>     directory holding deploy-samples-*.jsonl
  --expected <id>     expected build, as commit|instance|bootedAt or JSON
  --grace <s>         seconds a failure may predate the first replacement (default 5)
  --json <path>       write the classification to a JSON file
  --merge <dir>       merge deploy-drift.json files instead of reading a report
  -h, --help          show this help
`

function fail(message, code = 2) {
  console.error(message)
  process.exit(code)
}

export function parseArgs(argv) {
  const options = { report: null, samples: null, expected: null, graceMs: DEFAULT_GRACE_MS, jsonPath: null, merge: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined) throw new Error(`${flag} needs a value`)
      index += 1
      return next
    }
    switch (flag) {
      case '--report': options.report = value(); break
      case '--samples': options.samples = value(); break
      case '--expected': options.expected = value(); break
      case '--json': options.jsonPath = value(); break
      case '--merge': options.merge = value(); break
      case '--grace': {
        const parsed = Number(value())
        if (!Number.isFinite(parsed) || parsed < 0) throw new Error('--grace needs seconds >= 0')
        options.graceMs = Math.round(parsed * 1000)
        break
      }
      case '-h':
      case '--help': options.help = true; break
      default: throw new Error(`unknown argument: ${flag}`)
    }
  }
  return options
}

export function identityKey(identity) {
  if (!identity) return ''
  return `${identity.commit}|${identity.instance ?? ''}|${identity.bootedAt ?? ''}`
}

export function describeIdentity(identity) {
  if (!identity) return 'unknown'
  return `${identity.commit.substring(0, 7)} on ${identity.instance || 'unknown'} (booted ${identity.bootedAt || 'unknown'})`
}

/** Parse the expected identity as a JSON object or a key. Null when absent. */
export function readExpectedIdentity(raw) {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      // The pin names the field `commit`; an API body names it `gitCommit`.
      const commit = parsed.commit ?? parsed.gitCommit
      if (typeof commit !== 'string') return null
      return {
        commit,
        instance: typeof parsed.instance === 'string' ? parsed.instance : '',
        bootedAt: typeof parsed.bootedAt === 'string' ? parsed.bootedAt : '',
      }
    } catch {
      return null
    }
  }
  const [commit, instance = '', bootedAt = ''] = trimmed.includes('|') ? trimmed.split('|') : splitColonKey(trimmed)
  if (!/^[0-9a-f]{40}$/.test(commit)) return null
  return { commit, instance, bootedAt }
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

/**
 * Flatten a Playwright JSON report into the attempts that describe the outcome.
 *
 * Playwright reruns a failed case once in CI, and the test's outcome is its
 * final attempt. Keeping an earlier failed attempt would report a case that
 * passed on retry as a real failure, so attempts for a case whose last one
 * passed are dropped. A case whose last attempt still failed keeps every
 * attempt, so the timing split can still see when it broke.
 */
export function collectResults(report) {
  const attempts = new Map()
  const visit = suite => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const key = `${spec.file ?? suite.file ?? ''}\u0000${spec.title}\u0000${test.projectName ?? ''}`
        const entries = attempts.get(key) ?? []
        for (const result of test.results ?? []) {
          entries.push({
            title: spec.title,
            file: spec.file ?? suite.file ?? '',
            status: result.status,
            startTime: result.startTime,
            duration: result.duration ?? 0,
            retry: result.retry ?? 0,
          })
        }
        attempts.set(key, entries)
      }
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  for (const suite of report.suites ?? []) visit(suite)
  return [...attempts.values()].flatMap(entries => {
    const last = entries.at(-1)
    return last && FAILURE_STATUSES.has(last.status) ? entries : []
  })
}

/** Read every deploy-samples-*.jsonl file in a directory. */
export function readSamples(directory) {
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  const samples = []
  for (const name of names) {
    if (!name.startsWith('deploy-samples-') || !name.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(directory, name), 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        samples.push(JSON.parse(line))
      } catch {
        // A worker killed mid-write leaves a partial line; ignore it.
      }
    }
  }
  return samples.sort((left, right) => left.at.localeCompare(right.at))
}

/**
 * Pair each `before` sample with the `after` sample of the same case.
 *
 * A worker writes its samples in order, so the most recent unmatched `before`
 * for a title is the one a following `after` belongs to. A retry simply starts
 * a new pair.
 */
export function pairSamples(samples) {
  const pairs = []
  const pending = new Map()
  for (const sample of samples) {
    if (sample.phase === 'before') {
      pending.set(sample.title, sample)
    } else if (sample.phase === 'after') {
      const before = pending.get(sample.title)
      if (before) {
        pairs.push({ before, after: sample })
        pending.delete(sample.title)
      }
    }
  }
  return pairs
}

/**
 * Whether the process that answered after a case started while it was running.
 *
 * A host behind the load balancer has been up for a while; only a replacement
 * has a start time inside the case's window. The upper bound rejects a host
 * whose clock runs ahead of the runner's.
 */
function startedDuring({ before, after }) {
  const started = Date.parse(after.identity.bootedAt)
  return Number.isFinite(started)
    && started > Date.parse(before.at)
    && started <= Date.parse(after.at)
}

/**
 * Classify a run.
 *
 * `samples` are the fixture's before/after records, `results` are the Playwright
 * attempts. With no expected identity, the first sampled build is the baseline:
 * a local run has no preflight to hand it a pin. The pinned value is the build,
 * so two hosts of one commit are not a change, while a commit change or a case
 * that spans a process started mid-case is.
 */
export function classifyDrift({ results = [], samples = [], expected = null, graceMs = DEFAULT_GRACE_MS }) {
  const withIdentity = samples.filter(sample => sample.identity)
  const baselineCommit = expected?.commit
    ?? withIdentity[0]?.identity.commit
    ?? ''
  const baseline = withIdentity.find(sample => sample.identity.commit === baselineCommit)?.identity
    ?? expected
    ?? null

  // The pinned value is the build. A different commit is a rollout; the same
  // commit on another host is the same build and stays valid.
  const replaced = withIdentity.filter(sample => sample.identity.commit !== baselineCommit)
  const unanswered = samples.filter(sample => !sample.identity)
  const crossed = pairSamples(samples).filter(({ before, after }) =>
    before.identity && after.identity
    && before.identity.commit === baselineCommit
    && after.identity.commit === baselineCommit
    && identityKey(before.identity) !== identityKey(after.identity)
    && startedDuring({ before, after }))

  // An unanswered /api/version is only evidence of a move when the run could
  // otherwise read it. A host that never answers is an outage, not a rollout,
  // and stays a failure.
  const changed = [
    ...replaced.map(sample => sample.at),
    // A restart happened when the process started, not when a later case
    // happened to observe it: a failure that ended before the restart is real.
    ...crossed.map(pair => pair.after.identity.bootedAt),
    ...(withIdentity.length > 0 ? unanswered.map(sample => sample.at) : []),
  ].sort()
  const drift = changed.length > 0
  const firstDriftAt = changed[0] ?? null
  const firstDriftMs = firstDriftAt ? Date.parse(firstDriftAt) : null

  const failures = results.filter(result => FAILURE_STATUSES.has(result.status))
  const realFailures = []
  const driftedFailures = []
  for (const failure of failures) {
    const startedAt = Date.parse(failure.startTime)
    const endedAt = startedAt + failure.duration
    if (firstDriftMs !== null && endedAt <= firstDriftMs - graceMs) realFailures.push(failure)
    else if (drift) driftedFailures.push(failure)
    else realFailures.push(failure)
  }

  const exitCode = realFailures.length > 0 ? 1 : drift ? EXIT_TEMPFAIL : 0
  const observed = [...new Set(withIdentity.map(sample => identityKey(sample.identity)))]

  return {
    drift,
    baseline,
    observed,
    firstDriftAt,
    crossedCases: crossed.map(pair => pair.before.title),
    exitCode,
    samples: samples.length,
    failures: failures.length,
    realFailures: realFailures.map(summarizeFailure),
    driftedFailures: driftedFailures.map(summarizeFailure),
  }
}

function summarizeFailure(result) {
  return { title: result.title, file: result.file, status: result.status, retry: result.retry, startTime: result.startTime }
}

/** OR several shard reports into the run-level decision. */
export function mergeDriftReports(reports) {
  const merged = {
    drift: reports.some(report => report.drift === true),
    shards: reports.length,
    shardsInTransit: reports.filter(report => report.drift === true).length,
    firstDriftAt: reports.map(report => report.firstDriftAt).filter(Boolean).sort()[0] ?? null,
    crossedCases: reports.flatMap(report => report.crossedCases ?? []),
    realFailures: reports.flatMap(report => report.realFailures ?? []),
    driftedFailures: reports.flatMap(report => report.driftedFailures ?? []),
  }
  const exitCode = merged.realFailures.length > 0 ? 1 : merged.drift ? EXIT_TEMPFAIL : 0
  return { ...merged, exitCode }
}

function writeSummary(classification) {
  if (!process.env.GITHUB_STEP_SUMMARY) return
  const lines = ['### Deployment drift', '']
  if (!classification.drift) {
    lines.push('- State: stable — every case ran against one build.')
  } else {
    lines.push(`- State: **in transit** — the deployment changed at ${classification.firstDriftAt}.`)
    lines.push(`- Expected: ${describeIdentity(classification.baseline)}`)
    lines.push(`- Observed: ${classification.observed.map(key => describeIdentity(parseKey(key))).join(', ')}`)
    if ((classification.crossedCases ?? []).length > 0) {
      lines.push(`- Cases that crossed a process change: ${classification.crossedCases.join(', ')}`)
    }
    if (classification.realFailures.length > 0) {
      lines.push(`- Failures that completed before the change: ${classification.realFailures.length}`)
    }
  }
  lines.push('')
  if (classification.realFailures.length > 0) {
    lines.push('| Failure that predates the move | File |')
    lines.push('| --- | --- |')
    for (const failure of classification.realFailures) lines.push(`| ${failure.title} | ${failure.file} |`)
    lines.push('')
  }
  console.log(lines.join('\n'))
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, { flag: 'a' })
}

function parseKey(key) {
  const [commit, instance, bootedAt] = key.split('|')
  return { commit, instance, bootedAt }
}

function writeOutputs({ drift, exitCode, realFailures }) {
  if (!process.env.GITHUB_OUTPUT) return
  const lines = [
    `drift=${drift ? 'true' : 'false'}`,
    `exitCode=${exitCode}`,
    `realFailures=${Array.isArray(realFailures) ? realFailures.length : 0}`,
  ]
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

/** Find every deploy-drift.json under a downloaded-artifact directory. */
export function findDriftReports(directory) {
  const found = []
  const visit = current => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.name === 'deploy-drift.json') found.push(path)
    }
  }
  visit(directory)
  return found.sort()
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

  if (options.merge) {
    const reports = findDriftReports(resolve(options.merge)).flatMap(path => {
      try {
        return [JSON.parse(readFileSync(path, 'utf8'))]
      } catch {
        return []
      }
    })
    if (reports.length === 0) {
      console.log('No drift reports were uploaded; nothing to merge.')
      return
    }
    const merged = mergeDriftReports(reports)
    console.log(JSON.stringify(merged, null, 2))
    writeOutputs(merged)
    if (merged.drift) {
      console.error(`The development deployment was replaced during ${merged.shardsInTransit} of ${merged.shards} shards. Reporting the run as in transit.`)
    }
    if (options.jsonPath) writeFileSync(resolve(options.jsonPath), JSON.stringify(merged, null, 2))
    if (merged.exitCode !== 0) process.exit(merged.exitCode)
    return
  }

  if (!options.report) fail(`--report is required\n\n${USAGE}`)
  if (!options.samples) fail(`--samples is required\n\n${USAGE}`)

  let report
  try {
    report = JSON.parse(readFileSync(resolve(options.report), 'utf8'))
  } catch (error) {
    fail(`Could not read the Playwright report at ${options.report}: ${error instanceof Error ? error.message : String(error)}`, 1)
    return
  }

  const classification = classifyDrift({
    results: collectResults(report),
    samples: readSamples(resolve(options.samples)),
    expected: readExpectedIdentity(options.expected ?? process.env.PLAYWRIGHT_DEPLOYED_IDENTITY ?? null),
    graceMs: options.graceMs,
  })

  writeSummary(classification)
  writeOutputs(classification)
  if (options.jsonPath) writeFileSync(resolve(options.jsonPath), JSON.stringify(classification, null, 2))

  if (classification.drift) {
    console.error(`The deployment changed at ${classification.firstDriftAt}: expected ${describeIdentity(classification.baseline)}, saw ${classification.observed.length} identities.`)
  }
  if (classification.realFailures.length > 0) {
    console.error(`${classification.realFailures.length} failure(s) completed before the deployment moved and are real.`)
  }
  if (classification.exitCode !== 0) process.exit(classification.exitCode)
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  await main()
}
