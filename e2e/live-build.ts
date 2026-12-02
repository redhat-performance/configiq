import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test as base, type APIRequestContext, type TestInfo } from '@playwright/test'

/**
 * Deployment sampling for the live suites.
 *
 * Every case records the build and the process that answered `/api/version`
 * immediately before and after it runs. The classifier
 * (`scripts/classify-e2e-drift.mjs`) then decides whether a failure is the
 * suite's or the deployment's: a case whose after sample came from a process
 * that started while it ran, or that ran under a commit other than the pinned
 * build, is reported as in transit instead of as a failed assertion.
 *
 * The preflight pins a build, not a process, because the public name can
 * resolve to more than one host serving the same commit, and consecutive
 * requests may land on either. The fixture reads no environment to decide
 * what to assert; it only skips work when the pinned build is gone, so an
 * invalidated run stops burning time instead of driving the rest of its
 * matrix.
 */

export interface DeploymentIdentity {
  commit: string
  version: string
  instance: string
  bootedAt: string
}

export interface DeploymentSample {
  at: string
  phase: 'before' | 'after'
  title: string
  identity: DeploymentIdentity | null
  error?: string
}

export const DEPLOYED_IDENTITY_ENV = 'PLAYWRIGHT_DEPLOYED_IDENTITY'
export const SAMPLES_PREFIX = 'deploy-samples-'
export const IDENTITY_ANNOTATION = 'deployed-identity'
export const DRIFT_ANNOTATION = 'deployment-drift'
const READ_TIMEOUT_MS = 15_000

export function identityKey(identity: DeploymentIdentity | null): string {
  if (!identity) return ''
  return `${identity.commit}|${identity.instance}|${identity.bootedAt}`
}

export function describeIdentity(identity: DeploymentIdentity | null): string {
  if (!identity) return 'unknown'
  return `${identity.commit.substring(0, 7)} on ${identity.instance || 'unknown'} (booted ${identity.bootedAt || 'unknown'})`
}

/** Read the identity the preflight pinned, when the workflow provides one. */
export function expectedIdentity(raw = process.env[DEPLOYED_IDENTITY_ENV]): DeploymentIdentity | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<DeploymentIdentity>
    if (typeof parsed.commit !== 'string' || !/^[0-9a-f]{40}$/.test(parsed.commit)) return null
    return {
      commit: parsed.commit,
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
      instance: typeof parsed.instance === 'string' ? parsed.instance : '',
      bootedAt: typeof parsed.bootedAt === 'string' ? parsed.bootedAt : '',
    }
  } catch {
    return null
  }
}

/**
 * Whether a sample is the build the preflight pinned.
 *
 * The dev preflight pins a build, not a process, so a pin that carries no
 * instance or boot time still matches any host serving that commit. Older
 * images report only the commit, and a run pinned to one must not skip every
 * case merely because the replacement started reporting the extra fields.
 */
export function matchesExpectation(identity: DeploymentIdentity | null, expected: DeploymentIdentity | null): boolean {
  if (!identity || !expected) return false
  if (identity.commit !== expected.commit) return false
  if (expected.instance && identity.instance !== expected.instance) return false
  if (expected.bootedAt && identity.bootedAt !== expected.bootedAt) return false
  return true
}

export async function sampleDeployment(request: APIRequestContext): Promise<DeploymentIdentity | { error: string }> {
  try {
    const response = await request.get('/api/version', {
      headers: { accept: 'application/json' },
      timeout: READ_TIMEOUT_MS,
    })
    if (!response.ok()) return { error: `HTTP ${response.status()}` }
    const body = await response.json() as Record<string, unknown>
    const commit = typeof body.gitCommit === 'string' ? body.gitCommit : ''
    if (!/^[0-9a-f]{40}$/.test(commit)) return { error: 'the body does not report a valid git commit' }
    return {
      commit,
      version: typeof body.version === 'string' ? body.version : 'unknown',
      instance: typeof body.instance === 'string' ? body.instance : '',
      bootedAt: typeof body.bootedAt === 'string' ? body.bootedAt : '',
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

async function record(testInfo: TestInfo, phase: DeploymentSample['phase'], sample: Awaited<ReturnType<typeof sampleDeployment>>) {
  const entry: DeploymentSample = 'error' in sample
    ? { at: new Date().toISOString(), phase, title: testInfo.title, identity: null, error: sample.error }
    : { at: new Date().toISOString(), phase, title: testInfo.title, identity: sample }
  const path = join(testInfo.project.outputDir, `${SAMPLES_PREFIX}${testInfo.workerIndex}.jsonl`)
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, `${JSON.stringify(entry)}\n`)
  return entry
}

export const test = base.extend<{ deployGuard: void }>({
  deployGuard: [async ({ request }, use, testInfo) => {
    const expected = expectedIdentity()
    const before = await record(testInfo, 'before', await sampleDeployment(request))
    if (before.identity) {
      testInfo.annotations.push({ type: IDENTITY_ANNOTATION, description: describeIdentity(before.identity) })
    }

    if (expected && before.identity && !matchesExpectation(before.identity, expected)) {
      // The deployment is no longer the build the preflight pinned. Continuing
      // would test a deployment this run is not pinned to, so stop here and let
      // the classifier report the run as in transit.
      testInfo.annotations.push({
        type: DRIFT_ANNOTATION,
        description: `${describeIdentity(expected)} -> ${describeIdentity(before.identity)}`,
      })
      test.skip(true, `The deployment moved during the run: expected ${describeIdentity(expected)}, saw ${describeIdentity(before.identity)}`)
    }

    await use()

    const after = await record(testInfo, 'after', await sampleDeployment(request))
    if (before.identity && after.identity) {
      const replaced = before.identity.commit !== after.identity.commit
      // Another host behind the same name is not a restart; a process that
      // started inside the case is.
      const restarted = identityKey(before.identity) !== identityKey(after.identity)
        && Date.parse(after.identity.bootedAt) > Date.parse(before.at)
        && Date.parse(after.identity.bootedAt) <= Date.parse(after.at)
      if (replaced || restarted) {
        testInfo.annotations.push({
          type: DRIFT_ANNOTATION,
          description: `${describeIdentity(before.identity)} -> ${describeIdentity(after.identity)}`,
        })
      }
    }
  }, { auto: true }],
})
