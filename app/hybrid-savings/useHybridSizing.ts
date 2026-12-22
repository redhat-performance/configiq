'use client'

import * as React from 'react'
import type { RecommendResult } from '@/lib/api/recommend'
import { RecommendStreamError, readRecommendStream } from '@/lib/api/recommend-stream'
import type { GpuOption } from '@/lib/hooks/useCatalog'
import type { InfrastructureCandidate } from '@/lib/hybrid-savings/calc'
import { resolveRentedCloudOffers, type RentedCloudOffer } from '@/lib/hybrid-savings/cloud-offer-catalog'
import { resolveCompatibleServerPurchaseConfigurations, type ServerPurchaseConfiguration } from '@/lib/hybrid-savings/purchase-catalog'
import type { InfrastructureOffers } from '@/lib/api/infrastructure-offers'
import { buildHybridSizingRequest, type HybridSizingIntent } from '@/lib/hybrid-savings/sizing-request'
import { summarizeSizingFailures, type SizingFailure, type SizingFailureSummary } from '@/lib/hybrid-savings/sizing-failures'

export type { SizingFailure } from '@/lib/hybrid-savings/sizing-failures'

function candidateFromResult(
  result: RecommendResult,
  gpu: GpuOption,
  cloudOffer: RentedCloudOffer | null,
  purchaseConfiguration: ServerPurchaseConfiguration | null,
  referenceTargetConcurrency: number,
): InfrastructureCandidate {
  return {
    configurationId: cloudOffer?.id ?? purchaseConfiguration?.id,
    systemId: gpu.systemId,
    label: gpu.label,
    gpusPerReplica: result.recommendation.gpusPerReplica,
    replicasNeeded: result.recommendation.replicasNeeded,
    clusterOutputTokensPerSecond: result.throughput.tokensPerSecond,
    cloudHourlyCostPerInstance: cloudOffer?.hourlyCost ?? null,
    cloudRatePerGpuHour: cloudOffer
      ? cloudOffer.hourlyCost / cloudOffer.gpuCount
      : null,
    cloudGpusPerInstance: cloudOffer?.gpuCount ?? null,
    cloudInstanceName: cloudOffer?.instanceName ?? null,
    cloudProvider: cloudOffer?.provider ?? null,
    cloudProviderRegion: cloudOffer?.providerRegion ?? null,
    cloudRateKind: cloudOffer?.rateKind ?? null,
    cloudMaxInstancesPerReplica: cloudOffer?.maxInstancesPerReplica ?? null,
    cloudInterconnect: cloudOffer?.interconnect ?? null,
    cloudPriceSource: cloudOffer?.sourceLabel ?? null,
    cloudPriceSourceUrl: cloudOffer?.sourceUrl ?? null,
    cloudPriceSourceDate: cloudOffer?.sourceDate ?? null,
    cloudPriceCollectionKind: cloudOffer?.collectionKind,
    cloudPriceRetrievedAt: cloudOffer?.retrievedAt,
    cloudPriceStale: cloudOffer?.stale,
    purchaseGpusPerServer: purchaseConfiguration?.gpuCount ?? null,
    purchasePricePerReplica: purchaseConfiguration?.purchasePrice ?? null,
    purchaseInstallationPerReplica: purchaseConfiguration?.installationCost ?? null,
    purchasePriceIndicative: purchaseConfiguration?.indicative ?? true,
    purchasePriceSource: purchaseConfiguration?.sourceLabel ?? null,
    purchasePriceSourceUrl: purchaseConfiguration?.sourceUrl ?? null,
    purchasePriceSourceDate: purchaseConfiguration?.sourceDate ?? null,
    purchasePriceCollectionKind: purchaseConfiguration?.collectionKind,
    purchasePriceRetrievedAt: purchaseConfiguration?.retrievedAt,
    purchasePriceStale: purchaseConfiguration?.stale,
    purchaseIncludes: purchaseConfiguration?.includes,
    tdpWattsPerGpu: gpu.tdpWatts,
    // Reference-performance evidence retained from the sizing result.
    referenceMode: result.mode,
    referenceTtftMs: result.performance.ttftLatencyMs,
    referenceTpotMs: result.performance.tpotMs,
    referenceTargetConcurrency,
    referenceReportedConcurrency: result.performance.concurrency > 0 ? result.performance.concurrency : null,
  }
}

interface SizingInput extends HybridSizingIntent {
  signature: string
  gpuOptions: GpuOption[]
}

interface SizedSystem {
  result: RecommendResult
  gpu: GpuOption
  targetConcurrency: number
}

const PARALLEL_SEARCHES = 4

function hasValidRecommendation(result: RecommendResult, input: SizingInput): boolean {
  return result.simulator === input.simulator &&
    [result.recommendation.gpusPerReplica, result.recommendation.replicasNeeded].every(value => Number.isSafeInteger(value) && value > 0) &&
    [result.throughput.tokensPerSecond, result.performance.ttftLatencyMs, result.performance.tpotMs].every(value => Number.isFinite(value) && value > 0)
}

function meetsTargets(result: RecommendResult, input: SizingInput): boolean {
  return result.performance.ttftLatencyMs <= input.targetTtftMs && result.performance.tpotMs <= input.targetTpotMs
}

/**
 * Concurrent live searches. Only the current, uncancelled run may publish
 * results, and a system that passed is published as soon as it finishes so a
 * slow system never holds back priced results.
 */
