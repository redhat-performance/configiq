import * as React from 'react'
import { Alert, ExpandableSection } from '@patternfly/react-core'
import { presentApiError, type ApiErrorSubject } from '@/lib/utils/api-error'
import styles from './ApiErrorAlert.module.css'

interface ApiErrorAlertProps {
  code: string | null | undefined
  message: string | null | undefined
  /** Headline used when the code has no more specific title. */
  failureTitle: string
  /** Request values the user selected, already spelled for display. */
  subject?: ApiErrorSubject
  /** Override the code-derived title, e.g. for an aggregate failure. */
  title?: string
  children?: React.ReactNode
  id?: string
  testId?: string
  className?: string
}

/**
 * One error pattern for simulator-backed pages: a plain-language summary, any
 * page-specific guidance, and the backend diagnostic under an expander.
 */
export function ApiErrorAlert({
  code,
  message,
  failureTitle,
  subject,
  title,
  children,
  id,
  testId,
  className,
}: ApiErrorAlertProps) {
  const presented = presentApiError(code, message, { failureTitle, subject })

  return (
    <div id={id} tabIndex={id ? -1 : undefined} className={[styles.wrapper, className].filter(Boolean).join(' ')} data-testid={testId}>
      <Alert variant={presented.variant} isInline title={title ?? presented.title}>
        <p className={styles.summary}>{presented.summary}</p>
        {children}
        {presented.hint && <p className={styles.hint}>{presented.hint}</p>}
        {presented.technicalDetail && (
          <ExpandableSection toggleText="Technical details" className={styles.details}>
            {code && (
              <p className={styles.code}>
                Error code: <code>{code}</code>
              </p>
            )}
            <pre className={styles.raw}>{presented.technicalDetail}</pre>
          </ExpandableSection>
        )}
      </Alert>
    </div>
  )
}
