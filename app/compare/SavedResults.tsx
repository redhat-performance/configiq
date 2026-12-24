'use client';

import * as React from 'react';

import { CompareResults } from '@/components/comparison/CompareResults';
import { useSettings } from '@/contexts/SettingsContext';
import { useCostAssumptions } from '@/contexts/CostAssumptionsContext';
import { useCatalog } from '@/lib/hooks/useCatalog';
import { useInfrastructureOffers } from '@/lib/hooks/useInfrastructureOffers';
import type { ComparisonCostSources } from '@/lib/comparison/backfill';

/**
 * The saved-results page reads offers whether or not the reader has costings
 * turned on elsewhere: a saved snapshot with no money figure is a gap this page
 * can fill, and it does not need hosted model prices to do it.
 *
 * Nothing is priced until the offers, the assumptions and the catalogue have
 * all arrived, so a half-loaded page cannot fill a gap with a wrong figure.
 */
export default function SavedResultsPage() {
  const { preferredCloudProvider } = useSettings();
  const offers = useInfrastructureOffers(true);
  const { assumptions, hydrated: assumptionsHydrated } = useCostAssumptions();
  const { gpuOptions, isLoading: catalogLoading } = useCatalog();

  // A catalogue that failed to load has no systems, and an empty power map would
  // record every purchased path as unavailable for lack of a board power, which a
  // later recovery could not complete. A catalogue with systems, loaded now or
  // cached, is the only usable one; one whose power is genuinely unknown is fine.
  //
  // A successful offer load with no offers is ready too: the saved entries then
  // record why they have no price instead of being left blank. A failed offer
  // load is not ready unless a cached catalogue is still usable.
  const offersReady = !offers.isLoading && (offers.error == null || offers.stale);
  const ready = assumptionsHydrated && !catalogLoading && gpuOptions.length > 0 && offersReady;
  const costSources = React.useMemo<ComparisonCostSources | null>(() => {
    if (!ready) return null;
    return {
      rentedOffers: offers.rented,
      purchasedServers: offers.purchased,
      tdpBySystem: new Map(gpuOptions.map(gpu => [gpu.systemId, gpu.tdpWatts])),
      assumptions,
      preferredProvider: preferredCloudProvider,
    };
  }, [ready, offers.rented, offers.purchased, gpuOptions, assumptions, preferredCloudProvider]);

  return <CompareResults costSources={costSources} />;
}
