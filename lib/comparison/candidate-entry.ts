import type { EngineField, EngineRole } from '../api/engine'
import type { ModelInfo } from '../api/model-info'
import { displayCandidateName } from '../pareto/format'
import type { Candidate, CandidateTopology } from '../types/pareto'
import type { DeploymentShape } from '../deployment-cost/deployment'
import { costingFigures, deploymentShapeOf, type EntryCosting } from './cost'
import { finite, newComparisonId } from './entry-common'
import { quantizationLabel } from './recommend-entry'
import type {
  ComparisonCandidateEntry,
  ComparisonFigures,
  ComparisonTopology,
} from './types'

/**
 * Project one Pareto sweep row into a comparison snapshot.
 *
 * A candidate is measured, but it is not a sizing result: the sweep reports
 * the limits, latency, and objectives it evaluated and no goal, memory block,
 * or resident concurrency. Every absent figure stays null so the saved row says
 * "not reported" instead of borrowing the sizing target or filling a zero.
 *
 * Memory is the one figure that is still obtainable: the saved engine limits
 * are enough for the memory endpoint to size the pool. That happens when the
 * saved results are opened (see `memory-backfill.ts`), not at save time.
 */

function dimension(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null
}

/**
 * One reported metric, accepting the spellings the service has published for
 * the same quantity. The first finite value wins; nothing is derived here.
 */
function metric(candidate: Candidate, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = finite(candidate.metrics[key])
    if (value != null) return value
  }
  return null
}

function phase(tp: unknown, pp: unknown, workers: unknown) {
  const width = dimension(tp)
  const count = dimension(workers)
  // The sweep omits a width of one, so an absent pipeline width is one. A
  // missing tensor width or worker count is not reported, and the whole phase
  // stays unavailable rather than being guessed.
  if (width == null || count == null) return null
  return { tp: width, pp: dimension(pp) ?? 1, workers: count }
}

function comparisonTopology(candidate: Candidate): ComparisonTopology {
  const topology: CandidateTopology = candidate.topology
  if (candidate.mode === 'disagg') {
    return {
      tp: null,
      pp: null,
      replicas: null,
      prefill: phase(topology.prefill_tp, topology.prefill_pp, topology.prefill_replicas),
      decode: phase(topology.decode_tp, topology.decode_pp, topology.decode_replicas),
    }
  }
  return {
    tp: dimension(topology.tp),
    pp: dimension(topology.pp),
    replicas: dimension(topology.replicas),
    prefill: null,
    decode: null,
  }
}

function fieldLabel(field: EngineField | undefined): string | null {
  const value = field?.value
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/** The precision the evaluated engine limits reported, for the roles that ran. */
function precisionFromEngine(candidate: Candidate): { weightPrecision: string; kvPrecision: string } {
  const engine = candidate.engine
  const roles: (EngineRole | null)[] = engine == null
    ? []
    : candidate.mode === 'disagg'
      ? [engine.prefill, engine.decode]
      : [engine.agg]
  const reported = (pick: (role: EngineRole) => string | null): string => {
    const values = roles
      .filter((role): role is EngineRole => role != null)
      .map(pick)
      .filter((value): value is string => value != null)
    const distinct = [...new Set(values)]
    if (distinct.length === 0) return 'not reported'
    return distinct.map(value => quantizationLabel(value)).join(' · ')
  }
  return {
    weightPrecision: reported(role => fieldLabel(role.quantization)),
    kvPrecision: reported(role => fieldLabel(role.kv_cache_dtype)),
  }
}

/**
 * The deployment a sweep row describes, for pricing it. The replica count and
 * width come from the topology the sweep reported; a row that does not report
 * them is priced as one replica of every GPU it used.
 */
export function candidateDeploymentShape(candidate: Candidate, system: string, gpus: number): DeploymentShape | null {
  return deploymentShapeOf({ system, topology: comparisonTopology(candidate), figures: { gpus } as ComparisonFigures })
}

export interface CandidateEntryInput {
  /** Shared-view link of the sweep that produced the row. */
  link: string
  model: string
  /** Catalog system identifier, as sent to the API. */
  system: string
  systemLabel: string
  /** Backend the submitted request named, when it named one. */
  backend: string | null
  backendVersion: string | null
  /** Workload the sweep was submitted for. */
  workload: { isl: number; osl: number }
  /** GPUs the candidate reported using; the caller checks it is positive. */
  gpus: number
  /** How the deployment was priced; null when no costing was available. */
  costing?: EntryCosting | null
  candidate: Candidate
  /** Architecture facts the sweep reported for this model, when requested. */
  modelInfo?: ModelInfo | null
  /** The model's config.json when the sweep supplied one. */
  deploymentModelConfigData?: Record<string, unknown> | null
  /** Overrides for tests; the page uses the current time and a fresh id. */
  now?: Date
  id?: string
}

export function buildCandidateEntry({
  link,
  model,
  system,
  systemLabel,
  backend,
  backendVersion,
  workload,
  gpus,
  costing = null,
  candidate,
  modelInfo = null,
  deploymentModelConfigData = null,
  now = new Date(),
  id = newComparisonId(),
}: CandidateEntryInput): ComparisonCandidateEntry {
  const performance = precisionFromEngine(candidate)
  const figures: ComparisonFigures = {
    gpus,
    ttftMs: metric(candidate, 'mean_ttft_ms', 'ttft_ms'),
    tpotMs: metric(candidate, 'mean_tpot_ms', 'tpot_ms', 'itl_ms'),
    requestLatencyMs: metric(candidate, 'mean_e2e_latency_ms', 'e2e_latency_ms', 'request_latency_ms', 'request_latency'),
    // A sweep does not report the load it chose, so a total can only be
    // recorded when the candidate itself published one.
    tokensPerSecond: metric(candidate, 'output_throughput_tok_s', 'tokens_per_second'),
    tokensPerSecondPerGpu: finite(candidate.objectives?.throughput_per_gpu),
    tokensPerSecondPerUser: finite(candidate.objectives?.throughput_per_user),
    // The sweep reports no memory; the saved-results page completes the
    // weights and per-request KV from the saved engine limits. The rest need a
    // load the sweep does not report.
    weightMemoryGb: null,
    kvCachePerRequestMb: null,
    kvCacheUsedGb: null,
    totalVramGb: null,
    ...costingFigures(costing),
  }

  const modelName = model.split('/').filter(Boolean).pop() ?? model

  return {
    kind: 'candidate',
    id,
    savedAt: now.toISOString(),
    name: `${modelName} · ${systemLabel} · ${displayCandidateName(candidate)}`,
    link,
    model,
    system,
    systemLabel,
    simulator: candidate.simulator,
    engineVersion: candidate.engine?.backend_version ?? null,
    backend: candidate.engine?.backend ?? backend,
    backendVersion,
    candidateId: candidate.candidate_id,
    mode: typeof candidate.mode === 'string' && candidate.mode.length > 0 ? candidate.mode : null,
    workload: {
      isl: workload.isl,
      osl: workload.osl,
      concurrency: null,
      ...performance,
    },
    topology: comparisonTopology(candidate),
    figures,
    costBasis: costing?.basis ?? null,
    modelInfo,
    deployment: candidate.engine
      ? { engine: candidate.engine, modelConfigData: deploymentModelConfigData ?? null }
      : null,
  }
}
