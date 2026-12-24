'use client';

import * as React from 'react';
import { Button, Tooltip } from '@patternfly/react-core';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';

import type { EngineSection } from '@/lib/api/engine';

import { DeployArtifactDialog } from './DeployArtifactDialog';
import styles from './DownloadManifestButton.module.css';

export interface DownloadManifestButtonProps {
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
   * The result this action acts on, so a control's accessible name says which
   * column it downloads for rather than repeating "Download manifest".
   */
  accessibleName?: string;
}

/**
 * Open the download dialog for the displayed result.
 *
 * The standalone counterpart of the framed **Deploy** control: a public page
 * has no cluster to create into, so it offers the rendered manifest for
 * download. Callers render it only when the deployment can render artifacts
 * (`capabilities.deploy`) and never beside the framed control. The visible label
 * is short, so the accessible name and the tooltip say what is downloaded.
 */
export function DownloadManifestButton({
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
}: DownloadManifestButtonProps) {
  const [isOpen, setIsOpen] = React.useState(false);

  const reason = disabledReason
    ?? (engine == null
      ? 'This result did not report the engine limits a deployment is rendered from.'
      : null);

  const label = accessibleName == null ? 'Download manifest' : `Download manifest for ${accessibleName}`;
  // The reason alone leaves two columns with identically named disabled
  // controls, so an unavailable action still says which result it belongs to.
  const unavailable = accessibleName == null
    ? `Download manifest unavailable. ${reason}`
    : `Download manifest unavailable for ${accessibleName}. ${reason}`;

  const button = (
    <Button
      variant={iconOnly ? 'control' : 'link'}
      size={iconOnly ? 'sm' : size}
      className={iconOnly ? styles.iconButton : undefined}
      icon={<DownloadIcon />}
      onClick={() => setIsOpen(true)}
      isDisabled={reason != null}
      // The visible text is only "Download", so every state names what is
      // downloaded. The name still contains the visible text.
      aria-label={reason != null ? unavailable : label}
    >
      {iconOnly ? null : 'Download'}
    </Button>
  );

  // The label is short, so the tooltip says what is downloaded; when the action
  // is unavailable it gives the reason instead. The span is the hover and focus
  // target because a disabled button receives neither.
  let control: React.ReactNode = <Tooltip content="Download manifest">{button}</Tooltip>;
  if (reason != null) {
    control = (
      <Tooltip content={reason}>
        <span tabIndex={0} className={iconOnly ? styles.disabledTarget : undefined}>
          {button}
        </span>
      </Tooltip>
    );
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
