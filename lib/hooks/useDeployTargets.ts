'use client'

import { useEffect, useState } from 'react'

import { fetchDeployTargets, type DeployTargetInfo } from '@/lib/api/deploy'
import { CLIENT_CACHE_TTL_MS } from '@/lib/cache-policy'

export interface DeployTargetsState {
  /** Targets in service order, or null until a fetch succeeds. */
  targets: DeployTargetInfo[] | null
  isLoading: boolean
  error: string | null
}

// The target catalog changes only when the service is redeployed, so one
// module-level cache serves Settings and every dialog. A failed fetch leaves
// the cache empty so reopening retries instead of pinning the error.
let cachedTargets: DeployTargetInfo[] | null = null
let cacheTimestamp: number | null = null
let inFlight: Promise<DeployTargetInfo[]> | null = null

function isCacheValid(): boolean {
  return (
    cachedTargets !== null &&
    cacheTimestamp !== null &&
    Date.now() - cacheTimestamp < CLIENT_CACHE_TTL_MS.deployTargets
  )
}

/** Clear the module cache. Tests use this between cases; production never does. */
export function resetDeployTargetsCache(): void {
  cachedTargets = null
  cacheTimestamp = null
  inFlight = null
}

/**
 * Read the deployment target catalog.
 *
 * The service owns the list and the default; this hook exposes both verbatim.
 * It never seeds or reorders targets, so a build of this app keeps working
 * when a target is added, retired, or marked unavailable.
 */
export function useDeployTargets(enabled = true): DeployTargetsState {
  // Seed from a warm cache so a dialog opening after Settings does not flash a
  // spinner.
  const [targets, setTargets] = useState<DeployTargetInfo[] | null>(
    enabled && isCacheValid() ? cachedTargets : null,
  )
  const [isLoading, setIsLoading] = useState(enabled && !isCacheValid())
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    if (isCacheValid()) {
      setTargets(cachedTargets)
      setIsLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    setIsLoading(true)
    setError(null)

    if (inFlight == null) {
      inFlight = fetchDeployTargets()
        .then(list => {
          cachedTargets = list
          cacheTimestamp = Date.now()
          return list
        })
        .finally(() => {
          inFlight = null
        })
    }

    inFlight
      .then(list => {
        if (cancelled) return
        setTargets(list)
        setError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // Keep the cache empty so the next mount retries. Do not substitute a
        // target list the service did not report.
        setTargets(null)
        setError(err instanceof Error ? err.message : 'Failed to fetch deployment targets')
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [enabled])

  return { targets, isLoading, error }
}
