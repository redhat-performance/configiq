import type { RecommendRequest } from './schemas'
import { parseEngineSection, type EngineSection } from './engine'
import { parseModelInfo, type ModelInfo } from './model-info'
import { gatewayTimeoutSeconds } from './timeout'
import { classifyUpstreamStatus } from './upstream-errors'
import type {
  Candidate,
  CandidateViews,
  DecisionFrontReport,
  FrontierSweep,
} from '../types/pareto'
import { isRecord, parseFrontierBody } from '../pareto/parse'
import { parseDebugRecord, type DebugRecord } from '../debug/types'

// ─── Types ───────────────────────────────────────────────────────────────────

interface RecommendWarning {
  code: string
  message: string
}

export interface RecommendSearchSummary {
  strategy: string
  candidate_gpus: number[]
  evaluated_gpus: number[]
  max_candidates: number
  configured_max_gpus: number
  hardware_max_gpus: number
  effective_max_gpus: number
  time_budget_seconds: number
  budget_exhausted: boolean
  modes_searched?: string[]
  candidate_configurations?: number
  evaluated_configurations?: number
}

export type ServingMode = 'agg' | 'disagg'

/**
 * One worker role in a disaggregated deployment (prefill / decode / encode).
 * `gpusPerWorker` = tp·pp·dp·cp (the aisimulate WORKER_GPU_DIMS; for MoE this
 * already equals etp·ep·pp — expert dims do not add GPUs). A replica's GPU count
 * is the sum of `workers × gpusPerWorker` across all phases.
 */
export interface PhaseConfig {
  workers: number
  gpusPerWorker: number
  tensorParallelSize: number
  pipelineParallelSize: number
  dataParallelSize: number
  contextParallelSize: number
  moeTensorParallelSize: number | null
  moeExpertParallelSize: number | null
  batchSize: number | null
  memoryGb: number | null
}

export interface RecommendDemandOutcome {
  targetRps: number
  achievedRps: number | null
  met: boolean
  observedConcurrency: number | null
  concurrencyBasis: 'engine_in_flight' | 'estimated_in_flight' | null
  windowSeconds: number | null
  replayWindowSeconds: number | null
  replayCompletionRps: number | null
  completedRequests: number | null
  evaluatedConfigurations: number | null
  bestObservedRps: number | null
  /** Simulator that produced the measured outcome, as reported by the API. */
  simulator: string
}

/**
 * Whether a closed-loop answer filled the concurrency it was asked to size.
 * `achieved` is the mean in-flight count the winning replay measured, so a
 * configuration that queued most of the target is visible instead of being
 * reported as the requested number. `met` is null when the simulator reported
 * no measurement, which is "could not verify", not a shortfall.
 */
export interface RecommendConcurrencyTarget {
  requested: number
  achieved: number | null
  met: boolean | null
}

/**
 * Memory-residency outcome of a concurrency-capacity run. `fits` is decided by
 * the KV-cache estimate for the selected aggregated shape, never by the
 * informational performance simulation; when the target does not fit the API
 * still returns a usable best-effort shape plus the shortfall.
 */
export interface RecommendCapacityOutcome {
  targetConcurrency: number
  contextPerSequenceTokens: number
  /** Prefix tokens each attention-DP rank caches; 0 when no credit applied. */
  sharedPrefixTokens: number
  capacityTokens: number
  capacitySequences: number
  fits: boolean
  shortfallSequences: number | null
  /** Missing KV in suffix tokens when a prefix was credited; else full context. */
  shortfallTokens: number | null
  /** Fewest GPUs in the requested window that hold one sequence. */
  minimumGpus: number | null
  perRankTokens: number
  replicas: number
  attentionDp: number
  evaluatedShapes: number
  feasibleShapes: number
  exhaustive: boolean
  performanceAvailable: boolean
  performanceUnavailableReason: string | null
  /** Serving mode for this option. For disagg, the pool fields describe P/D. */
  mode: ServingMode
  /** Prefill/decode detail (disagg only; the decode pool holds resident KV). */
  prefillReplicas: number | null
  decodeReplicas: number | null
  prefillGpus: number | null
  decodeGpus: number | null
  /** Simulator that produced the residency outcome, as reported by the API. */
  simulator: string
}

export type CapacityOptionRole =
  | 'minimum'
  | 'same_gpus'
  | 'larger'
  | 'disaggregated'
  | 'shortfall'

/** One ranked deployment alternative from a capacity run. */
export interface RecommendCapacityOption {
  optionId: string
  rank: number
  role: CapacityOptionRole
  gpusOverMinimum: number
  capacity: RecommendCapacityOutcome
  /** Parsed option config, shaped like a single-config recommendation. */
  result: RecommendResult
}

export interface RecommendSweepMeta {
  runId: string | null
  algorithm: string | null
  seed: number | null
  maxTrials: number | null
  evaluated: number | null
  feasible: number | null
  timedOut: number | null
  budgetExhausted: boolean
  strictSla: boolean | null
  windowMinGpus: number | null
  windowMaxGpus: number | null
  /**
   * GPU sizes the search actually evaluated, ascending, as the API reported
   * them. Null when no candidate was evaluated: coverage, not a capability
   * claim, and a budget-truncated search is visible here.
   */
  evaluatedGpus: number[] | null
  /** Deployment's configured candidate ceiling. */
  configuredMaxGpus: number | null
  /** Ceiling the search actually used; may exceed the configured value. */
  effectiveMaxGpus: number | null
  /**
   * Deployment modes the search covered, as the API reported them. A chosen
   * mode describes the recommendation, which can be aggregated even when
   * prefill/decode candidates were evaluated. Null when the API reported no
   * search-mode facts.
   */
  modesSearched: ServingMode[] | null
}

