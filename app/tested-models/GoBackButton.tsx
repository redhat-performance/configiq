'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import styles from './TestedModels.module.css'

interface GoBackButtonProps {
  /**
   * Where to go when there is no history entry to return to, as when a shared
   * link is the first page in a fresh tab. Each page names its own parent
   * rather than assuming the tool that opened it.
   */
  fallbackHref: string
}

interface NavigationApi {
  canGoBack?: boolean
}

/**
 * Whether the browser has an entry behind this one.
 *
 * `history.length` counts forward entries too, so after going back it still
 * reports the entry that was just left and "Go back" would do nothing. The
 * Navigation API answers the direction, and is used where the browser has it;
 * the length is only a fallback for browsers that do not.
 */
function canGoBack(): boolean {
  const navigation = (window as Window & { navigation?: NavigationApi }).navigation
  return navigation?.canGoBack ?? window.history.length > 1
}

/**
 * Returns to the page the reader arrived from.
 *
 * These pages are reached from more than one tool, so a fixed destination
 * would send readers from one tool to a page they never visited. The browser
 * already records the origin; this control follows it and only falls back to
 * the page's parent when there is nothing to go back to.
 */
export function GoBackButton({ fallbackHref }: GoBackButtonProps) {
  const router = useRouter()
  return (
    <button
      type="button"
      className={styles.backButton}
      onClick={() => {
        if (canGoBack()) router.back()
        else router.push(fallbackHref)
      }}
    >
      Go back
    </button>
  )
}
