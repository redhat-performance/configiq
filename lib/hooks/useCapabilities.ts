'use client'

/**
 * Reads this deployment's capability flags once and shares them.
 *
 * Every page that offers an optional feature asks the same question, so the
 * request is issued once per page load and cached for the module's lifetime:
 * the answer changes with a restart, not between two components.
 *
 * A failed probe returns `UNKNOWN_CAPABILITIES`, which treats every service as
 * available. See `lib/api/capabilities.ts` for why unknown must not be read as
 * unavailable.
 */

import { useEffect, useState } from 'react'

import { parseCapabilities, UNKNOWN_CAPABILITIES, type Capabilities } from '@/lib/api/capabilities'

let cached: Capabilities | null = null
let inFlight: Promise<Capabilities | null> | null = null

async function fetchCapabilities(): Promise<Capabilities | null> {
  try {
    const response = await fetch('/api/capabilities', {
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return null
    return parseCapabilities(await response.json())
  } catch {
    return null
  }
}

/** Test helper: drop the cached answer so a new environment is read. */
export function resetCapabilitiesCache(): void {
  cached = null
  inFlight = null
}

/**
 * The capabilities, and whether the probe has answered or failed. A page that
 * exists only because a service does has to tell "not asked yet" from "asked, and
 * no": the first must not show it, nor say it is missing.
 */
export function useCapabilityProbe(): { capabilities: Capabilities; settled: boolean } {
  const [state, setState] = useState<{ capabilities: Capabilities; settled: boolean }>(
    () => ({ capabilities: cached ?? UNKNOWN_CAPABILITIES, settled: cached !== null }),
  )

  useEffect(() => {
    if (cached) {
      setState({ capabilities: cached, settled: true })
      return
    }

    let active = true
    inFlight ??= fetchCapabilities().then(value => {
      if (value) cached = value
      inFlight = null
      return value
    })

    void inFlight.then(value => {
      if (active) setState({ capabilities: value ?? UNKNOWN_CAPABILITIES, settled: true })
    })

    return () => {
      active = false
    }
  }, [])

  return state
}

export function useCapabilities(): Capabilities {
  return useCapabilityProbe().capabilities
}
