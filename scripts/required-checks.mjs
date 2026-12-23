#!/usr/bin/env node

// Keep `main`'s required status checks in step with the jobs that gate a merge.
//
// Required status checks are a repository setting: they live in GitHub, not in
// this tree. Nothing in a pull request can review them, and nothing fails when
// a job is renamed while the setting still names the old check. The failure
// mode that matters is quieter: a job can run on every pull request, be green,
// and still be ignored by branch protection because the setting never listed
// it. The `aisimulators API — arm64 image` job ran that way — the only job that
// builds the non-amd64 image, advisory until someone read the setting.
//
// REQUIRED_CHECKS below is the record. `node scripts/required-checks.mjs`
// compares it with the repository and exits 1 on drift; `--apply` writes it.
// The paired test resolves every context that comes from a workflow against the
// job names in .github/workflows/, so renaming a job fails the suite until the
// list names the new one.
//
// Reading protection needs admin on the repository and a workflow's
// GITHUB_TOKEN does not have it, so this is a maintainer command, not a CI
// gate. Run it after renaming a job or adding one that has to block a merge.

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const WORKFLOW_DIR = resolve(REPO_ROOT, '.github', 'workflows')

/** Checks that do not come from a job in `.github/workflows/`, with why. */
export const EXTERNAL_CHECKS = {
  DCO: 'reported by the DCO GitHub App, not by a workflow job',
}

/**
 * The checks a pull request has to pass before `main` merges it.
 *
 * Every workflow context here has to name a job, so a rename shows up as a
 * failing test rather than as a check that quietly stops being required. The
 * order is the order the guide lists them; comparison is by name, not index.
 */
export const REQUIRED_CHECKS = [
  'Frontend — test, type-check, lint, and build',
  'Plugin bundle — arm64 image',
  'aisimulators API — lint and test',
  'aisimulators API — arm64 image',
  'aicostings API — lint and test',
  'aimanifests API — lint and test',
  'aimanifests API — image',
  ...Object.keys(EXTERNAL_CHECKS),
]

/** Strip the quoting YAML allows around a scalar. */
function unquote(value) {
  const trimmed = value.trim()
  const quoted = /^(['"])(.*)\1$/.exec(trimmed)
  return quoted === null ? trimmed : quoted[2]
}

/**
 * Drop a trailing `# comment` from a scalar's value.
 *
 * YAML only starts a comment at a `#` that begins the line or follows
 * whitespace, and a quote only starts a quoted scalar as the value's first
 * character — an apostrophe in a plain scalar is text. So `tag#2`,
 * `"deps #2"`, and `Don't break` keep their hashes and apostrophes while
 * `Don't break # note` loses the note. Reading the note as part of the name
 * would compare a check that does not exist.
 */
function stripComment(value) {
  let quote = null
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (quote !== null) {
      if (quote === '"' && character === '\\') index += 1
      else if (character === quote) {
        // A single-quoted scalar escapes its quote by doubling it.
        if (quote === "'" && value[index + 1] === "'") index += 1
        else quote = null
      }
      continue
    }
    if (index === 0 && (character === '"' || character === "'")) quote = character
    else if (character === '#' && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index)
    }
  }
  return value
}

/** The scalar after `name:`, without quotes or a trailing comment. */
function scalar(value) {
  return unquote(stripComment(value))
}

/**
 * The `jobs.<id>.name` values of a workflow, which is what GitHub reports as
 * the check context. Step names live deeper and the workflow's own `name:` is
 * above `jobs:`, so both are ignored.
 */
export function jobNames(text) {
  const names = []
  let inJobs = false
  let jobIndent = null

  for (const line of text.split(/\r?\n/)) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true
      jobIndent = null
      continue
    }
    if (!inJobs) continue

    const body = line.trimStart()
    if (body === '' || body.startsWith('#')) continue
    // A key back at column zero ends the block.
    if (body === line) {
      inJobs = false
      continue
    }

    const indent = line.length - body.length
    if (jobIndent === null) {
      if (/^[A-Za-z0-9_-]+:\s*$/.test(body)) jobIndent = indent
      continue
    }
    if (indent !== jobIndent + 2) continue

    const match = /^name:\s*(.+?)\s*$/.exec(body)
    if (match !== null) names.push(scalar(match[1]))
  }

  return names
}