export interface RecommendResult {
  requestId: string
  status: 'completed'
  /** Simulator that produced this result, as reported by the API. */
  simulator: string
  searchSummary?: RecommendSearchSummary
  /** Measured outcome of a throughput-demand run (demand objective only). */
  demand?: RecommendDemandOutcome
  /** Residency outcome of a concurrency-capacity run (capacity objective only). */
  capacity?: RecommendCapacityOutcome
  /**
   * Whether the winning closed-loop configuration filled the requested
   * concurrency, when the API measured it.
   */
  concurrencyTarget?: RecommendConcurrencyTarget
  /** Ranked alternatives for a capacity run; `configs[0]` is also rank 1. */
  capacityOptions?: RecommendCapacityOption[]
  /** Run-control facts for the sweep that produced the candidates. */
  sweep?: RecommendSweepMeta
  /**
   * Inter-node fabric a disaggregated result was simulated over, as resolved
   * by the service. Null for an aggregate result or a simulator that models no
   * fabric.
   */
  fabric: string | null
  /** Serving mode the recommender chose. Disagg splits prefill/decode pools. */
  mode: ServingMode
  recommendation: {
    /** Aggregate total GPUs across all replicas and pools. */
    gpusNeeded: number
    /** GPUs in one replica (the smallest scalable unit). */
    gpusPerReplica: number
    /** Compatibility field for the smallest scalable unit; equals gpusPerReplica. */
    totalGpus: number
    replicasNeeded: number
    tensorParallelSize: number
    pipelineParallelSize: number
    dataParallelSize: number
    contextParallelSize: number
    moeTensorParallelSize: number | null
    moeExpertParallelSize: number | null
    batchSize: number | null
  }
  /** Per-phase pools (disagg only; all null for agg). Encode is future-ready. */
  phases: {
    prefill: PhaseConfig | null
    decode: PhaseConfig | null
    encode: PhaseConfig | null
  }
  performance: {
    ttftLatencyMs: number
    tpotMs: number
    requestLatencyMs: number
    concurrency: number
  }
  throughput: {
    tokensPerSecond: number
    tokensPerSecondPerGpu: number
    tokensPerSecondPerUser: number | null
  }
  memory: {
    /** Worst-case peak memory usage per GPU (GB). Checked against one GPU's HBM. */
    value: number
    unit: 'GB'
    breakdown: {
      weightsGb: number
      kvCacheGb: number
      overheadGb: number
    } | null
  }
  memoryAvailable: boolean
  /**
   * Engine release the chosen configuration used, as the response reported it.
   * Null means the response did not say; callers must not infer one.
   */
  engineVersion: string | null
  /**
   * The exact engine limits the chosen configuration was evaluated with, when
   * the API reported them. Null means the run stated none, so a deployment
   * cannot be rendered from this result.
   */
  engine?: EngineSection | null
  /**
   * Architecture facts the run resolved from its model config, when the API
   * returned `include=model_info`. Null means the run did not ask for them.
   */
  modelInfo?: ModelInfo | null
  /**
   * Quantization the chosen configuration resolved, when it reported one.
   * Null names an unreported mode, not a default.
   */
  precision: {
    weights: string | null
    kvCache: string | null
  }
  /** Commands and input files that reproduce this answer, when the API sent them. */
  debug?: DebugRecord | null
  metadata: {
    modelPath: string
    system: string
    inputTokens: number
    outputTokens: number
    targetTtftMs: number | null
    durationMs: number
  }
  warnings: RecommendWarning[]
}

export interface RecommendErrorResponse {
  requestId: string
  status: 'failed'
  error: {
    code: string
    message: string
  }
}

export type RecommendResponse = RecommendResult | RecommendErrorResponse

export type RecommendProgressEvent = { type: 'completed'; response: RecommendResponse }

// ─── Request ID ──────────────────────────────────────────────────────────────

export function generateRequestId(): string {
  return 'size_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12)
}

// ─── Phase (disagg worker) parsing ───────────────────────────────────────────

/** Shape of a WorkerConfig as returned by the AISimulators gateway. */
interface RawWorkerConfig {
  tp?: number | null
  pp?: number | null
  dp?: number | null
  cp?: number | null
  moe_tp?: number | null
  moe_ep?: number | null
  num_workers?: number | null
  batch_size?: number | null
  memory_gb?: number | null
}

/**
 * True when the model uses expert parallelism. Dense models report moe_tp/moe_ep
 * as null or 1; a value > 1 on either dimension means the experts are split.
 * Used only for labelling (EP/ETP) — NOT for the GPU-count math, where MoE
 * expert dims are laid out within the tp×dp GPUs (they do not add GPUs).
 */
export function isMoeConfig(moeTp: number | null, moeEp: number | null): boolean {
  return (moeTp != null && moeTp > 1) || (moeEp != null && moeEp > 1)
}

const dim = (v: number | null | undefined): number => (v != null && v > 0 ? v : 1)

/**
 * GPUs consumed by a single worker = tp·pp·dp·cp. This mirrors the
 * aisimulate SDK's WORKER_GPU_DIMS = (tp, pp, dp, cp) exactly and applies to
 * both dense and MoE models (for MoE, tp·pp·dp already equals etp·ep·pp; the
 * expert dims do not multiply the GPU count). cp (context parallel) is included
 * — omitting it undercounts prefill pools.
 */
function gpusPerWorker(tp: number, pp: number, dp: number, cp: number): number {
  return tp * pp * dp * cp
}

