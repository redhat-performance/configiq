// @vitest-environment happy-dom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COST_ASSUMPTIONS } from '@/lib/costing-assumptions'
import { rentalOffer, serverOffer } from '@/lib/hybrid-savings/__fixtures__/offers'
import type { ComparisonCostSources } from '@/lib/comparison/backfill'

const { useInfrastructureOffers, useCostAssumptions, useCatalog, shown } = vi.hoisted(() => ({
  useInfrastructureOffers: vi.fn(),
  useCostAssumptions: vi.fn(),
  useCatalog: vi.fn(),
  shown: { costSources: undefined as ComparisonCostSources | null | undefined },
}))
vi.mock('@/lib/hooks/useInfrastructureOffers', () => ({ useInfrastructureOffers }))
vi.mock('@/contexts/CostAssumptionsContext', () => ({ useCostAssumptions }))
vi.mock('@/lib/hooks/useCatalog', () => ({ useCatalog }))
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ pricingSource: 'litellm', preferredCloudProvider: 'aws.us-east-1' }),
}))
vi.mock('@/components/comparison/CompareResults', () => ({
  CompareResults: ({ costSources }: { costSources: ComparisonCostSources | null }) => {
    shown.costSources = costSources
    return <h1>Saved results</h1>
  },
}))

import SavedResultsPage from './SavedResults'

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement

const offers = {
  rented: [rentalOffer({ systemId: 'h200_sxm' })],
  purchased: [serverOffer({ systemId: 'h200_sxm' })],
  sources: {},
  rejectedRecords: 0,
  isLoading: false,
  error: null,
  stale: false,
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  shown.costSources = undefined
  useInfrastructureOffers.mockReturnValue(offers)
  useCostAssumptions.mockReturnValue({ assumptions: DEFAULT_COST_ASSUMPTIONS, hydrated: true })
  useCatalog.mockReturnValue({
    isLoading: false,
    gpuOptions: [
      { systemId: 'h200_sxm', tdpWatts: 700 },
      { systemId: 'unstated', tdpWatts: null },
    ],
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

async function render() {
  await act(async () => root.render(<SavedResultsPage />))
}

describe('SavedResultsPage', () => {
  it('reads offers whether or not costings are on elsewhere', async () => {
    await render()

    expect(useInfrastructureOffers).toHaveBeenCalledWith(true)
    expect(host.querySelector('h1')?.textContent).toBe('Saved results')
  })

  it('prices from the offers, the catalogue’s board power and the shared assumptions', async () => {
    await render()

    expect(shown.costSources).toMatchObject({
      rentedOffers: offers.rented,
      purchasedServers: offers.purchased,
      assumptions: DEFAULT_COST_ASSUMPTIONS,
      preferredProvider: 'aws.us-east-1',
    })
    expect(shown.costSources?.tdpBySystem.get('h200_sxm')).toBe(700)
    expect(shown.costSources?.tdpBySystem.get('unstated')).toBeNull()
  })

  it('still prices from a cached catalogue after a failed refresh', async () => {
    useCatalog.mockReturnValue({ isLoading: false, error: 'Catalog fetch failed (503)', gpuOptions: [{ systemId: 'h200_sxm', tdpWatts: 700 }] })
    await render()

    expect(shown.costSources?.tdpBySystem.get('h200_sxm')).toBe(700)
  })

  it.each([
    ['offers are still loading', () => useInfrastructureOffers.mockReturnValue({ ...offers, isLoading: true })],
    ['the assumptions have not hydrated', () => useCostAssumptions.mockReturnValue({ assumptions: DEFAULT_COST_ASSUMPTIONS, hydrated: false })],
    ['the catalogue is loading', () => useCatalog.mockReturnValue({ isLoading: true, gpuOptions: [] })],
    ['the catalogue failed to load and has no systems', () => useCatalog.mockReturnValue({ isLoading: false, error: 'Catalog fetch failed (503)', gpuOptions: [] })],
    ['the offer load failed with no cache', () => useInfrastructureOffers.mockReturnValue({ ...offers, rented: [], purchased: [], error: 'Offers fetch failed (503)' })],
  ])('prices nothing while %s', async (_name, arrange) => {
    arrange()
    await render()

    expect(shown.costSources).toBeNull()
  })

  it('records unavailable reasons from a successfully loaded empty offer catalogue', async () => {
    useInfrastructureOffers.mockReturnValue({ ...offers, rented: [], purchased: [] })
    await render()

    expect(shown.costSources).toMatchObject({
      rentedOffers: [],
      purchasedServers: [],
      preferredProvider: 'aws.us-east-1',
    })
  })

  it('still prices from a cached offer catalogue after a failed refresh', async () => {
    useInfrastructureOffers.mockReturnValue({ ...offers, error: 'Offers fetch failed (503)', stale: true })
    await render()

    expect(shown.costSources).not.toBeNull()
  })
})
