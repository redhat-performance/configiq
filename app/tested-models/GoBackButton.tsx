'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import styles from './TestedModels.module.css'

/**
 * Returns to the page the reader arrived from.
 *
 * These pages are reached from more than one tool, so a fixed destination
 * would send readers from one tool to a page they never visited. The browser
 * already records the origin; this control names the intent instead of
 * guessing a route.
 */
export function GoBackButton() {
  const router = useRouter()
  return (
    <button type="button" className={styles.backButton} onClick={() => router.back()}>
      Go back
    </button>
  )
}