/** Parse a gateway WorkerConfig into a PhaseConfig, or null if absent. */
function parsePhase(raw: RawWorkerConfig | null | undefined): PhaseConfig | null {
  if (!raw || raw.tp == null) return null
  const tp = dim(raw.tp)
  const pp = dim(raw.pp)
  const dp = dim(raw.dp)
  const cp = dim(raw.cp)
  return {
    workers: raw.num_workers ?? 1,
    gpusPerWorker: gpusPerWorker(tp, pp, dp, cp),
    tensorParallelSize: tp,
    pipelineParallelSize: pp,
    dataParallelSize: dp,
    contextParallelSize: cp,
    moeTensorParallelSize: raw.moe_tp ?? null,
    moeExpertParallelSize: raw.moe_ep ?? null,
    batchSize: raw.batch_size ?? null,
    memoryGb: raw.memory_gb ?? null,
  }
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * Shared request mapping for the min_gpus and pareto paths. Both must send the
 * same workload shape; the objective only changes how the service searches it.
 */
export function baseRequestPayload(request: RecommendRequest): Record<string, unknown> {
  const externalPayload: Record<string, unknown> = {
    model_path: request.model_path,
    system: request.system,
    backend: request.backend ?? 'vllm',
    isl: request.isl,
    osl: request.osl,
    database_mode: request.database_mode ?? 'HYBRID',
    sla_mode: request.sla_mode ?? 'enforce',
  }
  if (request.top_n != null) externalPayload.top_n = request.top_n

  const slaMode = request.sla_mode ?? 'enforce'
  if (slaMode === 'enforce' && request.request_latency == null) {
    // Preserve the long-standing default TPOT for callers that send only a
    // TTFT bound. A demand run (sla_mode=none) never sends either bound.
    if (request.ttft != null) externalPayload.ttft = request.ttft
    externalPayload.tpot = request.tpot ?? 30
  } else {
    if (request.ttft != null) externalPayload.ttft = request.ttft
    if (request.tpot != null) externalPayload.tpot = request.tpot
  }

  if (request.fabric !== undefined) externalPayload.fabric = request.fabric
  if (request.mode != null) externalPayload.mode = request.mode
  if (request.max_seq_len != null) externalPayload.max_seq_len = request.max_seq_len
  if (request.prefill_max_seq_len != null) externalPayload.prefill_max_seq_len = request.prefill_max_seq_len
  if (request.decode_max_seq_len != null) externalPayload.decode_max_seq_len = request.decode_max_seq_len

  if (request.backend_version != null) externalPayload.backend_version = request.backend_version
  if (request.target_request_rate != null) externalPayload.target_request_rate = request.target_request_rate
  if (request.target_concurrency != null) externalPayload.target_concurrency = request.target_concurrency
  if (request.request_latency != null) externalPayload.request_latency = request.request_latency
  if (request.prefix != null) externalPayload.prefix = request.prefix
  if (request.model_config != null) externalPayload.model_config = request.model_config
  if (request.simulator != null) externalPayload.simulator = request.simulator
  if (request.objective) externalPayload.objective = request.objective
  if (request.kv_transfer_bandwidth_gb_per_second != null) {
    externalPayload.kv_transfer_bandwidth_gb_per_second = request.kv_transfer_bandwidth_gb_per_second
  }
  return externalPayload
}

export async function callRecommend(
  request: RecommendRequest,
  options: { timeoutSeconds?: number; signal?: AbortSignal; includeModelInfo?: boolean } = {},
): Promise<RecommendResponse> {
  const requestId = generateRequestId()
  const startTime = performance.now()

  const baseUrl = process.env.AISIMULATORS_GATEWAY_URL
  const timeoutSeconds = gatewayTimeoutSeconds()
  const requestTimeoutSeconds = options.timeoutSeconds ?? timeoutSeconds

  if (!baseUrl) {
    return makeError(requestId, 'AISIM_NOT_CONFIGURED', 'AISimulators API URL is not configured')
  }

  const externalPayload = baseRequestPayload(request)

  if (request.search_strategy === 'single') {
    // A simulator that reports a single-search capability owns one bounded
    // search inside the service. Keep that search inside the gateway timeout
    // instead of letting it run past the caller's deadline.
    const searchBudgetSeconds = Math.min(60, requestTimeoutSeconds - 5)
    if (searchBudgetSeconds < 1) {
      return makeError(
        requestId,
        'AISIM_TIMEOUT',
        'The configured gateway timeout is too short to run a bounded recommendation search.',
      )
    }
    externalPayload.search_budget_seconds = searchBudgetSeconds
  }

  let response: Response
  try {
    const timeoutSignal = AbortSignal.timeout(requestTimeoutSeconds * 1000)
    const signal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal
    // Native AISimulators keeps the detailed memory estimate behind the
    // optional include flag; the sizing result renders that value directly.
    // `debug` adds the commands and input files that reproduce the answer, so
    // the Debug panel can show them beside the request and response.
    const include = ['memory', 'engine', 'debug', ...(options.includeModelInfo ? ['model_info'] : [])]
    const recommendUrl = `${baseUrl}/recommend?include=${include.join(',')}`
    response = await fetch(recommendUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(externalPayload),
      signal,
    })
  } catch (err: unknown) {
    if (options.signal?.aborted) throw err
    const durationMs = Math.round(performance.now() - startTime)
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return makeError(requestId, 'AISIM_TIMEOUT', `The AISimulators API did not respond within ${requestTimeoutSeconds} seconds (waited ${durationMs}ms)`)
    }
    return makeError(requestId, 'AISIM_UNAVAILABLE', 'AISimulators API is unreachable')
  }

  if (!response.ok) {
    let body: unknown = null
    try {
      body = await response.json()
    } catch { /* ignore parse errors */ }
    const parsedDetail = parseErrorDetail(body)
    const detail = parsedDetail?.message ?? `AISimulators API returned HTTP ${response.status}`
    const validationError = parsedDetail?.validation === true

    // Current AISimulators deployments can surface an undersized bounded
    // search as a 500 NoViableParallelConfig. It is a normal signal for the
    // incremental search to try the next GPU window, not a service outage.
    // Keep the message check while older gateways are still in circulation;
    // the service now maps this condition to 422 as well.
    const noViableWindow = detail.includes('NoViableParallelConfig') ||
      detail.includes('no deployment_mode has a viable parallel config')
    const code = noViableWindow
      ? 'AISIM_NO_CONFIGURATION'
      : classifyUpstreamStatus(response.status, detail, {
          validation: validationError,
          code: parsedDetail?.code ?? undefined,
        })
    return makeError(requestId, code, detail)
  }

  let rawData: Record<string, unknown>
  try {
    rawData = await response.json() as Record<string, unknown>
  } catch {
    return makeError(requestId, 'AISIM_INVALID_RESPONSE', 'AISimulators API returned non-JSON response')
  }

  return parseRecommendPayload(rawData, request, requestId, startTime, true)
}

/**
 * Parse one AISimulators recommend payload. Capacity options are parsed by
 * synthesizing a single-config payload for each alternative and reusing this
 * parser, so an option is validated exactly like the primary result.
 */
