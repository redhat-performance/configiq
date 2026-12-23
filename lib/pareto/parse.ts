import type {
  Candidate,
  CandidateObjectives,
  CandidateStatus,
  CandidateTopology,
  CandidateViews,
  DecisionFrontArtifact,
  DecisionFrontBasis,
  DecisionFrontCertification,
  DecisionFrontCoverage,
  DecisionFrontDimension,
  DecisionFrontMembership,
  DecisionFrontPoint,
  DecisionFrontReport,
  FrontierSweep,
} from '../types/pareto'
import { parseEngineSection } from '../api/engine'
import { parseModelInfo, type ModelInfo } from '../api/model-info'
import { parseDebugRecord, type DebugRecord } from '../debug/types'

const CANDIDATE_STATUSES: ReadonlySet<string> = new Set([
  'feasible',
  'infeasible',
  'unsupported',
  'timed_out',
  'failed',
  'resource_limited',
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseObjectives(value: unknown): CandidateObjectives | null {
  if (!isRecord(value)) return null
  if (
    typeof value.throughput_per_user !== 'number' ||
    typeof value.throughput_per_gpu !== 'number'
  ) {
    return null
  }
  const objectives: CandidateObjectives = {
    throughput_per_user: value.throughput_per_user,
    throughput_per_gpu: value.throughput_per_gpu,
  }
  for (const [key, raw] of Object.entries(value)) {
    if (key !== 'throughput_per_user' && key !== 'throughput_per_gpu' && typeof raw === 'number') {
      objectives[key] = raw
    }
  }
  return objectives
}

function parseMetrics(value: unknown): Record<string, number | null> {
  if (!isRecord(value)) return {}
  const metrics: Record<string, number | null> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'number' || raw === null) metrics[key] = raw
  }
  return metrics
}

/**
 * Parse one ledger record without inventing values. A record whose status is
 * unknown is dropped rather than relabelled: the UI must not present a made-up
 * state as simulator output.
 */
export function parseCandidate(value: unknown, bodySimulator: string): Candidate | null {
  if (!isRecord(value)) return null
  const status = value.status
  if (typeof status !== 'string' || !CANDIDATE_STATUSES.has(status)) return null
  if (typeof value.candidate_id !== 'string' || value.candidate_id.length === 0) return null

  const topology: CandidateTopology = isRecord(value.topology)
    ? (value.topology as CandidateTopology)
    : {}
  const mode = typeof value.mode === 'string' && value.mode.length > 0
    ? value.mode
    : typeof topology.deployment_mode === 'string'
      ? topology.deployment_mode
      : 'agg'

  return {
    candidate_id: value.candidate_id,
    status: status as CandidateStatus,
    reason_category: typeof value.reason_category === 'string' ? value.reason_category : null,
    mode,
    topology,
    used_gpus: typeof value.used_gpus === 'number' ? value.used_gpus : null,
    metrics: parseMetrics(value.metrics),
    objectives: parseObjectives(value.objectives),
    transfer_delay_modeled: value.transfer_delay_modeled === true,
    provenance_sources: Array.isArray(value.provenance_sources)
      ? value.provenance_sources.filter((source): source is string => typeof source === 'string')
      : [],
    simulator: typeof value.simulator === 'string' && value.simulator.length > 0
      ? value.simulator
      : bodySimulator,
    // Preserve the limits the service reported. A row without them stays
    // without them; the deploy action is what becomes unavailable.
    engine: parseEngineSection(value.engine),
  }
}

export function parseViews(value: unknown): CandidateViews | null {
  if (!isRecord(value)) return null
  const ids = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
  return {
    pareto_front: ids(value.pareto_front),
    top_n: ids(value.top_n),
  }
}

const DECISION_FRONT_BASES: ReadonlySet<string> = new Set([
  'simulated',
  'estimated',
  'not_simulated',
])

function parseDecisionFrontMembership(value: unknown): DecisionFrontMembership | null {
  if (!isRecord(value)) return null
  if (typeof value.answered !== 'boolean' || typeof value.on_front !== 'boolean') return null
  if (typeof value.front_score !== 'number' || !Number.isFinite(value.front_score)) return null
  return {
    answered: value.answered,
    estimated: value.estimated === true,
    on_front: value.on_front,
    front_score: value.front_score,
  }
}