export function useHybridSizing(offers: InfrastructureOffers, preferredCloudProvider: string | null) {
  const [sized, setSized] = React.useState<SizedSystem[]>([])
  const sizedRef = React.useRef<SizedSystem[]>([])
  // Pricing can refresh without re-running simulation or mixing model results.
  const candidates = React.useMemo(() => sized.flatMap(({ result, gpu, targetConcurrency }) => {
    const cloud = resolveRentedCloudOffers(offers.rented, gpu.systemId, preferredCloudProvider)
    const purchases = resolveCompatibleServerPurchaseConfigurations(offers.purchased, gpu.systemId, result.recommendation.gpusPerReplica)
    const priced = [...cloud.map(offer => candidateFromResult(result, gpu, offer, null, targetConcurrency)),
      ...purchases.map(server => candidateFromResult(result, gpu, null, server, targetConcurrency))]
    return priced.length ? priced : [candidateFromResult(result, gpu, null, null, targetConcurrency)]
  }), [sized, offers.rented, offers.purchased, preferredCloudProvider])
  const [isSizing, setIsSizing] = React.useState(false)
  const [cancelled, setCancelled] = React.useState(false)
  const [progress, setProgress] = React.useState({ completed: 0, total: 0 })
  const [sizingError, setSizingError] = React.useState<SizingFailureSummary | null>(null)
  const [sizingFailures, setSizingFailures] = React.useState<SizingFailure[]>([])
  const failuresRef = React.useRef<SizingFailure[]>([])
  const [lastSizingSignature, setLastSizingSignature] = React.useState<string | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)
  const runIdRef = React.useRef(0)

  const publish = React.useCallback((next: SizedSystem[]) => {
    sizedRef.current = next
    setSized(next)
  }, [])

  React.useEffect(() => () => {
    runIdRef.current += 1
    abortRef.current?.abort()
  }, [])

  // Cancelling keeps every system that already passed, and says the run is
  // incomplete, so the comparison never reads as covering the whole catalog.
  const cancel = React.useCallback(() => {
    runIdRef.current += 1
    abortRef.current?.abort()
    setCancelled(true)
    setIsSizing(false)
  }, [])

  /**
   * Size the given systems. `onlySystemIds` re-runs just those systems and
   * keeps the results and failures of every other system from this signature.
   */
  const runSizing = async (input: SizingInput, onlySystemIds?: readonly string[]) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const runId = ++runIdRef.current
    const current = () => !controller.signal.aborted && runIdRef.current === runId
    const retained = onlySystemIds
    const targets = retained ? input.gpuOptions.filter(gpu => retained.includes(gpu.systemId)) : input.gpuOptions
    const results: SizedSystem[] = retained
      ? sizedRef.current.filter(entry => !retained.includes(entry.gpu.systemId))
      : []
    const failures: SizingFailure[] = retained
      ? failuresRef.current.filter(failure => !retained.includes(failure.systemId))
      : []
    const fail = (gpu: GpuOption, message: string, code: string | null) => {
      failures.push({ systemId: gpu.systemId, code, message, model: input.model, backend: input.backend })
      failuresRef.current = failures
      if (current()) setSizingFailures([...failures])
    }
    let nextIndex = 0

    setIsSizing(true)
    setCancelled(false)
    setSizingError(null)
    publish(results)
    setLastSizingSignature(input.signature)
    failuresRef.current = failures
    setSizingFailures([...failures])
    setProgress({ completed: 0, total: targets.length })

    const worker = async () => {
      while (nextIndex < targets.length && current()) {
        const gpu = targets[nextIndex++]
        try {
          const response = await fetch('/api/recommend', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
            signal: controller.signal,
            body: JSON.stringify(buildHybridSizingRequest(input, gpu.systemId)),
          })
          const data = await readRecommendStream(response)
          if (!current()) return
          if (data.status !== 'completed') {
            fail(gpu, data.error.message, data.error.code)
            continue
          }
          if (data.simulator !== input.simulator) {
            fail(gpu, 'The response did not confirm the requested simulator.', 'SIMULATOR_MISMATCH')
            continue
          }
          if (!hasValidRecommendation(data, input)) {
            fail(gpu, 'The response did not include usable sizing or performance values.', 'AISIM_INVALID_RESPONSE')
            continue
          }
          if (!meetsTargets(data, input)) {
            fail(gpu, 'No configuration met the requested latency targets.', 'AISIM_NO_CONFIGURATION')
            continue
          }
          results.push({ result: data, gpu, targetConcurrency: input.targetConcurrency })
          publish([...results])
        } catch (error) {
          if (!current()) return
          fail(gpu, error instanceof Error ? error.message : String(error), error instanceof RecommendStreamError ? error.code : null)
        } finally {
          if (current()) setProgress(previous => ({ ...previous, completed: previous.completed + 1 }))
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(PARALLEL_SEARCHES, targets.length) }, worker))
    if (!current()) return
    publish(results)
    setLastSizingSignature(input.signature)
    setIsSizing(false)
    if (results.length === 0) {
      setSizingError(summarizeSizingFailures(failures, input.gpuOptions.length))
    }
  }

  const resultSimulator = sized[0]?.result.simulator ?? null
  return {
    candidates,
    resultSimulator,
    isSizing,
    cancelled,
    progress,
    sizingError,
    sizingFailures,
    failedSystems: sizingFailures.length,
    lastSizingSignature,
    runSizing,
    cancel,
  }
}
