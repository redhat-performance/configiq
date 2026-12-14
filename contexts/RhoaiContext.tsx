'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { integrationConfigSchema } from '@/lib/rhoai/config';
import type { RhoaiCapabilities } from '@/lib/rhoai/protocol';
import type { DeploymentOperation } from '@/lib/rhoai/operations';

const RhoaiContext = createContext<{
  canDeploy: boolean;
  request: (operation: DeploymentOperation) => Promise<unknown>;
}>({
  canDeploy: false,
  request: async () => { throw new Error('Dashboard adapter is unavailable.'); },
});

export function RhoaiProvider({ children }: { children: ReactNode }) {
  const [capabilities, setCapabilities] = useState<RhoaiCapabilities | null>(null);
  const [origin, setOrigin] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    let disconnect: (() => void) | undefined;
    async function connect() {
      try {
        const response = await fetch('/api/integration', { cache: 'no-store', signal: abort.signal });
        if (!response.ok) return;
        const config = integrationConfigSchema.parse(await response.json());
        if (config.mode !== 'rhoai' || window.parent === window) return;
        const { connectRhoai } = await import('@/lib/rhoai/bridge');
        if (!abort.signal.aborted) {
          setOrigin(config.dashboardOrigin);
          disconnect = connectRhoai(config.dashboardOrigin, setCapabilities);
        }
      } catch {
        // Fail closed: public pages and sizing still work without integration.
      }
    }
    void connect();
    return () => { abort.abort(); disconnect?.(); };
  }, []);

  return (
    <RhoaiContext.Provider value={{
      canDeploy: capabilities?.deploy === true,
      request: async operation => {
        if (!origin || !capabilities?.deploy) throw new Error('Dashboard adapter is unavailable.');
        const { requestDeployment } = await import('@/lib/rhoai/bridge');
        return requestDeployment(origin, operation);
      },
    }}>
      {children}
    </RhoaiContext.Provider>
  );
}

export function useRhoai() {
  return useContext(RhoaiContext);
}

/** Render no deployment UI at all unless a trusted adapter enables it. */
export function RhoaiDeploymentControls({ children }: { children: ReactNode }) {
  const { canDeploy } = useRhoai();
  return canDeploy ? children : null;
}
