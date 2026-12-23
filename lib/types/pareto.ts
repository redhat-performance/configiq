// Pareto frontier types — mirrors CandidateResponse / CandidateViews from the
// AISimulators REST API. Values are copied from the aisimulate SDK record; the
// browser must not synthesize topology or performance data.

import type { EngineSection } from '../api/engine'
import type { ModelInfo } from '../api/model-info'

export type CandidateStatus =
  | 'feasible'
  | 'infeasible'
  | 'unsupported'
  | 'timed_out'
  | 'failed'
  | 'resource_limited'

/**
 * A simulator identifier as reported by the API. Deliberately an open string:
 * the service owns the list, and a client build must not reject a simulator it
 * predates.
 */
export type SimulatorId = string

/**
 * Flat topology dict emitted by the aisimulate SDK (CandidateProvenance.topology).
 * Keys are exactly what the SDK produces: agg uses tp, pp, attention_dp, moe_tp,
 * moe_ep; disagg uses the prefill_ and decode_ prefixed keys plus replicas.
 * No nested objects.
 */
export interface CandidateTopology {
  deployment_mode?: string
  // agg
  tp?: number | null
  pp?: number | null
  attention_dp?: number | null
  moe_tp?: number | null
  moe_ep?: number | null
  replicas?: number | null
  strategy?: string | null
  // disagg — prefill role
  prefill_tp?: number | null
  prefill_pp?: number | null
  prefill_attention_dp?: number | null
  prefill_moe_tp?: number | null
  prefill_moe_ep?: number | null
  prefill_replicas?: number | null
  prefill_strategy?: string | null
  // disagg — decode role
  decode_tp?: number | null
  decode_pp?: number | null
  decode_attention_dp?: number | null
  decode_moe_tp?: number | null
  decode_moe_ep?: number | null
  decode_replicas?: number | null
  decode_strategy?: string | null
  [key: string]: unknown
}

/** Objectives from the aisimulate SDK — keyed by target name, both maximized. */
export interface CandidateObjectives {
  throughput_per_user: number    // x-axis: tok/s/user (the SLA axis)
  throughput_per_gpu: number     // y-axis: efficiency axis
  [key: string]: number
}

export interface Candidate {
  candidate_id: string
  status: CandidateStatus
  reason_category: string | null
  mode: string
  topology: CandidateTopology
  used_gpus: number | null
  metrics: Record<string, number | null>
  objectives: CandidateObjectives | null
  /**
   * True only when the response was produced by a sweep that explicitly
   * modeled P/D KV transfer and the candidate has replay metrics. False does
   * not mean the candidate is aggregated; check `mode`.
   */
  transfer_delay_modeled: boolean
  provenance_sources: string[]
  simulator: SimulatorId
  /**
   * Limits this candidate was evaluated with, when the service requested them.
   * Absent or null means a deployment cannot be rendered from this row.
   */
  engine?: EngineSection | null
  /**
   * Set on the row that represents this run's sizing recommendation. The row is
   * either the sweep candidate with the same deployment or a row projected from
   * the sizing result, so it is never listed twice.
   */
  recommended?: boolean
}

export interface CandidateViews {
  pareto_front: string[]
  top_n: string[]
}

/** How the decision stage treated one candidate. */
export type DecisionFrontBasis = 'simulated' | 'estimated' | 'not_simulated'

/** One predicted front's placement and ranking score for a candidate. */
export interface DecisionFrontMembership {
  answered: boolean
  /** The artifact's fallback placed this point; the simulator did not. */
  estimated: boolean
  on_front: boolean
  /**
   * A ranking score within one report, not a probability. It is comparable
   * only with the other points of the same report.
   */
  front_score: number
}

export interface DecisionFrontPoint {
  name: string
  basis: DecisionFrontBasis
  /** Why the simulator's figures were not used, for an estimated point. */
  estimated_because: string | null
  /** Why the point is on no front, when the stage excluded it. */
  excluded: string | null
  /** Fronts the stage reported, keyed by front name (XI, XT, IT, XIT). */
  fronts: Record<string, DecisionFrontMembership>
}

