'use client'

import * as React from 'react'
import { useSettings } from '@/contexts/SettingsContext'
import { useCostAssumptions } from '@/contexts/CostAssumptionsContext'
import { entryCosting, type EntryCosting } from '@/lib/comparison/cost'
import { costDeployment, type DeploymentCost, type DeploymentShape } from '@/lib/deployment-cost/deployment'
import { useInfrastructureOffers } from './useInfrastructureOffers'

export interface DeploymentPricer {
  /** Offers and assumptions have arrived, so a price is meaningful. */
  ready: boolean
  isLoading: boolean
  error: string | null
  /** Price one deployment, or null until the pricer is ready or when there is no deployment. */
  price: (shape: DeploymentShape | null, tdpWattsPerGpu: number | null) => DeploymentCost | null
  /** The same price with the record of how it was made, for a saved entry. */
  costing: (shape: DeploymentShape | null, tdpWattsPerGpu: number | null) => EntryCosting | null
}

/**
 * Prices a fixed deployment from the complete offers and the shared planning
 * assumptions, so every result page costs a configuration the way Hybrid
 * Savings does. When the pricing service is not enabled nothing is requested
 * and nothing is priced.
 */
export function useDeploymentPricer(enabled: boolean): DeploymentPricer {
  const { preferredCloudProvider } = useSettings()
  const { assumptions, hydrated } = useCostAssumptions()
  const offers = useInfrastructureOffers(enabled)
  // A failed refresh that left an earlier catalogue in place still prices from it.
  const ready = enabled && hydrated && !offers.isLoading && (offers.error === null || offers.stale)

  return React.useMemo<DeploymentPricer>(() => {
    const price = (shape: DeploymentShape | null, tdpWattsPerGpu: number | null) => ready && shape
      ? costDeployment({
        shape,
        rentedOffers: offers.rented,
        purchasedServers: offers.purchased,
        tdpWattsPerGpu,
        assumptions,
        preferredProvider: preferredCloudProvider,
      })
      : null
    return {
      ready,
      isLoading: enabled && (!hydrated || offers.isLoading),
      error: enabled ? offers.error : null,
      price,
      costing: (shape, tdpWattsPerGpu) => {
        const cost = price(shape, tdpWattsPerGpu)
        return cost ? entryCosting(cost, assumptions) : null
      },
    }
  }, [enabled, ready, hydrated, offers.isLoading, offers.error, offers.rented, offers.purchased, assumptions, preferredCloudProvider])
}