function parseRecommendPayload(
  rawData: Record<string, unknown>,
  request: RecommendRequest,
  requestId: string,
  startTime: number,
  includeCapacityOptions: boolean,
): RecommendResponse {
  // Provenance is an open identifier: the service may add a simulator without
  // a client release. What matters is that the response identifies the same
  // simulator the caller asked for, so a request is never answered by a
  // different simulator. Older builds that omit the field are accepted as the
  // requested simulator; a response that names an unknown shape is not.
  const responseSimulator = typeof rawData.simulator === 'string' && rawData.simulator.trim().length > 0
    ? rawData.simulator
    : null
  if (rawData.simulator != null && responseSimulator == null) {
    return makeError(
      requestId,
      'AISIM_INVALID_RESPONSE',
      'The API returned an unknown simulator identifier.',
    )
  }
  const requestedSimulator = typeof request.simulator === 'string' && request.simulator.length > 0
    ? request.simulator
    : null
  const actualSimulator = responseSimulator ?? requestedSimulator
  if (actualSimulator == null) {
    return makeError(
      requestId,
      'AISIM_INVALID_RESPONSE',
      'The API did not identify the simulator that produced this recommendation.',
    )
  }
  if (requestedSimulator != null && responseSimulator != null && actualSimulator !== requestedSimulator) {
    return makeError(
      requestId,
      'SIMULATOR_MISMATCH',
      `Requested ${requestedSimulator}, but the API confirmed ${actualSimulator}. No fallback was accepted.`,
    )
  }

  const configs = rawData.configs as Array<Record<string, unknown>> | undefined
  if (!configs || configs.length === 0) {
    return makeError(requestId, 'AISIM_NO_CONFIGURATION', 'No valid GPU configuration found for this model and hardware combination.')
  }

  const best = configs[0]
  const chosenMode = typeof rawData.chosen_mode === 'string' ? rawData.chosen_mode : 'agg'
  const mode: ServingMode = chosenMode.startsWith('disagg') ? 'disagg' : 'agg'
  const simulator = actualSimulator
  const searchSummaryRaw = rawData.search_summary && typeof rawData.search_summary === 'object'
    ? rawData.search_summary as Record<string, unknown>
    : undefined
  const searchSummary: RecommendSearchSummary | undefined = searchSummaryRaw &&
    Array.isArray(searchSummaryRaw.candidate_gpus) && Array.isArray(searchSummaryRaw.evaluated_gpus)
    ? {
        strategy: typeof searchSummaryRaw.strategy === 'string' ? searchSummaryRaw.strategy : 'unknown',
        candidate_gpus: searchSummaryRaw.candidate_gpus.filter((gpu): gpu is number => typeof gpu === 'number'),
        evaluated_gpus: searchSummaryRaw.evaluated_gpus.filter((gpu): gpu is number => typeof gpu === 'number'),
        max_candidates: typeof searchSummaryRaw.max_candidates === 'number' ? searchSummaryRaw.max_candidates : 0,
        configured_max_gpus: typeof searchSummaryRaw.configured_max_gpus === 'number' ? searchSummaryRaw.configured_max_gpus : 0,
        hardware_max_gpus: typeof searchSummaryRaw.hardware_max_gpus === 'number' ? searchSummaryRaw.hardware_max_gpus : 0,
        effective_max_gpus: typeof searchSummaryRaw.effective_max_gpus === 'number' ? searchSummaryRaw.effective_max_gpus : 0,
        time_budget_seconds: typeof searchSummaryRaw.time_budget_seconds === 'number' ? searchSummaryRaw.time_budget_seconds : 0,
        budget_exhausted: searchSummaryRaw.budget_exhausted === true,
        modes_searched: Array.isArray(searchSummaryRaw.modes_searched)
          ? searchSummaryRaw.modes_searched.filter((mode): mode is string => typeof mode === 'string')
          : undefined,
        candidate_configurations: typeof searchSummaryRaw.candidate_configurations === 'number'
          ? searchSummaryRaw.candidate_configurations
          : undefined,
        evaluated_configurations: typeof searchSummaryRaw.evaluated_configurations === 'number'
          ? searchSummaryRaw.evaluated_configurations
          : undefined,
      }
    : undefined

  const demandRaw = rawData.demand && typeof rawData.demand === 'object'
    ? rawData.demand as Record<string, unknown>
    : null
  const perRequestThroughput = request.objective === 'throughput_demand'
    ? demandRaw?.decode_tokens_per_second_per_request
    : best.tokens_per_second_per_user
  const demand: RecommendDemandOutcome | undefined = demandRaw
    ? {
        targetRps: typeof demandRaw.target_rps === 'number' ? demandRaw.target_rps : 0,
        achievedRps: typeof demandRaw.achieved_rps === 'number' ? demandRaw.achieved_rps : null,
        met: demandRaw.met === true,
        observedConcurrency: typeof demandRaw.observed_concurrency === 'number' ? demandRaw.observed_concurrency : null,
        concurrencyBasis: demandRaw.concurrency_basis === 'engine_in_flight' ||
          demandRaw.concurrency_basis === 'estimated_in_flight' ? demandRaw.concurrency_basis : null,
        windowSeconds: typeof demandRaw.window_seconds === 'number' ? demandRaw.window_seconds : null,
        replayWindowSeconds: typeof demandRaw.replay_window_seconds === 'number' ? demandRaw.replay_window_seconds : null,
        replayCompletionRps: typeof demandRaw.replay_completion_rps === 'number' ? demandRaw.replay_completion_rps : null,
        completedRequests: typeof demandRaw.completed_requests === 'number' ? demandRaw.completed_requests : null,
        evaluatedConfigurations: typeof demandRaw.evaluated_configurations === 'number'
          ? demandRaw.evaluated_configurations
          : null,
        bestObservedRps: typeof demandRaw.best_observed_rps === 'number' ? demandRaw.best_observed_rps : null,
        simulator: typeof demandRaw.simulator === 'string' && demandRaw.simulator.length > 0
          ? demandRaw.simulator
          : simulator,
      }
    : undefined
  const concurrencyTargetRaw = rawData.concurrency_target && typeof rawData.concurrency_target === 'object'
    ? rawData.concurrency_target as Record<string, unknown>
    : null
  const concurrencyTarget: RecommendConcurrencyTarget | undefined = concurrencyTargetRaw
    ? {
        requested: typeof concurrencyTargetRaw.requested === 'number' ? concurrencyTargetRaw.requested : 0,
        achieved: typeof concurrencyTargetRaw.achieved === 'number' ? concurrencyTargetRaw.achieved : null,
        met: typeof concurrencyTargetRaw.met === 'boolean' ? concurrencyTargetRaw.met : null,
      }
    : undefined
  const capacityRaw = rawData.capacity && typeof rawData.capacity === 'object'
    ? rawData.capacity as Record<string, unknown>
    : null
  const capacity: RecommendCapacityOutcome | undefined = capacityRaw
    ? {
        targetConcurrency: typeof capacityRaw.target_concurrency === 'number' ? capacityRaw.target_concurrency : 0,
        contextPerSequenceTokens: typeof capacityRaw.context_per_sequence_tokens === 'number'
          ? capacityRaw.context_per_sequence_tokens
          : 0,
        sharedPrefixTokens: typeof capacityRaw.shared_prefix_tokens === 'number'
          ? capacityRaw.shared_prefix_tokens
          : 0,
        capacityTokens: typeof capacityRaw.capacity_tokens === 'number' ? capacityRaw.capacity_tokens : 0,
        capacitySequences: typeof capacityRaw.capacity_sequences === 'number' ? capacityRaw.capacity_sequences : 0,
        fits: capacityRaw.fits === true,
        shortfallSequences: typeof capacityRaw.shortfall_sequences === 'number' ? capacityRaw.shortfall_sequences : null,
        shortfallTokens: typeof capacityRaw.shortfall_tokens === 'number' ? capacityRaw.shortfall_tokens : null,
        minimumGpus: typeof capacityRaw.minimum_gpus === 'number' ? capacityRaw.minimum_gpus : null,
        perRankTokens: typeof capacityRaw.per_rank_tokens === 'number' ? capacityRaw.per_rank_tokens : 0,
        replicas: typeof capacityRaw.replicas === 'number' ? capacityRaw.replicas : 1,
        attentionDp: typeof capacityRaw.attention_dp === 'number' ? capacityRaw.attention_dp : 1,
        evaluatedShapes: typeof capacityRaw.evaluated_shapes === 'number' ? capacityRaw.evaluated_shapes : 0,
        feasibleShapes: typeof capacityRaw.feasible_shapes === 'number' ? capacityRaw.feasible_shapes : 0,
        exhaustive: capacityRaw.exhaustive !== false,
        performanceAvailable: capacityRaw.performance_available === true,
        performanceUnavailableReason: typeof capacityRaw.performance_unavailable_reason === 'string'
          ? capacityRaw.performance_unavailable_reason
          : null,
        mode: capacityRaw.mode === 'disagg' ? 'disagg' : 'agg',
        prefillReplicas: typeof capacityRaw.prefill_replicas === 'number' ? capacityRaw.prefill_replicas : null,
        decodeReplicas: typeof capacityRaw.decode_replicas === 'number' ? capacityRaw.decode_replicas : null,
        prefillGpus: typeof capacityRaw.prefill_gpus === 'number' ? capacityRaw.prefill_gpus : null,
        decodeGpus: typeof capacityRaw.decode_gpus === 'number' ? capacityRaw.decode_gpus : null,
        simulator: typeof capacityRaw.simulator === 'string' && capacityRaw.simulator.length > 0
          ? capacityRaw.simulator
          : simulator,
      }
    : undefined
  const sweepRaw = rawData.sweep && typeof rawData.sweep === 'object'
    ? rawData.sweep as Record<string, unknown>
    : null
  const sweep: RecommendSweepMeta | undefined = sweepRaw
    ? {
        runId: typeof sweepRaw.run_id === 'string' ? sweepRaw.run_id : null,
        algorithm: typeof sweepRaw.algorithm === 'string' ? sweepRaw.algorithm : null,
        seed: typeof sweepRaw.seed === 'number' ? sweepRaw.seed : null,
        maxTrials: typeof sweepRaw.max_trials === 'number' ? sweepRaw.max_trials : null,
        evaluated: typeof sweepRaw.evaluated === 'number' ? sweepRaw.evaluated : null,
        feasible: typeof sweepRaw.feasible === 'number' ? sweepRaw.feasible : null,
        timedOut: typeof sweepRaw.timed_out === 'number' ? sweepRaw.timed_out : null,
        budgetExhausted: sweepRaw.budget_exhausted === true,
        strictSla: typeof sweepRaw.strict_sla === 'boolean' ? sweepRaw.strict_sla : null,
        windowMinGpus: typeof sweepRaw.window_min_gpus === 'number' ? sweepRaw.window_min_gpus : null,
        windowMaxGpus: typeof sweepRaw.window_max_gpus === 'number' ? sweepRaw.window_max_gpus : null,
        evaluatedGpus: Array.isArray(sweepRaw.evaluated_gpus)
          ? sweepRaw.evaluated_gpus.filter((gpu): gpu is number => typeof gpu === 'number')
          : null,
        configuredMaxGpus: typeof sweepRaw.configured_max_gpus === 'number' ? sweepRaw.configured_max_gpus : null,
        effectiveMaxGpus: typeof sweepRaw.effective_max_gpus === 'number' ? sweepRaw.effective_max_gpus : null,
        modesSearched: Array.isArray(sweepRaw.modes_searched)
          ? sweepRaw.modes_searched.filter((mode): mode is ServingMode => mode === 'agg' || mode === 'disagg')
          : null,
      }
    : undefined

  const rawTotalGpusNeeded = (best.total_gpus_needed as number) ?? 0
  const rawReplicasNeeded = (best.replicas_needed as number) ?? 0

  const prefill = parsePhase(best.prefill_config as RawWorkerConfig | undefined)
  const decode = parsePhase(best.decode_config as RawWorkerConfig | undefined)
  const encode = parsePhase(best.encode_config as RawWorkerConfig | undefined)

  const tp = dim(best.tp as number | undefined)
  const pp = dim(best.pp as number | undefined)
  const dp = dim(best.dp as number | undefined)
  const cp = dim(best.cp as number | undefined)
  const moeTp = (best.moe_tp as number | null) ?? null
  const moeEp = (best.moe_ep as number | null) ?? null
  const batchSize = (best.bs as number | null) ?? null

  let gpusPerReplica: number
  let replicasNeeded: number
  if (mode === 'disagg') {
    // A replica is one prefill/decode(/encode) set: sum of workers × gpus/worker.
    gpusPerReplica = [prefill, decode, encode].reduce(
      (sum, phase) => sum + (phase ? phase.workers * phase.gpusPerWorker : 0),
      0,
    )
    replicasNeeded = Number.isFinite(rawReplicasNeeded) && rawReplicasNeeded > 0
      ? Math.ceil(rawReplicasNeeded)
      : 1
  } else {
    // Agg: GPUs per replica are the parallelism product. Older gateway builds
    // reported cluster-wide `used_gpus` as num_total_gpus, so deriving this
    // from the topology prevents a multi-replica recommendation from being
    // multiplied a second time by the cost calculator.
    const parallelismProduct = gpusPerWorker(tp, pp, dp, cp)
    replicasNeeded = Number.isFinite(rawReplicasNeeded) && rawReplicasNeeded > 0
      ? Math.ceil(rawReplicasNeeded)
      : rawTotalGpusNeeded > 0
        ? Math.max(Math.ceil(rawTotalGpusNeeded / parallelismProduct), 1)
        : 1
    const derivedPerReplica = rawTotalGpusNeeded > 0
      ? Math.max(Math.ceil(rawTotalGpusNeeded / replicasNeeded), 1)
      : parallelismProduct
    const hasTopology = best.tp != null || best.pp != null || best.dp != null || best.cp != null
    gpusPerReplica = hasTopology ? parallelismProduct : derivedPerReplica
  }

  const totalGpusNeeded = Number.isFinite(rawTotalGpusNeeded) && rawTotalGpusNeeded > 0
    ? Math.ceil(rawTotalGpusNeeded)
    : gpusPerReplica * replicasNeeded
  const topologyClusterGpus = gpusPerReplica * replicasNeeded
  if (totalGpusNeeded !== topologyClusterGpus) {
    return makeError(
      requestId,
      'AISIM_INVALID_RESPONSE',
      `AISimulators returned inconsistent GPU topology: cluster total ${totalGpusNeeded} does not equal ${gpusPerReplica} GPUs per replica x ${replicasNeeded} replicas.`,
    )
  }

  const durationMs = Math.round(performance.now() - startTime)

  // AISimulators candidate metrics describe the complete candidate cluster:
  // output_throughput_tok_s_per_gpu * used_gpus equals output_throughput_tok_s.
  // Do not multiply them by replicas again. The capacity calculator divides
  // this cluster value by replicas to obtain one scalable replica's capacity.
  const clusterConcurrency = Math.round((best.concurrency as number) ?? 0)
  const clusterTokensPerSecond = (best.tokens_per_second as number) ?? 0
  const ttftLatencyMs = (best.ttft as number) ?? 0
  const tpotMs = (best.tpot as number) ?? 0
  const requestLatencyMs = (best.request_latency as number) ?? 0
  const memoryBreakdown = best.memory_breakdown as Record<string, unknown> | undefined
  const bytes = (field: string): number => {
    const value = memoryBreakdown?.[field]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  }
  const memoryBreakdownGb = memoryBreakdown
    ? {
        weightsGb: bytes('weights_bytes') / (1024 ** 3),
        kvCacheGb: bytes('kv_cache_bytes') / (1024 ** 3),
        overheadGb: (bytes('activations_bytes') + bytes('runtime_overhead_bytes') + bytes('comm_overhead_bytes')) / (1024 ** 3),
      }
    : null
  const memoryFromBreakdown = memoryBreakdown
    ? (memoryBreakdownGb!.weightsGb + memoryBreakdownGb!.kvCacheGb + memoryBreakdownGb!.overheadGb)
    : 0
  const memoryGb = typeof best.memory === 'number' && Number.isFinite(best.memory)
    ? best.memory
    : memoryFromBreakdown
  const memoryAvailable = typeof best.memory === 'number' || memoryBreakdown != null

  // The chosen configuration names the engine release and the quantization it
  // resolved. Both are reported facts used by saved comparisons; an absent
  // value stays null rather than being filled from the request or a default.
  const reportedText = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
  const bestProvenance = best.provenance && typeof best.provenance === 'object'
    ? best.provenance as Record<string, unknown>
    : null
  const engineVersion = reportedText(best.backend_version) ?? reportedText(bestProvenance?.engine_version)
  const precision = {
    weights: reportedText(best.gemm),
    kvCache: reportedText(best.kvcache),
  }
  const fabric = reportedText(best.fabric)

  const isCapacityObjective = request.objective === 'concurrency_capacity'
  const requiredValues = [
    totalGpusNeeded,
    gpusPerReplica,
    replicasNeeded,
  ]
  // Capacity is decided by the KV estimate, not by a replay. Its performance
  // fields are informational and may legitimately be absent.
  if (!isCapacityObjective) requiredValues.push(clusterTokensPerSecond)
  // A demand or capacity run has no latency SLA, so latency columns are
  // informational and must not make an otherwise usable sizing result fail
  // validation.
  if ((request.sla_mode ?? 'enforce') === 'enforce' && !isCapacityObjective) {
    requiredValues.push(ttftLatencyMs, tpotMs)
  }
  if (requiredValues.some(value => !Number.isFinite(value) || value <= 0)) {
    return makeError(
      requestId,
      'AISIM_INVALID_RESPONSE',
      'AISimulators returned an incomplete recommendation without positive GPU, throughput, TTFT, and TPOT values.',
    )
  }

  const missesLatencyTarget = (request.sla_mode ?? 'enforce') === 'none'
    ? false
    : request.request_latency != null
      ? !Number.isFinite(requestLatencyMs) || requestLatencyMs <= 0 || requestLatencyMs > request.request_latency
      : ttftLatencyMs > (request.ttft ?? Number.POSITIVE_INFINITY) ||
        tpotMs > (request.tpot ?? 30)
  if (missesLatencyTarget) {
    return makeError(
      requestId,
      'AISIM_NO_CONFIGURATION',
      'AISimulators did not return a configuration that satisfies the requested latency targets.',
    )
  }
  // The service rejects a closed-loop request whose winning replay could not
  // fill the target. If a response still says so, refuse to present it as a
  // sizing answer instead of labelling an undersized cluster as the target.
  if (concurrencyTarget?.met === false) {
    return makeError(
      requestId,
      'AISIM_NO_CONFIGURATION',
      `AISimulators returned ${concurrencyTarget.achieved ?? 'no'} concurrent users for a target of ${concurrencyTarget.requested}; no configuration sustained the requested concurrency.`,
    )
  }

  return {
    requestId,
    status: 'completed',
    simulator,
    searchSummary,
    demand,
    concurrencyTarget,
    capacity,
    capacityOptions: includeCapacityOptions
      ? parseCapacityOptions(rawData, request, requestId, startTime)
      : undefined,
    sweep,
    fabric,
    debug: parseDebugRecord(rawData.debug),
    mode,
    recommendation: {
      gpusNeeded: totalGpusNeeded,
      gpusPerReplica,
      totalGpus: gpusPerReplica,
      replicasNeeded,
      tensorParallelSize: tp,
      pipelineParallelSize: pp,
      dataParallelSize: dp,
      contextParallelSize: cp,
      moeTensorParallelSize: moeTp,
      moeExpertParallelSize: moeEp,
      batchSize,
    },
    phases: { prefill, decode, encode },
    performance: {
      ttftLatencyMs,
      tpotMs,
      requestLatencyMs,
      concurrency: clusterConcurrency,
    },
    throughput: {
      tokensPerSecond: clusterTokensPerSecond,
      tokensPerSecondPerGpu: (best.tokens_per_second_per_gpu as number) ?? 0,
      tokensPerSecondPerUser: typeof perRequestThroughput === 'number' &&
        Number.isFinite(perRequestThroughput) ? perRequestThroughput : null,
    },
    memory: {
      value: memoryGb,
      unit: 'GB',
      breakdown: memoryBreakdownGb,
    },
    memoryAvailable,
    engineVersion,
    engine: parseEngineSection(best.engine),
    modelInfo: parseModelInfo(rawData.model_info),
    precision,
    metadata: {
      modelPath: request.model_path,
      system: request.system,
      inputTokens: request.isl,
      outputTokens: request.osl,
      targetTtftMs: request.ttft ?? null,
      durationMs,
    },
    warnings: Array.isArray(best.warnings)
      ? best.warnings
          .filter((warning): warning is string => typeof warning === 'string')
          .map(message => ({ code: 'SIMULATOR_WARNING', message }))
      : [],
  }
}

