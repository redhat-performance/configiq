// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HybridCostCard } from './HybridCostCard'
import type { CostOption, InfrastructureCandidate } from '@/lib/hybrid-savings/calc'

const candidate: InfrastructureCandidate = {
  systemId: 'a100', label: 'A100', gpusPerReplica: 1, replicasNeeded: 1,
  clusterOutputTokensPerSecond: 1000, cloudRatePerGpuHour: 2,
  cloudHourlyCostPerInstance: 2, cloudProvider: 'CoreWeave', cloudRateKind: 'on_demand',
  cloudPriceSource: 'Cloud catalogue', cloudPriceSourceUrl: 'https://example.com/cloud',
  purchasePricePerReplica: 10000, purchaseInstallationPerReplica: 500,
  purchasePriceIndicative: true, purchasePriceSource: 'Hardware catalogue',
  purchasePriceSourceUrl: 'https://example.com/hardware', purchasePriceSourceDate: '2026-10-01',
  tdpWattsPerGpu: 300,
}
function option(key: CostOption['key']): CostOption {
  return {
    key, label: key, monthlyCost: 1467, fullyLoadedMonthlyCost: 1467, marginalMonthlyCost: 356,
    costPerMillionTokens: 0.59, costPerMillionOutputTokens: 2.93, costPerRequest: 0.002,
    candidate: key === 'hosted' ? null : candidate,
    gpuCount: 1, billedGpuCount: 1, replicas: 1, utilizationPct: 5,
    breakdown: [{ label: 'Implementation', monthlyCost: 1111, includedInMarginal: false },
      { label: 'Token usage', monthlyCost: 356, includedInMarginal: true }],
    deployment: key === 'hosted' ? null : {
      requiredReplicas: 1, requiredGpus: 1, billedGpus: 2, wholeUnits: 1, availableReplicaSlots: 2,
      planningTokenCapacity: 10_000_000, planningOutputCapacity: 2_500_000,
      planningCapacityUsedPct: 50, effectiveBillingMode: key === 'rented' ? 'always-on' : null,
      billableInstanceHours: key === 'rented' ? 730 : null,
    },
  }
}
let root: ReturnType<typeof createRoot>
let host: HTMLDivElement
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove() })
async function click(label: string) {
  await act(async () => {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    button.focus(); button.click()
  })
}

