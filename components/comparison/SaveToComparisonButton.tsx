'use client';

import * as React from 'react';
import { Button, Tooltip } from '@patternfly/react-core';
import BookmarkIcon from '@patternfly/react-icons/dist/esm/icons/bookmark-icon';
import CheckIcon from '@patternfly/react-icons/dist/esm/icons/check-icon';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';

import { upsertComparisonEntry } from '@/lib/comparison/storage';
import type { ComparisonEntry } from '@/lib/comparison/types';

import styles from './SaveToComparisonButton.module.css';

const FEEDBACK_MS = 4000;

const IDLE_LABEL = 'Save result';
const SAVED_LABEL = 'Saved';
const ERROR_LABEL = 'Not saved';

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

type SaveOutcome = { ok: true } | { ok: false; problem: string };

interface SaveToComparisonButtonProps<T> {
  /**
   * Build the snapshot at the moment of saving, or null when there is no
   * result to save. Building on click keeps the saved figures the ones the
   * button was pressed against.
   */
  buildEntry: () => T | null;
  /**
   * Where the snapshot is written. Defaults to the comparison set of sized
   * results; a page whose results are a different kind of record supplies its own.
   */
  persist?: (entry: T) => SaveOutcome;
  /** Why saving is unavailable right now, or null when it is available. */
  disabledReason: string | null;
  /**
   * Names the result in the accessible label when the page shows more than one
   * configuration, so "Save result" says what it saves.
   */
  accessibleName?: string;
  /**
   * Render a plain icon-only control for a dense table column, matching the
   * neighbouring row actions. It shows the same bookmark/check/error icons as
   * the labelled control, so one action never has two visual identities.
   */
  iconOnly?: boolean;
}

/**
 * Save the current result to the browser-local comparison set.
 *
 * The snapshot is written on this device only; nothing is sent to a ConfigIQ
 * service. Feedback is the control's own label, so the header never grows a
 * status sentence and the neighbouring actions do not move. A refusal is
 * announced in a hidden live region and its reason is available on the button
 * itself, rather than printed inline where it would reflow the toolbar.
 */
export function SaveToComparisonButton<T = ComparisonEntry>({
  buildEntry,
  persist,
  disabledReason,
  accessibleName,
  iconOnly = false,
}: SaveToComparisonButtonProps<T>) {
  const [state, setState] = React.useState<SaveState>({ kind: 'idle' });

  React.useEffect(() => {
    if (state.kind === 'idle') return;
    const timer = window.setTimeout(() => setState({ kind: 'idle' }), FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [state]);

  const handleClick = () => {
    const entry = buildEntry();
    if (entry == null) {
      setState({ kind: 'error', message: 'There is no result to save yet.' });
      return;
    }
    const write = persist ?? (upsertComparisonEntry as unknown as (value: T) => SaveOutcome);
    const written = write(entry);
    setState(written.ok
      ? { kind: 'saved' }
      : { kind: 'error', message: written.problem });
  };

  const label = state.kind === 'saved'
    ? SAVED_LABEL
    : state.kind === 'error' ? ERROR_LABEL : IDLE_LABEL;

  const announcement = state.kind === 'saved'
    ? 'Saved to comparison.'
    : state.kind === 'error' ? `Not saved. ${state.message}` : '';

  const ariaLabel = disabledReason != null
    ? accessibleName == null
      ? `Save result unavailable. ${disabledReason}`
      : `Save result unavailable for ${accessibleName}. ${disabledReason}`
    : accessibleName == null
      ? iconOnly ? 'Save result' : undefined
      : `Save result for ${accessibleName}`;

  const icon = state.kind === 'saved'
    ? <CheckIcon />
    : state.kind === 'error' ? <ExclamationCircleIcon /> : <BookmarkIcon />;

  const button = (
    <Button
      variant="link"
      className={styles.button}
      icon={icon}
      onClick={handleClick}
      isDisabled={disabledReason != null}
      title={state.kind === 'error' ? state.message : undefined}
      aria-label={ariaLabel}
    >
      {label}
    </Button>
  );

  if (iconOnly) {
    // The dense column has no room for a visible label, so the tooltip carries
    // the same text the header control shows. The accessible name stays the
    // save action's name across states; the live region announces the result.
    const tooltip = disabledReason
      ?? (state.kind === 'saved'
        ? 'Saved to comparison.'
        : state.kind === 'error'
          ? `Not saved. ${state.message}`
          : accessibleName == null ? 'Save result' : `Save result for ${accessibleName}`);
    const control = (
      <Button
        variant="plain"
        size="sm"
        className={styles.iconButton}
        icon={icon}
        onClick={handleClick}
        isDisabled={disabledReason != null}
        title={state.kind === 'error' ? state.message : undefined}
        aria-label={ariaLabel ?? 'Save result'}
      />
    );
    return (
      <span className={styles.iconRoot}>
        {disabledReason == null ? (
          <Tooltip content={tooltip}>{control}</Tooltip>
        ) : (
          <Tooltip content={disabledReason}>
            <span tabIndex={0} className={styles.disabledIcon}>
              {control}
            </span>
          </Tooltip>
        )}
        <span role="status" aria-live="polite" className={styles.status}>
          {announcement}
        </span>
      </span>
    );
  }

  // A hidden copy of each label reserves the widest state inside one grid cell,
  // so swapping the label never changes the control's width or nudges the
  // actions beside it. The live region is off-screen for the same reason.
  return (
    <div className={styles.root}>
      <span className={styles.stack}>
        {[IDLE_LABEL, SAVED_LABEL, ERROR_LABEL].map(text => (
          <span key={text} className={styles.ghost} aria-hidden="true">
            <Button component="span" variant="link" icon={<BookmarkIcon />}>{text}</Button>
          </span>
        ))}
        {disabledReason == null ? button : (
          <Tooltip content={disabledReason}>
            <span tabIndex={0} className={styles.disabled}>
              {button}
            </span>
          </Tooltip>
        )}
      </span>
      <span role="status" aria-live="polite" className={styles.status}>
        {announcement}
      </span>
    </div>
  );
}
