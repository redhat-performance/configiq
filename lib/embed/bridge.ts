import { httpsOrigin } from '../../shared/embed-protocol/origin';
import {
  capabilityResponseSchema, operationResponseSchema, CHANNEL, type EmbedCapabilities,
} from '../../shared/embed-protocol/protocol';
import type { DeploymentOperation } from '../../shared/embed-protocol/protocol';

/**
 * Ask the pinned dashboard to run one deployment operation.
 *
 * The origin comes from the handshake, never from this request, so a page that
 * somehow lost its pin cannot send an operation anywhere.
 */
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

/** The dashboard that framed this page, and what it permits. */
export interface DashboardSession {
  /** The pinned dashboard origin: the only one allowed to drive deployment. */
  origin: string;
  capabilities: EmbedCapabilities;
}

/**
 * UI capability discovery only. No credentials or deployment requests cross
 * this boundary. The parent adapter must re-authorize actual actions later.
 *
 * The page is given a list of origins it may answer, because one deployment can
 * be embedded in several dashboards and none of them is more trusted than the
 * others. A capability request is posted to each allowed origin; the browser
 * delivers it only to the parent if the parent's own origin matches, so the
 * page learns which one framed it from the reply rather than from a referrer or
 * a query parameter. The first valid reply pins that origin, and a page already
 * pinned will not be driven by a second dashboard.
 */
export function connectDashboard(
  dashboardOrigins: readonly string[],
  onSession: (session: DashboardSession | null) => void,
  currentWindow: Window = window,
): () => void {
  const allowed = dashboardOrigins.map(origin => httpsOrigin.parse(origin));
  if (allowed.length === 0) throw new Error('No dashboard origin is configured.');
  const parent = currentWindow.parent;
  if (parent === currentWindow) return () => {};
  let pending: string | null = null;
  let pinned: string | null = null;
  let timeout: ReturnType<typeof setTimeout>;

  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== parent) return;
    if (!allowed.includes(event.origin)) return;
    if (pinned !== null && event.origin !== pinned) return;
    const parsed = capabilityResponseSchema.safeParse(event.data);
    if (!parsed.success || parsed.data.requestId !== pending) return;
    pinned ??= event.origin;
    pending = null; // Reject duplicate/replayed responses, including capability upgrades.
    clearTimeout(timeout);
    onSession({ origin: event.origin, capabilities: parsed.data.capabilities });
  };
  const probe = () => {
    pending = crypto.randomUUID();
    // Clear the previous timer: an answer that arrives just after a refresh
    // must not let the older timer report the dashboard as gone.
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      pending = null;
      onSession(null);
    }, CAPABILITY_TIMEOUT_MS);
    // An origin that is not the parent's is not delivered to anyone, so this
    // reaches the framing dashboard and no other.
    for (const origin of allowed) {
      parent.postMessage({ channel: CHANNEL, type: 'capabilities:request', requestId: pending }, origin);
    }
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
