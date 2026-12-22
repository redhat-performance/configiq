import type { RecommendSearchSummary, RecommendSweepMeta } from '@/lib/api/recommend'

interface CoverageInput {
  searchSummary?: RecommendSearchSummary
  sweep?: RecommendSweepMeta
}

function gpuListLabel(gpus: number[]): string {
  const unit = gpus.length === 1 && gpus[0] === 1 ? 'GPU' : 'GPUs'
  return `${gpus.join(', ')} ${unit}`
}

function rangeLabel(min: number, max: number): string {
  return min === max ? `${min} GPU${min === 1 ? '' : 's'}` : `${min}–${max} GPUs`
}

function evaluatedLabel(
  configurations: number | undefined,
  gpus: number[] | undefined,
): string | null {
  const hasGpus = gpus != null && gpus.length > 0
  if (configurations == null && !hasGpus) return null
  let evaluated = 'evaluated'
  if (configurations != null) {
    evaluated += ` ${configurations} configuration${configurations === 1 ? '' : 's'}`
  }
  if (hasGpus) {
    evaluated += `${configurations != null ? ' on' : ''} ${gpuListLabel(gpus)}`
  }
  return evaluated
}

/**
 * One line describing what a sizing run searched and how far it got.
 *
 * The search summary and the sweep report overlapping facts. Compose them once
 * so the page does not repeat the evaluated coverage, the topology, or the
 * budget in two adjacent sentences. The header already names the simulator, so
 * it is not repeated here.
 */
export function recommendCoverageLine({ searchSummary, sweep }: CoverageInput): string | null {
  if (!searchSummary && !sweep) return null

  const evaluated = evaluatedLabel(
    searchSummary?.evaluated_configurations ?? sweep?.evaluated ?? undefined,
    sweep?.evaluatedGpus ?? searchSummary?.evaluated_gpus,
  )

  if (searchSummary) {
    const parts: string[] = []
    const min = sweep?.windowMinGpus
    const max = sweep?.windowMaxGpus
    if (min != null && max != null) {
      parts.push(`window ${rangeLabel(min, max)}`)
    }
    if (evaluated) parts.push(evaluated)
    const strategy = searchSummary.strategy.replaceAll('_', ' ')
    parts.push(strategy)
    // Name the deployments the search covered unless the strategy already does.
    const modes = sweep?.modesSearched ?? []
    const uncoveredModes = modes.filter(mode => (
      mode === 'agg'
        ? !/aggregat|colocat/.test(strategy)
        : !/disaggregat|prefill|\bpd\b/.test(strategy)
    ))
    if (uncoveredModes.length > 0) {
      parts.push(`searched ${uncoveredModes
        .map(mode => (mode === 'disagg' ? 'disaggregated' : 'aggregated'))
        .join(' and ')}`)
    }
    parts.push(`(configured ${searchSummary.configured_max_gpus}, hardware ${searchSummary.hardware_max_gpus})`)
    parts.push(`${searchSummary.time_budget_seconds}s${searchSummary.budget_exhausted ? ' time budget reached' : ''}`)
    return `Search: ${parts.join(' · ')}.`
  }

  // Older builds report only the sweep. Keep one line with the window, the
  // coverage that ran, the deployments it covered, and whether time ran out.
  const min = sweep?.windowMinGpus ?? 1
  const max = sweep?.windowMaxGpus ?? min
  const parts = [rangeLabel(min, max)]
  if (evaluated) parts.push(evaluated)
  if (sweep?.modesSearched?.length) {
    parts.push(`searched ${sweep.modesSearched
      .map(mode => (mode === 'disagg' ? 'disaggregated' : 'aggregated'))
      .join(' and ')}`)
  }
  if (sweep?.budgetExhausted) parts.push('time budget reached')
  return `Searched ${parts.join(' · ')}.`
}
