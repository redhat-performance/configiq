import { hostname } from 'node:os'
import { NextResponse } from 'next/server'
import { VERSION } from '@/lib/version'

export const dynamic = 'force-dynamic'

/**
 * Runtime identity of the process answering this request.
 *
 * `gitCommit` names the build. `instance` and `bootedAt` name the process, so
 * the live suites can tell a rollout from a restart of the same build: an
 * image update of the same tag, a host reboot, or a container restart all drop
 * in-flight streams without changing the commit.
 *
 * `bootedAt` is when the process started serving, not when it was first asked,
 * so a host that has been up for days reports an old time even on its first
 * request. That is what lets a case distinguish "the load balancer sent me to
 * the other host" from "a new process replaced this one mid-case".
 *
 * It is read lazily on the first request instead of at module scope, so a
 * `next build` that imports this module while collecting routes never bakes a
 * build-time value into the answer.
 */
let bootedAt: string | null = null

function runtimeIdentity(): { instance: string; bootedAt: string } {
  bootedAt ??= new Date(Date.now() - process.uptime() * 1000).toISOString()
  return { instance: hostname(), bootedAt }
}

/**
 * Build identity of the running image.
 *
 * The e2e preflight reads this to pin the checked-out test code to the commit
 * the deployment is actually serving, instead of assuming a host matches a
 * branch or tag.
 */
export async function GET() {
  return NextResponse.json({
    version: VERSION.number,
    gitCommit: VERSION.gitCommit,
    ...runtimeIdentity(),
  })
}
