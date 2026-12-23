'use client';

import * as React from 'react';
import { Button, Tooltip } from '@patternfly/react-core';
import CompassIcon from '@patternfly/react-icons/dist/esm/icons/compass-icon';
import { usePageActionsPinned } from '@/components/layout/PageActions';
import { usePageTour } from './usePageTour';

/**
 * Header button that starts the tour registered for the current route.
 * Renders nothing when the route has no tour, so pages do not need a flag.
 * Inside pinned PageActions it shrinks to an icon, so the controls that matter
 * most keep their labels.
 */
export function TourButton() {
  const { tour, startTour } = usePageTour();
  const pinned = usePageActionsPinned();
  if (!tour) return null;

  if (pinned) {
    return (
      <Tooltip content="Take a tour">
        <Button
          variant="secondary"
          icon={<CompassIcon />}
          onClick={startTour}
          aria-label="Take a tour"
        />
      </Tooltip>
    );
  }

  return (
    <Button variant="secondary" icon={<CompassIcon />} onClick={startTour}>
      Take a tour
    </Button>
  );
}