function parseDecisionFrontPoint(value: unknown): DecisionFrontPoint | null {
  if (!isRecord(value)) return null
  if (typeof value.name !== 'string' || value.name.trim().length === 0) return null
  const basis = value.basis
  if (typeof basis !== 'string' || !DECISION_FRONT_BASES.has(basis)) return null
  const fronts: Record<string, DecisionFrontMembership> = {}
  if (isRecord(value.fronts)) {
    for (const [front, raw] of Object.entries(value.fronts)) {
      const membership = parseDecisionFrontMembership(raw)
      if (membership !== null) fronts[front] = membership
    }
  }
  return {
    name: value.name,
    basis: basis as DecisionFrontBasis,
    estimated_because: typeof value.estimated_because === 'string'
      ? value.estimated_because
      : null,
    excluded: typeof value.excluded === 'string' ? value.excluded : null,
    fronts,
  }
}

function parseDecisionFrontCoverage(value: unknown): DecisionFrontCoverage | null {
  if (!isRecord(value)) return null
  const integer = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isInteger(raw) ? raw : null
  const bound = value.bound
  const trainingPairs = integer(value.training_pairs)
  const pairs = integer(value.pairs)
  const certified = integer(value.certified)
  const dominancePairs = integer(value.dominance_pairs)
  const certifiedDominance = integer(value.certified_dominance)
  if (
    trainingPairs === null
    || pairs === null
    || certified === null
    || dominancePairs === null
    || certifiedDominance === null
    || typeof value.coverage !== 'number'
    || !Number.isFinite(value.coverage)
    || (bound !== null && bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound)))
  ) {
    return null
  }
  return {
    bound: typeof bound === 'number' && Number.isFinite(bound) ? bound : null,
    training_pairs: trainingPairs,
    pairs,
    certified,
    coverage: value.coverage,
    dominance_pairs: dominancePairs,
    certified_dominance: certifiedDominance,
  }
}

function parseDecisionFrontCertification(value: unknown): DecisionFrontCertification | null {
  if (!isRecord(value) || typeof value.available !== 'boolean') return null
  const fronts: Record<string, DecisionFrontCoverage> = {}
  if (isRecord(value.fronts)) {
    for (const [front, raw] of Object.entries(value.fronts)) {
      const coverage = parseDecisionFrontCoverage(raw)
      if (coverage !== null) fronts[front] = coverage
    }
  }
  const alpha = value.alpha
  return {
    available: value.available,
    alpha: typeof alpha === 'number' && Number.isFinite(alpha) ? alpha : null,
    fronts,
  }
}

const DECISION_FRONT_CLASSES: ReadonlySet<string> = new Set(['a', 'b', 'c'])

function parseDecisionFrontDimension(value: unknown): DecisionFrontDimension | null {
  if (!isRecord(value)) return null
  if (typeof value.name !== 'string' || value.name.trim().length === 0) return null
  const dimensionClass = value.class
  if (typeof dimensionClass !== 'string' || !DECISION_FRONT_CLASSES.has(dimensionClass)) {
    return null
  }
  return {
    name: value.name,
    class: dimensionClass as DecisionFrontDimension['class'],
    note: typeof value.note === 'string' ? value.note : null,
  }
}

function parseDecisionFrontArtifact(value: unknown): DecisionFrontArtifact | null {
  if (!isRecord(value)) return null
  const roleCounts: Record<string, number> = {}
  if (isRecord(value.role_counts)) {
    for (const [role, raw] of Object.entries(value.role_counts)) {
      if (typeof raw === 'number' && Number.isInteger(raw)) roleCounts[role] = raw
    }
  }
  const features = value.features
  return {
    dir: typeof value.dir === 'string' ? value.dir : null,
    training_data_hash: typeof value.training_data_hash === 'string'
      ? value.training_data_hash
      : null,
    writer_commit: typeof value.writer_commit === 'string' ? value.writer_commit : null,
    role_counts: roleCounts,
    features: typeof features === 'number' && Number.isInteger(features) ? features : null,
  }
}

/**
 * Parse the optional decision-stage report. Its prediction is separate from the
 * measured frontier; a malformed or absent report yields null rather than a
 * repaired one, and an unavailable report keeps the service's reason.
 */
