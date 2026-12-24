'use client';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { embedConfigSchema } from '@/shared/embed-protocol/config';
import type { EmbedCapabilities, DeploymentOperation } from '@/shared/embed-protocol/protocol';
import type { RecipesCapabilities, RecipesOperation } from '@/shared/embed-protocol/recipes';

/**
 * The dashboard this page is embedded in, when there is one.
 *
 * `origin` is pinned by the capability handshake, so a page can only be driven
 * by a dashboard whose origin this deployment lists. `request` refuses to send
 * anything before that pin exists. `navigate` moves the console only to a page
 * it offered; a page with no entries keeps its links inside the frame.
 * `answered` says whether the dashboard has replied at all, which is what tells
 * a framed page whether its hidden chrome should come back. `recipes` is what the
 * console offered about the recipes service, or null when it offered nothing: a
 * page with null shows no recipes control, and `requestRecipes` refuses.
 */
const EmbedContext = createContext<{
  canDeploy: boolean;
  paths: readonly string[];
  pluginVersion: string | null;
  answered: boolean;
  /** Whether a dashboard replied. A page that is not framed has no console to wait for. */
  framed: boolean;
  recipes: RecipesCapabilities | null;
  request: (operation: DeploymentOperation) => Promise<unknown>;
  requestRecipes: (operation: RecipesOperation) => Promise<unknown>;
  navigate: (path: string) => void;
}>({
  canDeploy: false,
  paths: [],
  pluginVersion: null,
  answered: false,
  framed: false,
  recipes: null,
  request: async () => { throw new Error('Dashboard adapter is unavailable.'); },
  requestRecipes: async () => { throw new Error('Dashboard adapter is unavailable.'); },
  navigate: () => {},
});

export function EmbedProvider({ children }: { children: ReactNode }) {
  const [state, setSession] = useState<{
    session: { origin: string; capabilities: EmbedCapabilities } | null;
    // Whether the framer question is settled: a dashboard has replied, gone
    // quiet, or this deployment turned out not to talk to one at all. A page
    // still waiting is not the same as one whose framer offers nothing, and the
    // difference decides whether a framed page gets its own chrome back.
    answered: boolean;
  }>({ session: null, answered: false });
  const session = state.session;

  useEffect(() => {
    const abort = new AbortController();
    let disconnect: (() => void) | undefined;
    const settle = () => {
      if (!abort.signal.aborted) setSession(current => ({ ...current, answered: true }));
    };
    async function connect() {
      try {
        const response = await fetch('/api/integration', { cache: 'no-store', signal: abort.signal });
        if (!response.ok) {
          // An unreadable configuration is settled, not pending: no dashboard
          // can be reached from this page, so its own chrome has to come back.
          settle();
          return;
        }
        const config = embedConfigSchema.parse(await response.json());
        if (config.mode !== 'embedded' || window.parent === window) {
          settle();
          return;
        }
        const { connectDashboard } = await import('@/lib/embed/bridge');
        if (!abort.signal.aborted) {
          disconnect = connectDashboard(config.dashboardOrigins, next => {
            setSession({ session: next, answered: true });
          });
        }
      } catch {
        // Fail closed: public pages and sizing still work without integration.
        settle();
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
    // Reported by the bundle after the handshake. Null is "no bundle identity
    // was announced", which is not the same as the site's version.
    pluginVersion: session?.capabilities.pluginVersion ?? null,
    answered: state.answered,
    framed: session !== null,
    recipes: session?.capabilities.recipes ?? null,
    request: async (operation: DeploymentOperation) => {
      if (!session || !session.capabilities.deploy) {
        throw new Error('Dashboard adapter is unavailable.');
      }
      const { requestDeployment } = await import('@/lib/embed/bridge');
      return requestDeployment(session.origin, operation);
    },
    requestRecipes: async (operation: RecipesOperation) => {
      // Only after the console offered recipes: a request to a console that did
      // not is a request nobody will answer.
      if (!session || !session.capabilities.recipes) {
        throw new Error('Dashboard adapter is unavailable.');
      }
      const { requestRecipes } = await import('@/lib/embed/bridge');
      return requestRecipes(session.origin, operation);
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
