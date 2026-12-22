'use client';

import * as React from 'react';
import { Button, Tooltip } from '@patternfly/react-core';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';

import type { EngineSection } from '@/lib/api/engine';

import { DeployArtifactDialog } from './DeployArtifactDialog';
import styles from './DeployArtifactButton.module.css';

export interface DeployArtifactButtonProps {
  /** The limits the displayed result evaluated, or null when it reported none. */
  engine: EngineSection | null;
  /** Catalog system identifier the result used. */
  system: string;
  isl: number;
  osl: number;
  concurrency?: number | null;
  /** The model's config.json when the evaluation supplied one. */
  modelConfigData?: Record<string, unknown> | null;
  /**
   * Why the action is unavailable right now (a calculation in flight, stale
   * inputs, no result), or null when it is available.
   */
  disabledReason: string | null;
  /** Menu-sized variant for a dense result header. */
  size?: 'sm' | 'default';
  /**
   * Render a square, bordered, icon-only control for a dense table header
   * instead of a labelled link. The tooltip carries the label the link would
   * have shown.
   */
  iconOnly?: boolean;
  /**
   * The result this action acts on, so an icon-only control's accessible name
   * says which column it deploys rather than repeating "Deploy artifact".
   */
  accessibleName?: string;
}

/**
 * Open the deployment dialog for the displayed result.
 *
 * The control only appears when the reader enabled deployment artifacts in
 * Settings; the REST and MCP endpoints are not gated.
 */
export function DeployArtifactButton({
  engine,
  system,
  isl,
  osl,
  concurrency,
  modelConfigData,
  disabledReason,
  size = 'default',
  iconOnly = false,
  accessibleName,
}: DeployArtifactButtonProps) {
  const [isOpen, setIsOpen] = React.useState(false);

  const reason = disabledReason
    ?? (engine == null
      ? 'This result did not report the engine limits a deployment is rendered from.'
      : null);

  const label = accessibleName == null ? 'Deploy artifact' : `Deploy artifact for ${accessibleName}`;
  // The reason alone leaves two columns with identically named disabled
  // controls, so an unavailable action still says which result it belongs to.
  const unavailable = accessibleName == null
    ? `Deploy artifact unavailable. ${reason}`
    : `Deploy artifact unavailable for ${accessibleName}. ${reason}`;

  const button = (
    <Button
      variant={iconOnly ? 'control' : 'link'}
      size={iconOnly ? 'sm' : size}
      className={iconOnly ? styles.iconButton : undefined}
      icon={<CubesIcon />}
      onClick={() => setIsOpen(true)}
      isDisabled={reason != null}
      aria-label={reason != null
        ? unavailable
        // An icon-only control has no visible text, and a named one is
        // distinguished from the page's other deploy actions; both need the
        // label. An unnamed labelled link already reads its visible text.
        : iconOnly || accessibleName != null ? label : undefined}
    >
      {iconOnly ? null : 'Deploy artifact'}
    </Button>
  );

  // A labelled link states what it does, so a tooltip would only repeat it. The
  // icon-only control has no visible text, so it always explains itself; when
  // the action is unavailable the reason follows the label. The span is the
  // hover and focus target because a disabled button receives neither.
  let control: React.ReactNode = button;
  if (reason != null) {
    control = (
      <Tooltip content={reason}>
        <span tabIndex={0} className={iconOnly ? styles.disabledTarget : undefined}>
          {button}
        </span>
      </Tooltip>
    );
  } else if (iconOnly) {
    control = <Tooltip content="Deploy artifact">{button}</Tooltip>;
  }

  return (
    <>
      {control}
      <DeployArtifactDialog
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        engine={engine}
        system={system}
        isl={isl}
        osl={osl}
        concurrency={concurrency ?? null}
        modelConfigData={modelConfigData ?? null}
      />
    </>
  );
}
