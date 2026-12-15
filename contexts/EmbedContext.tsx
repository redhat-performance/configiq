'use client';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { embedConfigSchema } from '@/shared/embed-protocol/config';
import type { EmbedCapabilities, DeploymentOperation } from '@/shared/embed-protocol/protocol';

/**
 * The dashboard this page is embedded in, when there is one.
 *
 * `origin` is pinned by the capability handshake, so a page can only be driven
 * by a dashboard whose origin this deployment lists. `request` refuses to send
 * anything before that pin exists. `navigate` moves the console only to a page
 * it offered; a page with no entries keeps its links inside the frame.
 * `answered` says whether the dashboard has replied at all, which is what tells
 * a framed page whether its hidden chrome should come back.
 */
const EmbedContext = createContext<{
  canDeploy: boolean;
  paths: readonly string[];
  answered: boolean;
  request: (operation: DeploymentOperation) => Promise<unknown>;
  navigate: (path: string) => void;
}>({
  canDeploy: false,
  paths: [],
  answered: false,
  request: async () => { throw new Error('Dashboard adapter is unavailable.'); },
  navigate: () => {},
});

export function EmbedProvider({ children }: { children: ReactNode }) {
  const [state, setSession] = useState<{
    session: { origin: string; capabilities: EmbedCapabilities } | null;
    // Whether the dashboard has replied, successfully or by going quiet. A page
    // that has not heard from its framer yet is not the same as one whose
    // framer offers nothing.
    answered: boolean;
  }>({ session: null, answered: false });
  const session = state.session;

  useEffect(() => {
    const abort = new AbortController();
    let disconnect: (() => void) | undefined;
    async function connect() {
      try {
        const response = await fetch('/api/integration', { cache: 'no-store', signal: abort.signal });
        if (!response.ok) return;
        const config = embedConfigSchema.parse(await response.json());
        if (config.mode !== 'embedded' || window.parent === window) return;
        const { connectDashboard } = await import('@/lib/embed/bridge');
        if (!abort.signal.aborted) {
          disconnect = connectDashboard(config.dashboardOrigins, next => {
            setSession({ session: next, answered: true });
          });
        }
      } catch {
        // Fail closed: public pages and sizing still work without integration.
      }
    }
    void connect();
    return () => { abort.abort(); disconnect?.(); };
  }, []);

  // One identity per session, so the click listener and the deploy request
  // always use the current pin. A capability refresh replaces them; React
  // re-subscribes then rather than acting on a stale origin or path list.
  const paths = useMemo(() => session?.capabilities.paths ?? [], [session]);
  const value = useMemo(() => ({
    canDeploy: session?.capabilities.deploy === true,
    paths,
    answered: state.answered,
    request: async (operation: DeploymentOperation) => {
      if (!session || !session.capabilities.deploy) {
        throw new Error('Dashboard adapter is unavailable.');
      }
      const { requestDeployment } = await import('@/lib/embed/bridge');
      return requestDeployment(session.origin, operation);
    },
    navigate: (path: string) => {
      if (!session || !paths.includes(path)) return;
      void import('@/lib/embed/bridge').then(({ requestNavigation }) => {
        requestNavigation(session.origin, path);
      });
    },
  }), [session, paths, state.answered]);

  return (
    <EmbedContext.Provider value={value}>
      {children}
    </EmbedContext.Provider>
  );
}

export function useEmbed() {
  return useContext(EmbedContext);
}
