import type { RecommendResult } from '../api/recommend'
import type { Candidate } from '../types/pareto'
import { isFeasibleCandidate } from './candidate'
import { actionGateBlockedReason } from './deploy-target'
import { displayCandidateName } from './format'
import { isSizingProjection } from './recommendation'

/**
 * Why a sweep row cannot become a comparison snapshot, or null when it can.
 *
 * A saved row needs the GPU count it was measured with: it is the cost basis
 * and the figure the comparison table shows. A row that did not report one is
 * refused rather than saved with a zero or a borrowed count.
 */
export function candidateSaveBlock(candidate: Candidate): string | null {
  if (!isFeasibleCandidate(candidate)) {
    return 'Only feasible candidates can be saved.'
  }
  if (candidate.used_gpus == null || !(candidate.used_gpus > 0)) {
    return 'This candidate did not report the GPU count a saved result needs.'
  }
  return null
}

export interface SaveResolveInput {
  /** Which action produced the displayed answer. */
  runMode: 'sizing' | 'pareto' | null
  isLoading: boolean
  inputsDirty: boolean
  /** The submitted request, or null before anything ran. */
  params: unknown | null
  /** The sizing result the page displays. */
  result: RecommendResult | null
  /** Rows of the displayed sweep, empty outside a sweep. */
  candidates: readonly Candidate[]
  /** The row the sweep panel currently selects. */
  selectedCandidateId: string | null
}

export interface SaveResolution {
  /** Which snapshot the action would build; null when it is blocked. */
  kind: 'result' | 'candidate' | null
  /** The selected row, when the snapshot is that row's measurement. */
  candidate: Candidate | null
  disabledReason: string | null
  /** The row name the button should announce, when the page shows several. */
  accessibleName: string | null
}

function blocked(disabledReason: string, accessibleName: string | null = null): SaveResolution {
  return { kind: null, candidate: null, disabledReason, accessibleName }
}

/**
 * Resolve the page-level save action.
 *
 * The header follows the frontier table's selection, exactly as deploy does:
 * the projected sizing row saves the sizing recommendation, and a row the
 * sweep measured saves that candidate. A plain sizing answer saves its own
 * result. The base gate is shared with deploy, so the two actions cannot
 * disagree about whether the result on screen still describes the form.
 */
export function resolveSaveTarget(input: SaveResolveInput): SaveResolution {
  const gate = actionGateBlockedReason(input, 'save')
  if (gate != null) return blocked(gate)

  if (input.runMode === 'pareto') {
    const selected = input.selectedCandidateId == null
      ? null
      : input.candidates.find(candidate => candidate.candidate_id === input.selectedCandidateId) ?? null
    if (selected == null) {
      return blocked('Select a candidate in the table to save it.')
    }

    const name = displayCandidateName(selected)
    if (isSizingProjection(selected)) {
      if (input.result == null) {
        return blocked(
          'The sizing recommendation did not complete; there is no single result to save.',
          name,
        )
      }
      return { kind: 'result', candidate: null, disabledReason: null, accessibleName: name }
    }

    const reason = candidateSaveBlock(selected)
    return reason == null
      ? { kind: 'candidate', candidate: selected, disabledReason: null, accessibleName: name }
      : blocked(reason, name)
  }

  if (input.result == null) {
    return blocked('Run a calculation first; there is no result to save.')
  }
  return { kind: 'result', candidate: null, disabledReason: null, accessibleName: null }
}