/** Every job name in every workflow file, in file order. */
export function workflowJobNames(dir = WORKFLOW_DIR) {
  return readdirSync(dir)
    .filter(entry => entry.endsWith('.yml') || entry.endsWith('.yaml'))
    .flatMap(entry => jobNames(readFileSync(resolve(dir, entry), 'utf8')))
}

/** Contexts that name a workflow job: the ones a rename can strand. */
export function jobContexts(checks = REQUIRED_CHECKS) {
  return checks.filter(check => !(check in EXTERNAL_CHECKS))
}

/**
 * What the repository has to change to match REQUIRED_CHECKS. `extra` is a
 * context the setting requires that this list does not — typically the old name
 * of a renamed job, which branch protection would keep waiting on while the job
 * reports under its new name.
 */
export function compare(current, expected = REQUIRED_CHECKS) {
  const now = new Set(current.map(entry => entry.context ?? entry))
  const wanted = new Set(expected)
  return {
    missing: [...wanted].filter(check => !now.has(check)).sort(),
    extra: [...now].filter(check => !wanted.has(check)).sort(),
    inSync: now.size === wanted.size && [...wanted].every(check => now.has(check)),
  }
}

const API = 'repos/{repo}/branches/{branch}/protection/required_status_checks'

function gh(args) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    // execFileSync's own message is the exit status; gh's says what GitHub said.
    const stderr = error.stderr?.trim()
    throw new Error(stderr === undefined || stderr === '' ? error.message : stderr)
  }
}

function readProtection({ repo, branch }) {
  const url = API.replace('{repo}', repo).replace('{branch}', branch)
  return JSON.parse(gh(['api', url]))
}

/**
 * Add or remove contexts one set at a time.
 *
 * The contexts sub-resource is what a maintainer's token can write here, and it
 * changes only the checks' names: each context keeps the app bound to it and
 * `strict` is left alone. The bulk PUT rewrites the whole setting, so it would
 * also drop app bindings it did not repeat.
 */
function writeContexts(method, { repo, branch }, contexts) {
  const base = `${API.replace('{repo}', repo).replace('{branch}', branch)}/contexts`
  const fields = contexts.flatMap(context => ['-f', `contexts[]=${context}`])
  return gh(['api', '--method', method, base, ...fields])
}

function parseArgs(argv) {
  const options = { apply: false, repo: 'redhat-performance/configiq', branch: 'main' }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--apply') options.apply = true
    else if (argument === '--repo') options.repo = argv[(index += 1)]
    else if (argument === '--branch') options.branch = argv[(index += 1)]
    else throw new Error(`Unknown argument: ${argument}`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const current = readProtection(options)
  // `checks` carries each context's app; `contexts` is the same set as plain
  // strings for clients that predate app bindings.
  const currentChecks = current.checks ?? current.contexts
  const { missing, extra, inSync } = compare(currentChecks)

  for (const check of currentChecks) console.log(`required  ${check.context ?? check}`)
  for (const check of missing) console.log(`missing   ${check}`)
  for (const check of extra) console.log(`stale     ${check}`)

  if (!options.apply) {
    if (!inSync) {
      console.error(
        'The repository does not match REQUIRED_CHECKS. Re-run with --apply to write it.',
      )
      process.exitCode = 1
    }
    return
  }

  if (inSync) {
    console.log('The repository already matches REQUIRED_CHECKS.')
    return
  }

  if (missing.length > 0) writeContexts('POST', options, missing)
  if (extra.length > 0) writeContexts('DELETE', options, extra)

  const after = readProtection(options)
  const result = compare(after.checks ?? after.contexts)
  if (!result.inSync) {
    console.error('The write did not take; the repository still has:')
    for (const check of after.checks ?? after.contexts) {
      console.error(`- ${check.context ?? check}`)
    }
    process.exitCode = 1
    return
  }
  console.log('The repository now matches REQUIRED_CHECKS.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
