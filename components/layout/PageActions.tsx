'use client';

import * as React from 'react';
import styles from './PageActions.module.css';

/** The width at which PageActions.module.css starts pinning the group. */
const STICKY_QUERY = '(min-width: 768px)';

const PinnedContext = React.createContext(false);

/** True while the surrounding PageActions is pinned to the top of the pane. */
export function usePageActionsPinned(): boolean {
  return React.useContext(PinnedContext);
}

/**
 * The page's header actions (save, deploy, copy, tour). Render it as the first
 * child of the page container, before the title: it stays in view while the
 * page scrolls, and tells its children when it is pinned so a control can
 * shrink.
 */
export function PageActions({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = React.useState(false);

  React.useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    // Below the breakpoint the stylesheet makes the group static, so being
    // partly scrolled out of view does not mean it is pinned.
    const query = typeof window.matchMedia === 'function'
      ? window.matchMedia(STICKY_QUERY)
      : null;
    let observer: IntersectionObserver | null = null;

    const stop = () => {
      observer?.disconnect();
      observer = null;
    };
    const sync = () => {
      stop();
      if (query && !query.matches) {
        setPinned(false);
        return;
      }
      // The element sticks a couple of pixels above the pane edge, so it is
      // pinned exactly when part of it is clipped.
      observer = new IntersectionObserver(
        ([entry]) => setPinned(entry.intersectionRatio < 0.99),
        { threshold: [0.99] },
      );
      observer.observe(el);
    };

    sync();
    query?.addEventListener('change', sync);
    return () => {
      query?.removeEventListener('change', sync);
      stop();
    };
  }, []);

  return (
    <PinnedContext.Provider value={pinned}>
      <div ref={ref} className={`${styles.root} ${pinned ? styles.pinned : ''}`}>
        <div className={styles.group} role="group" aria-label="Page actions">
          {children}
        </div>
      </div>
    </PinnedContext.Provider>
  );
}
