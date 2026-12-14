import type { EngineSection } from '../api/engine'
import type { ModelInfo } from '../api/model-info'
import type { Candidate } from '../types/pareto'
import { isFeasibleCandidate } from './candidate'
import { displayCandidateName } from './format'
import { isSizingProjection } from './recommendation'

/**
 * Why a candidate row cannot be rendered as a deployment, or null when it can.
 *
 * The table's per-row control and the page-level action read this one
 * function, so an unavailable action never says two different things about the
 * same row.
 */
export function candidateDeployBlock(candidate: Candidate): string | null {
  if (!isFeasibleCandidate(candidate)) {
    return 'Only feasible candidates can be deployed.'
  }
  if (candidate.engine == null) {
    return 'This candidate did not report the engine limits a deployment is rendered from.'
  }
  return null
}

/**
 * The submitted request fields the header action reads. Structural rather than
 * the page's request type: rendering a deployment needs the workload and the
 * config the evaluation used, not the rest of the request.
 */
export interface DeployRequestFields {
  system: string
  isl: number
  osl: number
  target_concurrency?: number
  model_config?: Record<string, unknown> | null
}

/** One evaluated configuration, ready to render as an artifact. */
export interface DeployTarget {
  engine: EngineSection | null
  system: string
  isl: number
  osl: number
  concurrency: number | null
  modelConfigData: Record<string, unknown> | null
  /** Architecture facts the evaluated run resolved, when it reported them. */
  modelInfo: ModelInfo | null
  /** Names the configuration in the control's accessible name, when useful. */
  accessibleName: string | null
}

export interface DeployResolution {
  /** Null when there is nothing to render; `disabledReason` then says why. */
  target: DeployTarget | null
  disabledReason: string | null
}

export interface DeployResolveInput {
  /** Which action produced the displayed answer. */
  runMode: 'sizing' | 'pareto' | null
  isLoading: boolean
  inputsDirty: boolean
  params: DeployRequestFields | null
  /**
   * The sizing result the page displays. Its engine limits are what a plain
   * sizing answer renders; in a sweep the sizing recommendation ran beside the
   * frontier and its result is the same shape.
   */
  result: { engine?: EngineSection | null; modelInfo?: ModelInfo | null } | null
  /** Rows of the displayed sweep, empty outside a sweep. */
  candidates: readonly Candidate[]
  /** The row the sweep panel currently selects. */
  selectedCandidateId: string | null
  /**
   * Facts the sweep resolved for its own model. Read only for a row the sweep
   * measured, never for a projected sizing row: the companion sizing request is
   * a different run whose facts are not this row's.
   */
  modelInfo?: ModelInfo | null
}

function blocked(disabledReason: string): DeployResolution {
  return { target: null, disabledReason }
}

function requestFields(params: DeployRequestFields) {
  return {
    system: params.system,
    isl: params.isl,
    osl: params.osl,
    modelConfigData: params.model_config ?? null,
  }
}

export interface ActionGateInput {
  isLoading: boolean
  inputsDirty: boolean
  params: unknown | null
}

/**
 * Why neither a saved snapshot nor a deployment can be taken from the result on
 * screen, or null when it can.
 *
 * Both actions read the same gate; only the wording differs, because "save
 * when it finishes" and "render when it finishes" tell the reader different
 * things about what the action does.
 */
export function actionGateBlockedReason(
  input: ActionGateInput,
  action: 'deploy' | 'save',
): string | null {
  if (input.isLoading) {
    return action === 'save'
      ? 'A calculation is running; save when it finishes.'
      : 'A calculation is running; render when it finishes.'
  }
  if (input.params == null) {
    return action === 'save'
      ? 'Run a calculation first; there is no result to save.'
      : 'Run a calculation first; there is no evaluated configuration to deploy.'
  }
  if (input.inputsDirty) {
    return action === 'save'
      ? 'The inputs changed after this result; recalculate so the saved snapshot matches them.'
      : 'The inputs changed after this result; recalculate so the artifact matches them.'
  }
  return null
}

/**
 * Resolve the page-level deploy action.
 *
 * A sweep has no single result, so the action follows the selected frontier
 * row; with the recommendation auto-selected it is available as soon as the
 * table renders. A plain sizing answer renders its own result. The action is
 * withheld while a calculation runs or after the inputs move, because neither
 * case has an evaluated configuration that matches the displayed one.
 */
export function resolveDeployTarget(input: DeployResolveInput): DeployResolution {
  const gate = actionGateBlockedReason(input, 'deploy')
  if (gate != null) return blocked(gate)

  const { params } = input
  if (params == null) {
    return blocked('Run a calculation first; there is no evaluated configuration to deploy.')
  }

  if (input.runMode === 'pareto') {
    const selected = input.selectedCandidateId == null
      ? null
      : input.candidates.find(candidate => candidate.candidate_id === input.selectedCandidateId) ?? null
    if (selected == null) {
      return blocked('Select a candidate in the table to render its deployment.')
    }
    const reason = candidateDeployBlock(selected)
    if (reason != null) return blocked(reason)
    // A projected row is the companion sizing answer, so it carries that
    // result's facts. A row the sweep measured is a different run: its facts
    // come from the sweep, and an absent or unavailable answer stays that way
    // rather than borrowing the sizing result's.
    const modelInfo = isSizingProjection(selected)
      ? input.result?.modelInfo ?? null
      : input.modelInfo ?? null
    return {
      target: {
        ...requestFields(params),
        engine: selected.engine ?? null,
        modelInfo,
        // A projected row was measured at the sizing target. A sweep row was
        // measured at a load the sweep chose, which this page does not know,
        // so it is not claimed here.
        concurrency: isSizingProjection(selected) ? params.target_concurrency ?? null : null,
        accessibleName: displayCandidateName(selected),
      },
      disabledReason: null,
    }
  }

  if (input.result == null) {
    return blocked('Run a calculation first; there is no evaluated configuration to deploy.')
  }
  return {
    target: {
      ...requestFields(params),
      engine: input.result.engine ?? null,
      modelInfo: input.result.modelInfo ?? null,
      concurrency: params.target_concurrency ?? null,
      accessibleName: null,
    },
    disabledReason: null,
  }
}
