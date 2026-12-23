import { describe, expect, it } from 'vitest'
import {
  EXTERNAL_CHECKS,
  REQUIRED_CHECKS,
  compare,
  jobContexts,
  jobNames,
  workflowJobNames,
} from './required-checks.mjs'

const CI = `name: CI

on:
  pull_request:
    branches: [main]

jobs:
  check:
    name: Frontend — test, type-check, lint, and build
    runs-on: ubuntu-latest

    steps:
      - uses: actions/checkout@v4

      - name: Type check
        run: npm run type-check

  arm64:
    name: "aisimulators API — arm64 image"
    runs-on: ubuntu-24.04-arm
`

describe('required checks', () => {
  it('reads job display names and ignores the workflow and step names', () => {
    expect(jobNames(CI)).toEqual([
      'Frontend — test, type-check, lint, and build',
      'aisimulators API — arm64 image',
    ])
  })

  it('stops at a key that ends the jobs block', () => {
    const withTail = `${CI}
permissions:
  contents: read
`
    expect(jobNames(withTail)).toHaveLength(2)
  })

  it('drops a trailing comment from a job name', () => {
    const commented = CI.replace(
      '    name: "aisimulators API — arm64 image"',
      '    name: "aisimulators API — arm64 image" # required',
    )
    expect(jobNames(commented)[1]).toBe('aisimulators API — arm64 image')
  })

  it('keeps a hash that belongs to the name', () => {
    // A `#` starts a comment only at the start of the value or after a space,
    // and never inside quotes, so these are names rather than truncated ones.
    const cases = [
      ['tag#2', 'tag#2'],
      ['"deps #2"  # the second one', 'deps #2'],
      ["'deps #2' # the second one", 'deps #2'],
      // An apostrophe in a plain scalar is text, not the start of a quoted
      // scalar, so the comment after it is still a comment.
      ["Don't break # note", "Don't break"],
      // An escaped quote does not end the scalar, so the comment is stripped
      // and the hash stays. Unescaping the value is out of scope: a job name
      // that needs a backslash is not one this file can resolve anyway.
      ['"deps \\" #2" # a comment', 'deps \\" #2'],
    ]
    for (const [value, expected] of cases) {
      const source = CI.replace('    name: "aisimulators API — arm64 image"', `    name: ${value}`)
      expect(jobNames(source)[1]).toBe(expected)
    }
  })

  it('names a real job for every check that comes from a workflow', () => {
    const jobs = new Set(workflowJobNames())
    const stale = jobContexts().filter(check => !jobs.has(check))

    // A renamed job leaves branch protection waiting on a check that never
    // reports, so the rename has to update this list in the same change.
    expect(stale).toEqual([])
  })

  it('keeps the arm64 image job required, not just running', () => {
    expect(REQUIRED_CHECKS).toContain('aisimulators API — arm64 image')
    const jobs = new Set(workflowJobNames())
    expect(jobs.has('aisimulators API — arm64 image')).toBe(true)
  })

  it('names the checks it cannot resolve against a workflow', () => {
    // Anything outside .github/workflows/ has to say where it comes from,
    // otherwise a typo would read as a check that exists.
    for (const [check, reason] of Object.entries(EXTERNAL_CHECKS)) {
      expect(REQUIRED_CHECKS).toContain(check)
      expect(reason.length).toBeGreaterThan(0)
      expect(jobContexts()).not.toContain(check)
    }
  })

  it('reports a context the setting has that no longer names a job', () => {
    const current = [
      { context: 'Frontend — test, type-check, lint, and build', app_id: 15368 },
      { context: 'Plugin bundle — arm64 image', app_id: 15368 },
      { context: 'aisimulators API — lint and test', app_id: 15368 },
      { context: 'aisimulators API — arm64 image', app_id: 15368 },
      { context: 'aicostings API — lint and test', app_id: 15368 },
      { context: 'aimanifests API — lint and test', app_id: 15368 },
      { context: 'aimanifests API — image', app_id: 15368 },
      { context: 'DCO', app_id: 1861 },
    ]
    expect(compare(current).inSync).toBe(true)

    const drifted = compare([
      ...current.filter(entry => entry.context !== 'DCO'),
      { context: 'Frontend — lint', app_id: 15368 },
    ])
    expect(drifted.missing).toEqual(['DCO'])
    expect(drifted.extra).toEqual(['Frontend — lint'])
    expect(drifted.inSync).toBe(false)
  })

  it('reads the legacy string form of a context', () => {
    expect(compare(REQUIRED_CHECKS).inSync).toBe(true)
  })

  it('treats an unprotected setting as every check missing', () => {
    const empty = compare([])
    expect(empty.missing).toEqual([...REQUIRED_CHECKS].sort())
    expect(empty.extra).toEqual([])
    expect(empty.inSync).toBe(false)
  })
})
