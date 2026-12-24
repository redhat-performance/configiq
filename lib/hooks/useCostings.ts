'use client'

import { useState, useEffect } from 'react'
import type { PricingSource } from '@/contexts/SettingsContext'
import { CLIENT_CACHE_TTL_MS } from '@/lib/cache-policy'
import { parseHostedModels, type FrontierModel } from '@/lib/api/hosted-models'
export type { FrontierModel } from '@/lib/api/hosted-models'

// ── Types ──────────────────────────────────────────────────────────────────

export interface CloudRates {
  on_demand: number | null
  reserved_1yr: number | null
  reserved_3yr: number | null
  spot_median: number | null
  /** Unit of the published hourly values. Older aicostings responses omit it. */
  rate_basis?: 'gpu_hour' | 'instance_hour'
  /** Minimum whole-instance GPU count when the rate comes from a VM SKU. */
  gpus_per_instance?: number | null
}

export interface HardwareCost {
  new_usd: number | null
  new_usd_low: number | null
  new_usd_high: number | null
  indicative: boolean
  source_label: string | null
  source_url: string | null
  source_date: string | null
}

export interface SourceStatus {
  last_success: string | null
  last_error: { at: string; message: string } | null
  stale: boolean
}

export interface CostingsHealth {
  status: string
  version: string
  sources: Record<string, SourceStatus>
}

export interface CostingsData {
  models: FrontierModel[]
  // systemId → provider.region → rates
  gpuCloudRates: Map<string, Record<string, CloudRates>>
  gpuHardwareCosts: Map<string, HardwareCost>
  health: CostingsHealth | null
  modelsUpdatedAt: string | null
  modelsStale: boolean
  /** Hosted-model records this build could not read and left out of `models`. */
  rejectedModels?: number
  isLoading: boolean
  error: string | null
}

// A single cloud rate chosen for a GPU, tagged with where it came from and
// whether it is an on-demand or spot price, so callers can label it honestly.
export interface ResolvedCloudRate {
  rate: number
  provider: string // provider.region key, e.g. "aws.us-east-1"
  kind: 'on_demand' | 'spot'
}

// Compatibility for the current prototype API, whose AWS and Azure values are
// instance-hour prices but do not yet identify their unit or topology. The
// local aicostings implementation now emits these fields explicitly; this map
// prevents older shared responses from being multiplied as if they were
// already per-GPU rates.
const LEGACY_INSTANCE_GPU_COUNTS: Record<string, Partial<Record<'aws' | 'azure', number>>> = {
  h100_sxm: { aws: 8, azure: 2 },
  a100_sxm: { aws: 8, azure: 8 },
}