function parseCapacityOptions(
  rawData: Record<string, unknown>,
  request: RecommendRequest,
  requestId: string,
  startTime: number,
): RecommendCapacityOption[] | undefined {
  if (request.objective !== 'concurrency_capacity') return undefined
  const rawOptions = rawData.capacity_options
  if (!Array.isArray(rawOptions)) return undefined

  const roles = new Set<CapacityOptionRole>([
    'minimum',
    'same_gpus',
    'larger',
    'disaggregated',
    'shortfall',
  ])
  const options: RecommendCapacityOption[] = []
  rawOptions.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return
    const entry = raw as Record<string, unknown>
    const config = entry.config
    const rawCapacity = entry.capacity
    if (!config || typeof config !== 'object' || !rawCapacity || typeof rawCapacity !== 'object') return
    const parsed = parseRecommendPayload(
      {
        configs: [config],
        chosen_mode:
          typeof (config as Record<string, unknown>).mode === 'string'
            ? (config as Record<string, unknown>).mode
            : 'agg',
        simulator: rawData.simulator,
        capacity: rawCapacity,
      },
      request,
      requestId,
      startTime,
      false,
    )
    if (parsed.status !== 'completed' || parsed.capacity == null) return
    const roleValue = entry.role
    const role: CapacityOptionRole =
      typeof roleValue === 'string' && roles.has(roleValue as CapacityOptionRole)
        ? (roleValue as CapacityOptionRole)
        : 'larger'
    options.push({
      optionId: typeof entry.option_id === 'string' ? entry.option_id : `option-${index + 1}`,
      rank: typeof entry.rank === 'number' ? entry.rank : index + 1,
      role,
      gpusOverMinimum: typeof entry.gpus_over_minimum === 'number' ? entry.gpus_over_minimum : 0,
      capacity: parsed.capacity,
      result: parsed,
    })
  })
  return options.length > 0 ? options : undefined
}

