import type { ReactNode } from 'react';
import { Button, Spinner } from '@patternfly/react-core';
import styles from './CalculationActions.module.css';

export type CalculationStatus =
  | { state: 'pending'; message: string }
  | { state: 'success' | 'error'; message: string; targetId: string; linkLabel: string };

export function CalculationActions({ children, status }: {
  children: ReactNode;
  status?: CalculationStatus;
}) {
  return (
    <div className={styles.actions} data-tour="calculate">
      <div className={styles.buttons}>{children}</div>
      <div className={styles.feedback}>
        <span className={status?.state === 'error' ? styles.error : styles.status} role="status">
          {status?.state === 'pending' && <Spinner size="sm" className={styles.spinner} aria-hidden="true" />}
          {status?.message}
        </span>
        {status && status.state !== 'pending' && (
          <Button component="a" href={`#${status.targetId}`} variant="link" isInline>
            {status.linkLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
