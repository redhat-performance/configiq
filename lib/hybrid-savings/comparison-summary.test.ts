import { describe, expect, it } from 'vitest'
import type { CostOption } from './calc'
import { summarizeComparison } from './comparison-summary'

const option = (key: CostOption['key'], monthlyCost: number): CostOption => ({ key, monthlyCost } as CostOption)

describe('summarizeComparison', () => {
  it('names the lowest option and states the saving against the hosted baseline', () => {
    const summary = summarizeComparison([option('hosted', 1000), option('rented', 600), option('owned', 800)])
    expect(summary.lowest).toBe('rented')
    expect(summary.statements).toEqual([
      'Lowest estimated cost among the 3 evaluated options: Rented GPU, $600.00 a month.',
      'That is $400.00 a month (40%) below the Hosted API baseline.',
    ])
  })

  it('says so when the hosted API is lowest, naming the next option and how much more it is', () => {
    const summary = summarizeComparison([option('hosted', 500), option('rented', 600), option('owned', 900)])
    expect(summary.lowest).toBe('hosted')
    expect(summary.statements[1]).toBe('The next lowest is Rented GPU, $100.00 a month more (20% above the Hosted API).')
  })

  it('states no saving when there is no hosted baseline', () => {
    const summary = summarizeComparison([option('rented', 600), option('owned', 800)])
    expect(summary.statements).toEqual([
      'Lowest estimated cost among the 2 evaluated options: Rented GPU, $600.00 a month.',
      'There is no hosted API price, so no saving is stated.',
    ])
  })

  it('does not call a single priced option the lowest of a comparison', () => {
    const summary = summarizeComparison([option('owned', 800)])
    expect(summary.statements).toEqual(['Only Purchased hardware could be priced, so there is nothing to compare it with.'])
    expect(summary.statements.join(' ')).not.toContain('Lowest')
  })

  it('reports a tie with the baseline as no saving', () => {
    expect(summarizeComparison([option('rented', 500), option('hosted', 500)]).statements[1])
      .toBe('That is the same monthly cost as the Hosted API baseline.')
  })

  it('warns that quality may differ only when the compared models differ and both sides were priced', () => {
    const options = [option('hosted', 1000), option('rented', 600)]
    expect(summarizeComparison(options, { hosted: 'gpt-5', selfManaged: 'Qwen/Qwen3-8B' }).statements.at(-1))
      .toContain('quality and capability may differ')
    expect(summarizeComparison(options, { hosted: 'Qwen/Qwen3-8B', selfManaged: 'Qwen/Qwen3-8B' }).statements.join(' ')).not.toContain('quality')
    expect(summarizeComparison([option('hosted', 1000)], { hosted: 'gpt-5', selfManaged: 'x' }).statements.join(' ')).not.toContain('quality')
  })

  it('ignores options with no finite price and says nothing when none is priced', () => {
    expect(summarizeComparison([option('hosted', Number.NaN)])).toEqual({ lowest: null, statements: [] })
    expect(summarizeComparison([])).toEqual({ lowest: null, statements: [] })
  })
})
