'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { embedConfigSchema } from '@/shared/embed-protocol/config';
import type { EmbedCapabilities, DeploymentOperation } from '@/shared/embed-protocol/protocol';

/**
 * The dashboard this page is embedded in, when there is one.
 *
 * `origin` is pinned by the capability handshake, so a page can only be driven
 * by a dashboard whose origin this deployment lists. `request` refuses to send
 * anything before that pin exists.
 */
const EmbedContext = createContext<{
  canDeploy: boolean;
  request: (operation: DeploymentOperation) => Promise<unknown>;
}>({
  canDeploy: false,
  request: async () => { throw new Error('Dashboard adapter is unavailable.'); },
});

export function EmbedProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<{
    origin: string;
    capabilities: EmbedCapabilities;
  } | null>(null);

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
          disconnect = connectDashboard(config.dashboardOrigins, setSession);
        }
      } catch {
        // Fail closed: public pages and sizing still work without integration.
      }
    }
    void connect();
    return () => { abort.abort(); disconnect?.(); };
  }, []);

  return (
    <EmbedContext.Provider value={{
      canDeploy: session?.capabilities.deploy === true,
      request: async operation => {
        if (!session || !session.capabilities.deploy) {
          throw new Error('Dashboard adapter is unavailable.');
        }
        const { requestDeployment } = await import('@/lib/embed/bridge');
        return requestDeployment(session.origin, operation);
      },
    }}>
      {children}
    </EmbedContext.Provider>
  );
}

export function useEmbed() {
  return useContext(EmbedContext);
}

/** Render no deployment UI at all unless a trusted adapter enables it. */
export function DeploymentControls({ children }: { children: ReactNode }) {
  const { canDeploy } = useEmbed();
  return canDeploy ? children : null;
}
