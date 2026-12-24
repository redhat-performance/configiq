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
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  if (!tour) return null;

  // The same Tooltip and Button render in both states, so the button keeps
  // keyboard focus when the group pins. The tooltip is driven from hover and
  // focus here rather than by the Tooltip's own triggers: it only reads
  // isVisible when that value changes, so a tooltip left open by a trigger
  // would stay up after the group unpins.
  return (
    <Tooltip
      content="Take a tour"
      aria="none"
      trigger="manual"
      isVisible={pinned && (hovered || focused)}
    >
      <Button
        variant="secondary"
        icon={<CompassIcon />}
        onClick={startTour}
        aria-label={pinned ? 'Take a tour' : undefined}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setHovered(false);
            setFocused(false);
          }
        }}
      >
        {pinned ? null : 'Take a tour'}
      </Button>
    </Tooltip>
  );
}