export interface DecisionFrontCoverage {
  bound: number | null
  training_pairs: number
  pairs: number
  certified: number
  coverage: number
  dominance_pairs: number
  certified_dominance: number
}

export interface DecisionFrontCertification {
  available: boolean
  alpha: number | null
  fronts: Record<string, DecisionFrontCoverage>
}

export interface DecisionFrontArtifact {
  dir: string | null
  training_data_hash: string | null
  writer_commit: string | null
  role_counts: Record<string, number>
  features: number | null
}

/**
 * One dimension along which a case's points differ. `class` is the stage's
 * training-support classification: `a` varied in training, `b` not varied but
 * carried by the simulator's upstream model, `c` neither, so verdicts resting
 * on it are extrapolated.
 */
export interface DecisionFrontDimension {
  name: string
  class: 'a' | 'b' | 'c'
  note: string | null
}

/**
 * Why a decision-stage prediction is unavailable. `case_not_covered` means the
 * stage holds no figures for this model or GPU and declines rather than invent
 * them; the others are transient or generic failures.
 */
export type DecisionFrontReasonCode =
  | 'case_not_covered'
  | 'no_candidates'
  | 'out_of_budget'
  | 'timeout'
  | 'failed'

/**
 * A simulator's decision-stage prediction over a sweep's own Results.
 *
 * This is separate from `CandidateViews.pareto_front`, which is the measured
 * frontier. When the build or the artifact cannot answer, `available` is false,
 * `reason_code` classifies why and `reason` says so in plain language; no
 * prediction is substituted.
 */
export interface DecisionFrontReport {
  available: boolean
  /**
   * Null when available, and for a service that predates the field (its
   * unavailable report is then unclassified and shown as a generic failure).
   */
  reason_code: DecisionFrontReasonCode | null
  reason: string | null
  epsilon: number | null
  points: DecisionFrontPoint[]
  certification: DecisionFrontCertification | null
  artifact: DecisionFrontArtifact | null
  /**
   * True when the points differ along a dimension neither varied in training
   * nor carried by the simulator's upstream model; the verdicts resting on it
   * are extrapolated, not trained.
   */
  extrapolated: boolean
  /** The differing dimensions and each one's training-support class. */
  dimensions: DecisionFrontDimension[]
  /**
   * `simulator` when `points` is the simulator's own front and ordering rather
   * than the fitted stage's. Null otherwise.
   */
  front_basis: 'simulator' | null
}

/** Run-control facts from the sweep that produced a frontier. */
export interface FrontierSweep {
  maxTrials: number | null
  evaluated: number | null
  budgetExhausted: boolean
  strictSla: boolean | null
  algorithm: string | null
  seed: number | null
  windowMinGpus: number | null
  windowMaxGpus: number | null
  /**
   * Deployment modes the sweep covered, as the service reported them. Null
   * when the service reported no search-mode facts; the frontier must not
   * assume both modes were searched.
   */
  modesSearched: ('agg' | 'disagg')[] | null
  /**
   * A sweep that plans its points reports the grid it chose from
   * (`maxTrials`), what ran (`evaluated`), and why the rest did not. `skippedExact`
   * counts points that could not change the frontier, `skippedScreened` points
   * of topologies another beat at every anchor load (a heuristic), and
   * `skippedUnrun` points the plan meant to run that a cap or the time budget
   * stopped. All three are absent for a sampled or fully enumerated sweep.
   */
  skippedExact?: number | null
  skippedScreened?: number | null
  skippedUnrun?: number | null
  /** The loads every topology was screened at. */
  anchorConcurrency?: number[] | null
}

/** State of the Pareto companion sweep that runs alongside a sizing request. */
export type FrontierState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
      status: 'ready'
      candidates: Candidate[]
      views: CandidateViews | null
      sweep: FrontierSweep | null
      /**
       * The decision stage's prediction, when the response carried one. Null
       * means the service reported no decision-stage data; it does not mean
       * the measured frontier is unaffected.
       */
      front: DecisionFrontReport | null
      /** Architecture facts resolved for the swept model, when requested. */
      modelInfo?: ModelInfo | null
    }
  | { status: 'unavailable'; reason: string }
  | { status: 'error'; message: string }