export function parseDecisionFront(value: unknown): DecisionFrontReport | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value) || typeof value.available !== 'boolean') return null
  const reason = typeof value.reason === 'string' ? value.reason : null
  if (!value.available) {
    return {
      available: false,
      reason,
      epsilon: null,
      points: [],
      certification: null,
      artifact: null,
      extrapolated: false,
      dimensions: [],
      front_basis: null,
    }
  }
  if (typeof value.epsilon !== 'number' || !Number.isFinite(value.epsilon)) return null
  if (!Array.isArray(value.points)) return null
  const points = value.points.map(parseDecisionFrontPoint)
  if (points.some((point): point is null => point === null)) return null
  const rawDimensions = value.dimensions
  if (rawDimensions !== undefined && !Array.isArray(rawDimensions)) return null
  const dimensions = (rawDimensions ?? []).map(parseDecisionFrontDimension)
  if (dimensions.some((dimension): dimension is null => dimension === null)) return null
  if (value.extrapolated !== undefined && typeof value.extrapolated !== 'boolean') return null
  return {
    available: true,
    reason,
    epsilon: value.epsilon,
    points: points as DecisionFrontPoint[],
    certification: parseDecisionFrontCertification(value.certification),
    artifact: parseDecisionFrontArtifact(value.artifact),
    extrapolated: value.extrapolated === true,
    dimensions: dimensions as DecisionFrontDimension[],
    front_basis: value.front_basis === 'simulator' ? 'simulator' : null,
  }
}

export function parseSweep(value: unknown): FrontierSweep | null {
  if (!isRecord(value)) return null
  const number = (raw: unknown): number | null => (typeof raw === 'number' ? raw : null)
  return {
    maxTrials: number(value.max_trials),
    evaluated: number(value.evaluated),
    budgetExhausted: value.budget_exhausted === true,
    strictSla: typeof value.strict_sla === 'boolean' ? value.strict_sla : null,
    algorithm: typeof value.algorithm === 'string' ? value.algorithm : null,
    seed: number(value.seed),
    windowMinGpus: number(value.window_min_gpus),
    windowMaxGpus: number(value.window_max_gpus),
    modesSearched: Array.isArray(value.modes_searched)
      ? value.modes_searched.filter(
          (mode): mode is 'agg' | 'disagg' => mode === 'agg' || mode === 'disagg',
        )
      : null,
    skippedExact: number(value.skipped_exact),
    skippedScreened: number(value.skipped_screened),
    skippedUnrun: number(value.skipped_unrun),
    anchorConcurrency: Array.isArray(value.anchor_concurrency)
      ? value.anchor_concurrency.filter((level): level is number => typeof level === 'number')
      : null,
  }
}

/**
 * Parse the candidate ledger, views, and sweep facts from a Pareto response.
 *
 * The response must name the simulator that produced it; the identifier is not
 * checked against a client-side list so a simulator added by the service is
 * still readable. The caller compares it with the simulator it requested.
 */
export function parseFrontierBody(
  value: unknown
): {
  simulator: string
  candidates: Candidate[]
  views: CandidateViews | null
  sweep: FrontierSweep | null
  front: DecisionFrontReport | null
  debug: DebugRecord | null
  modelInfo: ModelInfo | null
} | null {
  if (!isRecord(value)) return null
  const simulator = typeof value.simulator === 'string' && value.simulator.trim().length > 0
    ? value.simulator
    : null
  if (simulator === null) return null
  return {
    simulator,
    candidates: Array.isArray(value.candidates)
      ? value.candidates
          .map(candidate => parseCandidate(candidate, simulator))
          .filter((candidate): candidate is Candidate => candidate !== null)
      : [],
    views: parseViews(value.views),
    sweep: parseSweep(value.sweep),
    front: parseDecisionFront(value.front),
    debug: parseDebugRecord(value.debug),
    // The service sends `model_info`; a same-origin route that already parsed
    // the result re-serializes it as `modelInfo`.
    modelInfo: parseModelInfo(value.model_info ?? value.modelInfo),
  }
}

/**
 * Turn a FastAPI validation `detail` array (or the app's error envelope) into
 * readable text. Without this the UI shows "[object Object]" and hides which
 * field was rejected.
 */
export function formatApiError(
  body: unknown,
  fallback: string,
): string {
  if (isRecord(body)) {
    const error = body.error
    if (isRecord(error)) {
      if (typeof error.message === 'string' && error.message.length > 0) return error.message
      const details = error.details
      if (Array.isArray(details) && details.length > 0) return formatValidationDetails(details, fallback)
    }
    const detail = body.detail
    if (typeof detail === 'string' && detail.length > 0) return detail
    if (Array.isArray(detail) && detail.length > 0) return formatValidationDetails(detail, fallback)
  }
  return fallback
}

function formatValidationDetails(details: unknown[], fallback: string): string {
  const parts = details.map((entry) => {
    if (!isRecord(entry)) return null
    const message = typeof entry.msg === 'string'
      ? entry.msg
      : typeof entry.message === 'string'
        ? entry.message
        : null
    if (message === null) return null
    const location = Array.isArray(entry.loc)
      ? entry.loc.filter((part): part is string | number =>
          typeof part === 'string' || typeof part === 'number').join('.')
      : ''
    return location ? `${location}: ${message}` : message
  }).filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join('; ') : fallback
}
