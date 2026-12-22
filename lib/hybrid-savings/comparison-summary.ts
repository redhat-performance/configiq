import type { CostOption } from './calc'
import { formatHybridUsd } from './token-economics'

const NAMES: Record<CostOption['key'], string> = {
  hosted: 'Hosted API',
  rented: 'Rented GPU',
  owned: 'Purchased hardware',
}

export interface ComparisonSummary {
  /** Which option has the lowest estimated monthly cost; null with nothing priced. */
  lowest: CostOption['key'] | null
  /** The sentences to show, in order. */
  statements: string[]
}

/**
 * Say which evaluated option is lowest, and against what.
 *
 * The statement names the comparison baseline (the hosted API) whenever it
 * states a saving, says nothing about causes the breakdown does not show, and
 * never states a saving when there is no baseline to state it against.
 */
export function summarizeComparison(
  options: readonly CostOption[],
  models: { hosted?: string, selfManaged?: string } = {},
): ComparisonSummary {
  const priced = options.filter(option => Number.isFinite(option.monthlyCost))
  if (priced.length === 0) return { lowest: null, statements: [] }
  const sorted = [...priced].sort((a, b) => a.monthlyCost - b.monthlyCost)
  const lowest = sorted[0]
  const statements: string[] = []

  if (priced.length === 1) {
    statements.push(`Only ${NAMES[lowest.key]} could be priced, so there is nothing to compare it with.`)
  } else {
    statements.push(`Lowest estimated cost among the ${priced.length} evaluated options: ${NAMES[lowest.key]}, ${formatHybridUsd(lowest.monthlyCost)} a month.`)
    const hosted = priced.find(option => option.key === 'hosted')
    if (!hosted) {
      statements.push('There is no hosted API price, so no saving is stated.')
    } else if (lowest.key === 'hosted') {
      const next = sorted[1]
      const more = next.monthlyCost - hosted.monthlyCost
      statements.push(`The next lowest is ${NAMES[next.key]}, ${formatHybridUsd(more)} a month more${hosted.monthlyCost > 0 ? ` (${Math.round(more / hosted.monthlyCost * 100)}% above the Hosted API)` : ''}.`)
    } else if (hosted.monthlyCost > 0) {
      const saving = hosted.monthlyCost - lowest.monthlyCost
      statements.push(saving > 0
        ? `That is ${formatHybridUsd(saving)} a month (${Math.round(saving / hosted.monthlyCost * 100)}%) below the Hosted API baseline.`
        : `That is the same monthly cost as the Hosted API baseline.`)
    }
  }
  if (models.hosted && models.selfManaged && models.hosted !== models.selfManaged && priced.some(o => o.key === 'hosted')
    && priced.some(o => o.key !== 'hosted')) {
    statements.push(`The hosted API model (${models.hosted}) and the model you size hardware for (${models.selfManaged}) differ, so quality and capability may differ too.`)
  }
  return { lowest: lowest.key, statements }
}