describe('Hybrid cost flip cards', () => {
  it.each(['hosted', 'rented', 'owned'] as const)('flips %s details independently, keeps all values and returns focus', async key => {
    await act(async () => root.render(<HybridCostCard title={key} option={option(key)} cheapest lens="fully-loaded" />))
    const front = host.querySelector<HTMLElement>('[class*="costFront"]')!
    const back = host.querySelector<HTMLElement>('[class*="costBack"]')!
    expect(front.inert).toBe(false)
    expect(back.inert).toBe(true)
    expect(back.getAttribute('aria-hidden')).toBe('true')
    expect(front.textContent).toContain('$1,467')
    await click(`View ${key} cost breakdown`)
    expect(front.inert).toBe(true)
    expect(front.getAttribute('aria-hidden')).toBe('true')
    expect(back.inert).toBe(false)
    expect(back.getAttribute('aria-hidden')).toBe('false')
    expect(document.activeElement?.getAttribute('aria-label')).toBe(`Back to ${key} summary`)
    expect(back.textContent).toContain('Monthly cost breakdown')
    expect(back.textContent).toContain('Implementation')
    expect(back.textContent).toContain('$1,111')
    if (key !== 'hosted') {
      const link = back.querySelector('a')!
      expect(link.href).toBe(`https://example.com/${key === 'rented' ? 'cloud' : 'hardware'}`)
      link.addEventListener('click', event => event.preventDefault())
      await act(async () => link.click())
      expect(back.getAttribute('aria-hidden')).toBe('false')
      expect(back.textContent).toContain(key === 'rented' ? 'Instance rate' : 'Server price')
    }
    expect(back.querySelector('[role="region"]')).toBeNull()
    expect(back.textContent).not.toContain('Estimated latency')
    expect(front.textContent).toContain('View cost breakdown')
    expect(back.textContent).toContain('Back to summary')
    await click(`Back to ${key} summary`)
    expect(front.inert).toBe(false)
    expect(back.inert).toBe(true)
    expect(document.activeElement?.getAttribute('aria-label')).toBe(`View ${key} cost breakdown`)
  })

  it('keeps selectors independent, preserves their state and permits Escape from the back', async () => {
    const onChange = vi.fn()
    await act(async () => root.render(<HybridCostCard title="Hosted API" option={option('hosted')} cheapest lens="fully-loaded"
      selector={<select aria-label="Provider" defaultValue="first" onChange={onChange}><option value="first">First</option><option value="second">Second</option></select>} />))
    const select = host.querySelector('select')!
    await act(async () => { select.click(); select.value = 'second'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(onChange).toHaveBeenCalledOnce()
    // The surface button is a sibling, never an ancestor, of interactive controls.
    const surfaceButton = host.querySelector('button')!
    expect(surfaceButton.contains(select)).toBe(false)
    expect(surfaceButton.getAttribute('aria-controls')).toBe(host.querySelector('[class*="costBack"]')!.id)
    expect(host.querySelector('[class*="costBack"]')?.getAttribute('aria-hidden')).toBe('true')
    await click('View Hosted API cost breakdown')
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(select.value).toBe('second')
    expect(host.querySelector('[class*="costBack"]')?.getAttribute('aria-hidden')).toBe('true')
    expect(host.querySelector('button select')).toBeNull()
  })

  it('shows only included, nonzero cost lines in the selected view, without altering the engine total', async () => {
    const marginal = { ...option('owned'), monthlyCost: 356, breakdown: [
      ...option('owned').breakdown,
      { label: 'Other owned-platform costs', monthlyCost: 0, includedInMarginal: true },
    ] }
    await act(async () => root.render(<HybridCostCard title="Purchased hardware" option={marginal} cheapest lens="marginal" />))
    await click('View Purchased hardware cost breakdown')
    const back = host.querySelector('[class*="costBack"]')!
    expect(back.textContent).toContain('Monthly cost breakdown · Direct running costs')
    expect(back.textContent).not.toContain('Implementation')
    expect(back.textContent).not.toContain('Other platform costs')
    expect(back.querySelectorAll('li')).toHaveLength(1)
    expect(back.querySelector('[class*="costBackTotal"]')!.textContent).toBe('Total / month$356.00')
    expect(marginal.breakdown).toHaveLength(3)
  })

  it('shows the monthly cost beside the effective unit cost, and what the deployment is', async () => {
    await act(async () => root.render(<HybridCostCard title="Rented" option={option('rented')} cheapest lens="fully-loaded"
      requestedOutputTokens={500_000_000} />))
    const front = host.querySelector<HTMLElement>('[class*="costFront"]')!
    const value = front.querySelector<HTMLElement>('[class*="costValue"]')!
    const monthly = front.querySelector<HTMLElement>('[class*="costMonthlyValue"]')!
    expect(value.textContent).toContain('$2.93')
    expect(front.textContent).toContain('Effective total cost per 1M output tokens')
    expect(front.querySelector('button[aria-label="Help for Effective total cost per 1M output tokens"]')).not.toBeNull()
    expect(monthly.textContent).toBe('$1,467.00 / month')
    expect(front.textContent).toContain('1 instance · 2 billed GPUs')
    expect(front.textContent).toContain('Modeled capacity use')
    expect(front.textContent).not.toMatch(/GPU utilization(?! )/)
    expect(front.textContent).toContain('no failover or redundancy reserve is added')
    expect(front.textContent).toContain('2.5M tokens/month · 50% used')
    await click('View Rented cost breakdown')
    const back = host.querySelector<HTMLElement>('[class*="costBack"]')!
    for (const removed of ['Planning output capacity', 'Planning capacity used', 'Reference concurrency', 'Effective billing mode', 'replica slots', 'Average request']) {
      expect(back.textContent).not.toContain(removed)
    }
    expect(back.querySelectorAll('dt')).toHaveLength(2)
    expect(back.textContent).toContain('Instance rate$2.00 / hour')
    expect(back.textContent).toContain('Billable instance-hours730 / month')
    expect(back.textContent).toContain('$2.93 per 1M output tokens at 500,000,000 output tokens/month.')
  })

  it('does not round nonzero hosted token charges down to a misleading zero', async () => {
    const hosted = {
      ...option('hosted'), monthlyCost: 0.467,
      breakdown: [
        { label: 'Input token usage', monthlyCost: 0.421, includedInMarginal: true },
        { label: 'Output token usage', monthlyCost: 0.044, includedInMarginal: true },
        { label: 'Cache-read input tokens', monthlyCost: 0.002, includedInMarginal: true },
      ],
    }
    await act(async () => root.render(<HybridCostCard title="Hosted API" option={hosted} cheapest lens="fully-loaded" />))
    expect(host.querySelector('[class*="costMonthlyValue"]')!.textContent).toBe('$0.47 / month')
    await click('View Hosted API cost breakdown')
    expect(host.querySelector('[class*="costCompactBreakdown"]')!.textContent)
      .toBe('Input tokens$0.42Output tokens$0.04Cache-read input tokens<$0.01')
    expect(host.querySelector('[class*="costBackTotal"]')!.textContent).toBe('Total / month$0.47')
  })

  it('explains the missing unit metric when no output volume is requested', async () => {
    const noOutput = { ...option('hosted'), costPerMillionOutputTokens: null }
    await act(async () => root.render(<HybridCostCard title="Hosted API" option={noOutput} cheapest lens="fully-loaded" requestedOutputTokens={0} />))
    const front = host.querySelector<HTMLElement>('[class*="costFront"]')!
    expect(front.querySelector<HTMLElement>('[class*="costValue"]')!.textContent).toContain('$1,467')
    expect(front.querySelector<HTMLElement>('[class*="costValue"]')!.textContent).toContain('/ month')
    expect(front.querySelector<HTMLElement>('[class*="costPeriod"]')!.textContent)
      .toBe('Enter a positive monthly output volume to compare cost per million output tokens.')
  })

  it('does not offer a flip for an unavailable option', async () => {
    await act(async () => root.render(<HybridCostCard title="Purchased hardware" cheapest={false} lens="fully-loaded" unavailable="No complete price" />))
    expect(host.textContent).toContain('No complete price')
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('[class*="costBack"]')).toBeNull()
  })

  it('keeps all three cards independent and stable through repeated flips', async () => {
    const keys = ['hosted', 'rented', 'owned'] as const
    await act(async () => root.render(<>{keys.map(key => <HybridCostCard key={key} title={key}
      option={option(key)} cheapest={key === 'hosted'} lens="fully-loaded"
      selector={<select aria-label={`${key} selection`} defaultValue="second">
        <option value="first">First</option><option value="second">Second</option>
      </select>} />)}</>))
    const cards = Array.from(host.querySelectorAll<HTMLElement>('[class*="costFlip"]'))
      .filter(card => card.querySelector('[class*="costFront"]'))
    expect(cards).toHaveLength(3)
    for (const [index, key] of keys.entries()) {
      for (let cycle = 0; cycle < 2; cycle++) {
        await click(`View ${key} cost breakdown`)
        cards.forEach((card, cardIndex) => {
          expect(card.querySelector('[class*="costBack"]')?.getAttribute('aria-hidden'))
            .toBe(cardIndex === index ? 'false' : 'true')
        })
        await click(`Back to ${key} summary`)
        expect(cards[index].querySelector<HTMLSelectElement>('select')?.value).toBe('second')
        expect(cards[index].querySelector('[class*="costFront"]')?.textContent).toContain('$1,467')
        expect(document.activeElement?.getAttribute('aria-label')).toBe(`View ${key} cost breakdown`)
      }
    }
  })

  it('shows the biggest costs and the price status on the front, without flipping', async () => {
    const owned = { ...option('owned'), candidate: { ...candidate, purchasePriceStale: true, purchasePriceCollectionKind: 'curated' as const } }
    await act(async () => root.render(<HybridCostCard title="Purchased hardware" option={owned} cheapest={false} lens="fully-loaded" />))
    const front = host.querySelector<HTMLElement>('[class*="costFront"]')!
    expect(front.querySelector('[class*="costDrivers"]')!.textContent).toBe('Main costs Implementation $1,111.00 · Token usage $356.00')
    expect(front.textContent).toContain('Curated estimate · indicative price · stale price')
    expect(front.textContent).toContain('installed GPUs')
    expect(front.textContent).not.toContain('Lowest estimated cost')
  })

  it('counts only direct running costs among the main costs in that view, and says what the view leaves out', async () => {
    await act(async () => root.render(<HybridCostCard title="Rented" option={option('rented')} cheapest={false} lens="marginal" />))
    const front = host.querySelector<HTMLElement>('[class*="costFront"]')!
    expect(front.querySelector('[class*="costDrivers"]')!.textContent).toBe('Main costs Token usage $356.00')
    expect(front.textContent).toContain('excludes acquisition, capital, installation, operations and initial implementation')
  })

  it('does not call the capacity figure GPU utilization', async () => {
    await act(async () => root.render(<HybridCostCard title="Rented" option={option('rented')} cheapest lens="fully-loaded" />))
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Help for Modeled capacity use"]')!.click())
    expect(document.body.textContent).toContain('not measured GPU utilization')
  })
})
