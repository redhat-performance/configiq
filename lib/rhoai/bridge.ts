import { httpsOrigin } from './config';
import { capabilityResponseSchema, operationResponseSchema, CHANNEL, type RhoaiCapabilities } from './protocol';
import type { DeploymentOperation } from './operations';

export function requestDeployment(dashboardOrigin: string, operation: DeploymentOperation): Promise<unknown> {
  httpsOrigin.parse(dashboardOrigin);
  if (window.parent === window) return Promise.reject(new Error('Dashboard adapter is unavailable.'));
  const parent = window.parent;
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timeout); window.removeEventListener('message', receive); };
    const receive = (event: MessageEvent<unknown>) => {
      if (event.origin !== dashboardOrigin || event.source !== parent) return;
      const parsed = operationResponseSchema.safeParse(event.data);
      if (!parsed.success || parsed.data.requestId !== requestId) return;
      finish();
      if (parsed.data.error) reject(new Error(parsed.data.error));
      else resolve(parsed.data.result);
    };
    const timeout = setTimeout(() => {
      finish();
      reject(new Error('Adapter response timed out. If submitting, check the project before retrying.'));
    }, 60_000);
    window.addEventListener('message', receive);
    parent.postMessage({ channel: CHANNEL, type: 'deployment:request', requestId, operation }, dashboardOrigin);
  });
}

export const CAPABILITY_REFRESH_MS = 15_000;
export const CAPABILITY_TIMEOUT_MS = 5_000;

/**
 * UI capability discovery only. No credentials or deployment requests cross
 * this boundary. The parent adapter must re-authorize actual actions later.
 */
export function connectRhoai(
  dashboardOrigin: string,
  onCapabilities: (capabilities: RhoaiCapabilities | null) => void,
  currentWindow: Window = window,
): () => void {
  httpsOrigin.parse(dashboardOrigin);
  const parent = currentWindow.parent;
  if (parent === currentWindow) return () => {};
  let pending: string | null = null;
  let timeout: ReturnType<typeof setTimeout>;

  const receive = (event: MessageEvent<unknown>) => {
    if (event.origin !== dashboardOrigin || event.source !== parent) return;
    const parsed = capabilityResponseSchema.safeParse(event.data);
    if (!parsed.success || parsed.data.requestId !== pending) return;
    pending = null; // Reject duplicate/replayed responses, including capability upgrades.
    clearTimeout(timeout);
    onCapabilities(parsed.data.capabilities);
  };
  const probe = () => {
    pending = crypto.randomUUID();
    timeout = setTimeout(() => {
      pending = null;
      onCapabilities(null);
    }, CAPABILITY_TIMEOUT_MS);
    parent.postMessage({ channel: CHANNEL, type: 'capabilities:request', requestId: pending }, dashboardOrigin);
  };

  currentWindow.addEventListener('message', receive);
  probe();
  const interval = setInterval(probe, CAPABILITY_REFRESH_MS);
  return () => {
    currentWindow.removeEventListener('message', receive);
    clearTimeout(timeout);
    clearInterval(interval);
    pending = null;
  };
}
