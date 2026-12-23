import { httpsOrigin } from '../../shared/embed-protocol/origin';
import {
  capabilityResponseSchema, operationResponseSchema, navigationOfferSchema,
  navigateRequestSchema, pluginIdentitySchema, CHANNEL, type EmbedCapabilities,
} from '../../shared/embed-protocol/protocol';
import type { DeploymentOperation } from '../../shared/embed-protocol/protocol';
import {
  recipesOfferSchema, recipesResponseSchema, type RecipesError, type RecipesOperation,
} from '../../shared/embed-protocol/recipes';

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

type RecipesCapabilitiesValue = NonNullable<EmbedCapabilities['recipes']>;

/** A refusal from the recipes relay, with a code the page can act on. */
export class RecipesRequestError extends Error {
  constructor(readonly detail: RecipesError) {
    super(detail.message);
  }

  get code() { return this.detail.code; }
}

/**
 * Ask the pinned dashboard to run one recipes operation as the signed-in user.
 *
 * Like a deployment request, the origin comes from the handshake and never from
 * this call, and a page that is not framed has nowhere to send it. The answer is
 * data or a coded error; no credential crosses the channel in either direction.
 */
export function requestRecipes(
  dashboardOrigin: string,
  operation: RecipesOperation,
  hostWindow: Window = window,
): Promise<unknown> {
  httpsOrigin.parse(dashboardOrigin);
  const parent = hostWindow.parent;
  if (parent === hostWindow) return Promise.reject(new Error('Dashboard adapter is unavailable.'));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timeout); hostWindow.removeEventListener('message', receive); };
    const receive = (event: Event) => {
      const message = event as MessageEvent<unknown>;
      if (message.origin !== dashboardOrigin || message.source !== parent) return;
      const parsed = recipesResponseSchema.safeParse(message.data);
      if (!parsed.success || parsed.data.requestId !== requestId) return;
      finish();
      if (parsed.data.error) reject(new RecipesRequestError(parsed.data.error));
      else resolve(parsed.data.result);
    };
    const timeout = setTimeout(() => {
      finish();
      reject(new RecipesRequestError({ code: 'recipes_unavailable', message: 'The recipes request timed out.' }));
    }, 90_000);
    hostWindow.addEventListener('message', receive);
    parent.postMessage({ channel: CHANNEL, type: 'recipes:request', requestId, operation }, dashboardOrigin);
  });
}

export const CAPABILITY_REFRESH_MS = 15_000;
export const CAPABILITY_TIMEOUT_MS = 5_000;

/**
 * Ask the pinned dashboard to render one of its own routes.
 *
 * Fire and forget: the dashboard advertises which site paths it has an entry
 * for, and moving the console is its decision. A page that is not framed, or
 * has lost its pin, does nothing — the caller keeps its own behaviour.
 */
export function requestNavigation(
  dashboardOrigin: string,
  path: string,
  currentWindow: Window = window,
  parent: Window = window.parent,
): boolean {
  httpsOrigin.parse(dashboardOrigin);
  if (parent === currentWindow) return false;
  const parsed = navigateRequestSchema.safeParse({ channel: CHANNEL, type: 'navigate:request', path });
  if (!parsed.success) return false;
  parent.postMessage(parsed.data, dashboardOrigin);
  return true;
}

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
  let session: DashboardSession | null = null;
  // The offered paths live beside the session: the offer is a message of its
  // own, so an older page ignores it and an older console never sends it.
  let offered: { origin: string; paths: readonly string[] } | null = null;
  // The bundle's version arrives the same way, and belongs to the same session.
  let identity: { origin: string; version: string } | null = null;
  // And so does the recipes offer: the console sends it when it has something to
  // offer, and never when it does not.
  let recipes: { origin: string; capabilities: RecipesCapabilitiesValue } | null = null;
  let timeout: ReturnType<typeof setTimeout>;

  const deliver = () => {
    if (!session) return;
    onSession({
      origin: session.origin,
      capabilities: {
        ...session.capabilities,
        ...(offered?.origin === session.origin ? { paths: offered.paths } : {}),
        ...(identity?.origin === session.origin ? { pluginVersion: identity.version } : {}),
        ...(recipes?.origin === session.origin ? { recipes: recipes.capabilities } : {}),
      },
    });
  };

  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== parent) return;
    if (!allowed.includes(event.origin)) return;
    if (pinned !== null && event.origin !== pinned) return;
    const parsed = capabilityResponseSchema.safeParse(event.data);
    if (parsed.success && parsed.data.requestId === pending) {
      pinned ??= event.origin;
      pending = null; // Reject duplicate/replayed responses, including capability upgrades.
      clearTimeout(timeout);
      session = { origin: event.origin, capabilities: parsed.data.capabilities };
      deliver();
      return;
    }
    const offer = navigationOfferSchema.safeParse(event.data);
    if (offer.success) {
      // Only from the dashboard a capability reply already pinned: an offer
      // does not identify a framer by itself, and it must not create a session.
      if (pinned === null || pinned !== event.origin) return;
      offered = { origin: event.origin, paths: offer.data.paths };
      deliver();
      return;
    }
    const plugin = pluginIdentitySchema.safeParse(event.data);
    if (plugin.success) {
      // Same rule as the offer: a version is metadata about the session, not a
      // way to open one.
      if (pinned === null || pinned !== event.origin) return;
      identity = { origin: event.origin, version: plugin.data.version };
      deliver();
      return;
    }
    const offerOfRecipes = recipesOfferSchema.safeParse(event.data);
    if (offerOfRecipes.success) {
      // The same rule again: an offer describes the pinned session, it does not
      // open one.
      if (pinned === null || pinned !== event.origin) return;
      // `null` withdraws what the console offered before.
      recipes = offerOfRecipes.data.capabilities
        ? { origin: event.origin, capabilities: offerOfRecipes.data.capabilities }
        : null;
      deliver();
    }
  };
  const probe = () => {
    pending = crypto.randomUUID();
    // Clear the previous timer: an answer that arrives just after a refresh
    // must not let the older timer report the dashboard as gone.
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      pending = null;
      session = null;
      // The offer belongs to that session. Dropping it means a reconnect shows
      // no navigation until the console offers its paths again, rather than
      // keeping a list a now-silent console was responsible for.
      offered = null;
      identity = null;
      recipes = null;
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