// ─── Pareto sweep ────────────────────────────────────────────────────────────

export interface ParetoResult {
  status: 'completed'
  /** Simulator that produced the sweep, as reported by the API. */
  simulator: string
  candidates: Candidate[]
  views: CandidateViews | null
  sweep: FrontierSweep | null
  /** The decision stage's prediction, when the service reported one. */
  front: DecisionFrontReport | null
  /** Commands and input files that reproduce the sweep, when the API sent them. */
  debug?: DebugRecord | null
  /** Architecture facts resolved for the swept model, when requested. */
  modelInfo?: ModelInfo | null
}

export interface ParetoErrorResponse {
  status: 'failed'
  error: { code: string; message: string }
}

export type ParetoResponse = ParetoResult | ParetoErrorResponse

/**
 * Run one bounded Pareto sweep and return the candidate ledger plus the
 * simulator-computed views. This is a companion to a normal sizing request —
 * it never replaces or substitutes for the min_gpus recommendation.
 */
export async function callPareto(
  request: RecommendRequest,
  options: { timeoutSeconds?: number; signal?: AbortSignal; includeModelInfo?: boolean } = {},
): Promise<ParetoResponse> {
  // Whether a simulator can sweep a frontier is its own capability. The caller
  // gates the action on the catalog's `objectives`; an unsupported request is
  // sent through so the service returns its explicit rejection instead of this
  // adapter substituting a different simulator or inventing a refusal.
  const baseUrl = process.env.AISIMULATORS_GATEWAY_URL
  const requestTimeoutSeconds = options.timeoutSeconds ?? gatewayTimeoutSeconds()
  if (!baseUrl) {
    return {
      status: 'failed',
      error: { code: 'AISIM_NOT_CONFIGURED', message: 'AISimulators API URL is not configured' },
    }
  }

  const basePayload = baseRequestPayload(request)
  // A Pareto sweep drives its own load. Strip the primary request's load target
  // and, in demand mode, its absent latency bounds; the sweep is strict-SLA
  // only when the primary request enforced one.
  delete basePayload.target_request_rate
  delete basePayload.target_concurrency
  if ((request.sla_mode ?? 'enforce') === 'none') {
    delete basePayload.ttft
    delete basePayload.tpot
    delete basePayload.request_latency
  }
  // A single-search simulator owns one bounded sweep inside the service, so
  // keep that sweep inside the gateway timeout. This is a capability hint, not
  // a simulator identity check.
  if (request.search_strategy === 'single') {
    // The service declares an integer whole-second budget; a fractional
    // caller timeout must not produce a fractional (rejected) request field.
    const searchBudgetSeconds = Math.floor(Math.min(60, requestTimeoutSeconds - 5))
    if (searchBudgetSeconds < 1) {
      return {
        status: 'failed',
        error: {
          code: 'AISIM_TIMEOUT',
          message: 'The configured gateway timeout is too short to run a bounded Pareto sweep.',
        },
      }
    }
    basePayload.search_budget_seconds = searchBudgetSeconds
  }
  let response: Response
  try {
    const include = ['engine', 'debug', ...(options.includeModelInfo ? ['model_info'] : [])]
    response = await fetch(`${baseUrl}/recommend?include=${include.join(',')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...basePayload, objective: 'pareto' }),
      signal: options.signal
        ? AbortSignal.any([AbortSignal.timeout(requestTimeoutSeconds * 1000), options.signal])
        : AbortSignal.timeout(requestTimeoutSeconds * 1000),
    })
  } catch (err: unknown) {
    if (options.signal?.aborted) throw err
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return {
        status: 'failed',
        error: { code: 'AISIM_TIMEOUT', message: `The Pareto sweep did not finish within ${requestTimeoutSeconds} seconds.` },
      }
    }
    return {
      status: 'failed',
      error: { code: 'AISIM_UNAVAILABLE', message: 'The AISimulators API is unreachable.' },
    }
  }

  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    // Fall through to the status-based error below.
  }

  if (!response.ok) {
    const parsedDetail = parseErrorDetail(body)
    const detail = parsedDetail?.message
      ?? (isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
        ? body.error.message
        : `Pareto sweep failed (${response.status})`)
    const validationError = parsedDetail?.validation === true
    const code = classifyUpstreamStatus(response.status, detail, {
      validation: validationError,
      code: parsedDetail?.code ?? undefined,
    })
    return { status: 'failed', error: { code, message: detail } }
  }

  const parsed = parseFrontierBody(body)
  if (parsed === null) {
    return {
      status: 'failed',
      error: {
        code: 'SIMULATOR_MISMATCH',
        message: 'The API did not identify the Pareto sweep simulator.',
      },
    }
  }
  if (request.simulator != null && parsed.simulator !== request.simulator) {
    return {
      status: 'failed',
      error: {
        code: 'SIMULATOR_MISMATCH',
        message: `Requested ${request.simulator}, but the API confirmed ${parsed.simulator}. No fallback was accepted.`,
      },
    }
  }

  return {
    status: 'completed',
    simulator: parsed.simulator,
    candidates: parsed.candidates,
    views: parsed.views,
    sweep: parsed.sweep,
    front: parsed.front,
    debug: parsed.debug,
    modelInfo: parsed.modelInfo,
  }
}

/**
 * Helpers for the server-side recommend proxy. The SSE route emits one
 * `completed` event; the service owns the GPU search window, so the browser
 * never replays windows or forwards candidate bounds.
 */

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeError(requestId: string, code: string, message: string): RecommendErrorResponse {
  return { requestId, status: 'failed', error: { code, message } }
}

/**
 * Read a FastAPI error `detail`.
 *
 * A string is a domain message, such as "No configuration meets the specified
 * requirements." A list is a Pydantic request-validation failure, which means
 * the request we built was malformed rather than the workload infeasible — the
 * two must not collapse into the same "no configuration" state.
 */
function parseErrorDetail(body: unknown): {
  message: string
  validation: boolean
  code: string | null
} | null {
  if (!isRecord(body)) return null
  // A ConfigIQ gateway normalizes failures as { error: { code, message } };
  // the AISimulators service itself sends FastAPI's { detail } and adds a
  // top-level `code` when it classified the condition. Read all three so a
  // forwarded response keeps both the explanation and the code.
  if (isRecord(body.error)) {
    const message = body.error.message
    if (typeof message === 'string' && message.length > 0) {
      return {
        message,
        validation: false,
        code: typeof body.error.code === 'string' ? body.error.code : null,
      }
    }
  }
  const raw = body.detail
  if (typeof raw === 'string' && raw.length > 0) {
    return {
      message: raw,
      validation: false,
      code: typeof body.code === 'string' ? body.code : null,
    }
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (!isRecord(item)) return null
        const location = Array.isArray(item.loc)
          ? item.loc.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number').join('.')
          : ''
        const message = typeof item.msg === 'string' ? item.msg : null
        if (message == null) return null
        return location ? `${location}: ${message}` : message
      })
      .filter((part): part is string => part != null)
    return {
      message: parts.length > 0 ? parts.join('; ') : 'Request validation failed',
      validation: true,
      code: null,
    }
  }
  return null
}
