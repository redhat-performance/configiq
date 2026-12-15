// GET /api/capabilities
// What this deployment is configured to do, derived from environment presence
// alone. It makes no upstream calls, so it answers in constant time whether or
// not a service is reachable, and it never turns a transient outage into a
// permanent "not configured".
//
// The browser uses this to distinguish "the operator turned this off" from
// "this installation has no such service". Both are unavailable states, but
// only the second one makes advice like "pick a provider" meaningless.

import { NextResponse } from 'next/server'

import { capabilities } from '@/lib/api/optional-services'

export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json(capabilities(), {
    headers: {
      'Content-Type': 'application/json',
      // Configuration can change with a restart, not between two requests; a
      // short cache is enough to keep page transitions from re-asking.
      'Cache-Control': 'private, max-age=30',
    },
  })
}