function positiveRate(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function normalizeCloudRates(
  systemId: string,
  providerRegion: string,
  rates: CloudRates,
): CloudRates | null {
  const provider = providerRegion.split('.')[0] as 'aws' | 'azure' | string
  const explicitGpuCount = typeof rates.gpus_per_instance === 'number' && rates.gpus_per_instance > 0
    ? Math.ceil(rates.gpus_per_instance)
    : null
  const legacyGpuCount = provider === 'aws' || provider === 'azure'
    ? LEGACY_INSTANCE_GPU_COUNTS[systemId]?.[provider]
    : undefined
  // An instance-hour rate cannot be converted safely without its topology.
  // Reject incomplete explicit records rather than silently treating a whole
  // multi-GPU VM as a one-GPU offer. Legacy records retain the narrow mappings
  // above until the shared prototype consistently publishes both fields.
  if (rates.rate_basis === 'instance_hour' && explicitGpuCount === null) return null
  const gpusPerInstance = explicitGpuCount ?? legacyGpuCount ?? 1
  const divisor = rates.rate_basis === 'gpu_hour' ? 1 : gpusPerInstance

  let onDemand = positiveRate(rates.on_demand)
  let reservedOneYear = positiveRate(rates.reserved_1yr)
  let reservedThreeYear = positiveRate(rates.reserved_3yr)
  let spotMedian = positiveRate(rates.spot_median)

  // The prototype Azure scraper historically classified "Low Priority" as
  // on-demand. Legacy responses cannot distinguish it from the true Linux
  // consumption meter, so exclude that field until a response declares its
  // rate basis. The spot/low-priority value remains available and is labelled.
  if (provider === 'azure' && rates.rate_basis === undefined) onDemand = null

  onDemand = onDemand === null ? null : onDemand / divisor
  reservedOneYear = reservedOneYear === null ? null : reservedOneYear / divisor
  reservedThreeYear = reservedThreeYear === null ? null : reservedThreeYear / divisor
  spotMedian = spotMedian === null ? null : spotMedian / divisor
  if (onDemand === null && spotMedian === null) return null

  return {
    on_demand: onDemand,
    reserved_1yr: reservedOneYear,
    reserved_3yr: reservedThreeYear,
    spot_median: spotMedian,
    rate_basis: 'gpu_hour',
    gpus_per_instance: gpusPerInstance,
  }
}

// Pick a single representative cloud $/hr for a GPU from its per-provider rates.
// Preference order: the preferred provider's on-demand (then its spot), then the
// cheapest on-demand across all providers, then the cheapest spot. Returns null
// when no provider publishes any usable rate. Spot is only used as a fallback so
// callers can surface that it is not an on-demand price.
export function resolveCloudRate(
  cloudRates: Record<string, CloudRates> | undefined,
  preferredProvider?: string | null,
): ResolvedCloudRate | null {
  if (!cloudRates) return null

  if (preferredProvider) {
    const pr = cloudRates[preferredProvider]
    if (pr?.on_demand != null) return { rate: pr.on_demand, provider: preferredProvider, kind: 'on_demand' }
    if (pr?.spot_median != null) return { rate: pr.spot_median, provider: preferredProvider, kind: 'spot' }
  }

  let cheapestOnDemand: ResolvedCloudRate | null = null
  let cheapestSpot: ResolvedCloudRate | null = null
  for (const [provider, r] of Object.entries(cloudRates)) {
    if (r.on_demand != null && (cheapestOnDemand == null || r.on_demand < cheapestOnDemand.rate)) {
      cheapestOnDemand = { rate: r.on_demand, provider, kind: 'on_demand' }
    }
    if (r.spot_median != null && (cheapestSpot == null || r.spot_median < cheapestSpot.rate)) {
      cheapestSpot = { rate: r.spot_median, provider, kind: 'spot' }
    }
  }
  return cheapestOnDemand ?? cheapestSpot
}

// ── Module-level cache ─────────────────────────────────────────────────────
// Survives re-renders and navigation. Healthy data lasts one hour; incomplete
// startup snapshots retry after one minute without requiring a page reload.

/**
 * Which part of the pricing service a consumer needs.
 *
 * `all` is the page default; `models` skips infrastructure prices and
 * `systems` skips hosted models, so a page that only fills in saved cost
 * figures does not download a catalogue it will not read.
 */
export type CostingsScope = 'all' | 'models' | 'systems'
type CacheKey = `${PricingSource}:${CostingsScope}`
const RETRY_INTERVAL_MS = 60_000

// The fully-parsed result of one fetch, so a source's data is published as a
// single unit rather than via several shared mutable globals that could tear.
interface CostingsResult {
  models: FrontierModel[]
  cloudRates: Map<string, Record<string, CloudRates>>
  hardwareCosts: Map<string, HardwareCost>
  health: CostingsHealth | null
  modelsUpdatedAt: string | null
  modelsStale: boolean
  rejectedModels: number
}

// A models-only consumer must not seed empty infrastructure maps for other
// pages. Source/scope keys also isolate source changes during in-flight work.
const cached = new Map<CacheKey, { result: CostingsResult; updatedAt: number }>()
const inFlight = new Map<CacheKey, Promise<CostingsResult>>()

function cacheTtl(result: CostingsResult, scope: CostingsScope, source: PricingSource): number {
  const staleSource = Object.entries(result.health?.sources ?? {}).some(([name, status]) =>
    status.stale && sourceAppliesToScope(name, source, scope),
  )
  const missingModels = scope !== 'systems' && (result.modelsStale || result.models.length === 0)
  const missingSystems = scope !== 'models'
    && (result.cloudRates.size === 0 || result.hardwareCosts.size === 0)
  const incomplete = missingModels || missingSystems || result.health === null || staleSource
  return incomplete ? RETRY_INTERVAL_MS : CLIENT_CACHE_TTL_MS.costings
}

/**
 * Whether a health source's staleness matters to a scope: hosted-model sources
 * only for scopes that read models, everything else only for scopes that read
 * infrastructure prices.
 */
function sourceAppliesToScope(
  name: string,
  source: PricingSource,
  scope: CostingsScope,
): boolean {
  if (name.startsWith('models.')) {
    if (scope === 'systems') return false
    return source === 'merged' || name === `models.${source}`
  }
  return scope !== 'models'
}

/**
 * The reason a costings request failed, preferring what the proxy said.
 *
 * The proxy distinguishes "no pricing service in this deployment" from "the
 * pricing service did not answer", and both from a timeout. Collapsing that to
 * a status code would throw away the only part a user can act on.
 */
async function costingsFailure(response: Response, endpoint: string): Promise<Error> {
  try {
    const body = await response.json() as { error?: { message?: unknown } }
    const message = body?.error?.message
    if (typeof message === 'string' && message.trim().length > 0) return new Error(message)
  } catch {
    // Empty or non-JSON body: the status is all there is to report.
  }
  return new Error(`${endpoint} ${response.status}`)
}

async function fetchCostings(source: PricingSource, scope: CostingsScope): Promise<CostingsResult> {
  const wantsModels = scope !== 'systems'
  const wantsSystems = scope !== 'models'
  const [modelsRes, systemsRes, healthRes] = await Promise.all([
    wantsModels ? fetch(`/api/costings/models?source=${source}`) : null,
    wantsSystems ? fetch('/api/costings/systems?include=cloud,hardware') : null,
    fetch('/api/costings/health'),
  ])

  if (modelsRes && !modelsRes.ok) throw await costingsFailure(modelsRes, '/models')
  if (systemsRes && !systemsRes.ok) throw await costingsFailure(systemsRes, '/systems')

  const modelsData = modelsRes ? parseHostedModels(await modelsRes.json()) : null
  const systemsData = systemsRes ? await systemsRes.json() : { systems: [] }
  const healthData = healthRes.ok ? await healthRes.json() : null

  const systems = (systemsData.systems ?? []) as Record<string, unknown>[]

  return {
    models: modelsData?.models ?? [],
    cloudRates: parseCloudRates(systems),
    hardwareCosts: parseHardwareCosts(systems),
    health: healthData as CostingsHealth | null,
    modelsUpdatedAt: modelsData?.updated_at ?? null,
    modelsStale: modelsData?.stale ?? false,
    rejectedModels: modelsData?.rejectedModels ?? 0,
  }
}

function getCostingsFetch(source: PricingSource, scope: CostingsScope): Promise<CostingsResult> {
  const key: CacheKey = `${source}:${scope}`
  let promise = inFlight.get(key)
  if (!promise) {
    promise = fetchCostings(source, scope).then(result => {
      cached.set(key, { result, updatedAt: Date.now() })
      return result
    }).finally(() => { inFlight.delete(key) })
    inFlight.set(key, promise)
  }
  return promise
}

function resultToData(result: CostingsResult): CostingsData {
  return {
    models: result.models,
    gpuCloudRates: result.cloudRates,
    gpuHardwareCosts: result.hardwareCosts,
    health: result.health,
    modelsUpdatedAt: result.modelsUpdatedAt,
    modelsStale: result.modelsStale,
    rejectedModels: result.rejectedModels,
    isLoading: false,
    error: null,
  }
}

function parseCloudRates(
  systems: Record<string, unknown>[],
): Map<string, Record<string, CloudRates>> {
  const result = new Map<string, Record<string, CloudRates>>()
  for (const sys of systems) {
    const id = sys.id as string
    const rates = sys.cloud_rates as Record<string, CloudRates> | undefined
    if (!id || !rates) continue
    const normalized: Record<string, CloudRates> = {}
    for (const [providerRegion, providerRates] of Object.entries(rates)) {
      const value = normalizeCloudRates(id, providerRegion, providerRates)
      if (value) normalized[providerRegion] = value
    }
    if (Object.keys(normalized).length > 0) result.set(id, normalized)
  }
  return result
}

function parseHardwareCosts(
  systems: Record<string, unknown>[],
): Map<string, HardwareCost> {
  const result = new Map<string, HardwareCost>()
  for (const sys of systems) {
    const id = sys.id as string
    const hw = sys.hardware_cost as HardwareCost | undefined
    if (id && hw) result.set(id, hw)
  }
  return result
}

// ── Hook ───────────────────────────────────────────────────────────────────

const EMPTY: CostingsData = {
  models: [],
  gpuCloudRates: new Map(),
  gpuHardwareCosts: new Map(),
  health: null,
  modelsUpdatedAt: null,
  modelsStale: false,
  isLoading: false,
  error: null,
}

function dataFromCache(key: CacheKey): CostingsData {
  const entry = cached.get(key)
  return entry ? resultToData(entry.result) : { ...EMPTY, isLoading: true }
}

export function useCostings(
  enabled: boolean,
  pricingSource: PricingSource = 'merged',
  scope: CostingsScope = 'all',
): CostingsData {
  const key: CacheKey = `${pricingSource}:${scope}`
  const [state, setState] = useState<{ key: CacheKey | null; data: CostingsData }>(() => ({
    key: enabled ? key : null,
    data: enabled ? dataFromCache(key) : EMPTY,
  }))

  useEffect(() => {
    if (!enabled) {
      setState({ key: null, data: EMPTY })
      return
    }

    let active = true
    let lastAttempt = 0
    const refresh = () => {
      const entry = cached.get(key)
      if (entry && Date.now() - entry.updatedAt < cacheTtl(entry.result, scope, pricingSource)) {
        setState({ key, data: resultToData(entry.result) })
        return
      }
      if (lastAttempt && Date.now() - lastAttempt < RETRY_INTERVAL_MS) return
      lastAttempt = Date.now()
      // Retain this key's last-good prices and failure flags until the retry
      // settles, without borrowing values from another source or scope.
      setState(previous => {
        const data = dataFromCache(key)
        return { key, data: previous.key === key ? {
          ...data,
          modelsStale: data.modelsStale || previous.data.modelsStale,
          error: previous.data.error,
        } : data }
      })
      void getCostingsFetch(pricingSource, scope).then(result => {
        if (active) setState({ key, data: resultToData(result) })
      }).catch((error: unknown) => {
        if (active) setState({ key, data: {
          ...(entry ? resultToData(entry.result) : EMPTY),
          modelsStale: true,
          error: error instanceof Error ? error.message : 'Failed to fetch costings data',
        } })
      })
    }
    const revalidate = () => { if (document.visibilityState !== 'hidden') refresh() }
    refresh()
    const timer = setInterval(revalidate, RETRY_INTERVAL_MS)
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
    }
  }, [enabled, pricingSource, scope, key])

  // Effects run after rendering: never expose the previous selection's data
  // during the first render of a source/scope change.
  if (!enabled) return EMPTY
  return state.key === key ? state.data : dataFromCache(key)
}
