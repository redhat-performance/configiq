import { httpsOrigin } from '../../shared/embed-protocol/origin';
import {
  capabilityRequestSchema, operationRequestSchema, navigateRequestSchema, CHANNEL,
  type EmbedCapabilities,
} from '../../shared/embed-protocol/protocol';
import type { DeploymentOperation } from '../../shared/embed-protocol/protocol';
import { recipesRequestSchema, type RecipesCapabilities } from '../../shared/embed-protocol/recipes';
import { RecipesFailure } from './recipes';
import { PLUGIN_VERSION } from './version';

/**
 * The console's relay to the recipes service. `offer` says what the site may be
 * told, and is null when there is nothing to offer; `execute` runs one validated
 * operation as the signed-in user.
 */
export interface RecipesHandler {
  offer: () => Promise<RecipesCapabilities | null>;
  execute: (operation: unknown) => Promise<unknown>;
}

/**
 * Parent-side entry point for the thin plugin. The plugin supplies its iframe
 * reference, exact ConfigIQ origin, a permission-aware capability resolver, and
 * the site paths it has an entry for. Importing this module does not import
 * React or the ConfigIQ UI.
 *
 * `entries` is also what the site is allowed to ask the console to navigate to:
 * the dashboard owns its routes, so the framed page picks from this list rather
 * than supplying a URL.
 */
export function attachConfigiqAdapter({
  frame,
  configiqOrigin,
  getCapabilities,
  execute,
  recipes,
  entries = [],
  onNavigate,
  hostWindow = window,
}: {
  frame: HTMLIFrameElement;
  configiqOrigin: string;
  getCapabilities: () => Promise<EmbedCapabilities>;
  execute?: (operation: DeploymentOperation) => Promise<unknown>;
  recipes?: RecipesHandler;
  entries?: readonly string[];
  onNavigate?: (path: string) => void;
  hostWindow?: Window;
}): () => void {
  httpsOrigin.parse(configiqOrigin);
  let active = true;
  // Whether the page was last told it has recipes, which is what a withdrawal undoes.
  let offered = false;
  const receive = async (event: MessageEvent<unknown>) => {
    const child = frame.contentWindow;
    if (!child || event.source !== child || event.origin !== configiqOrigin) return;
    const operation = operationRequestSchema.safeParse(event.data);
    if (operation.success && execute) {
      let reply: { result: unknown } | { error: string };
      try { reply = { result: await execute(operation.data.operation) }; }
      catch (error) { reply = { error: error instanceof Error ? error.message : 'Deployment request failed.' }; }
      if (active && frame.contentWindow === child) child.postMessage({
        channel: CHANNEL, type: 'deployment:response', requestId: operation.data.requestId, ...reply,
      }, configiqOrigin);
      return;
    }
    const recipe = recipesRequestSchema.safeParse(event.data);
    if (recipe.success) {
      let reply: { result: unknown } | { error: unknown };
      if (!recipes) {
        reply = { error: new RecipesFailure('recipes_unavailable', 'This console has no recipes service.').toJSON() };
      } else {
        try { reply = { result: await recipes.execute(recipe.data.operation) }; }
        catch (error) {
          reply = {
            error: error instanceof RecipesFailure
              ? error.toJSON()
              : new RecipesFailure('recipes_unavailable', 'The recipes request failed.').toJSON(),
          };
        }
      }
      if (active && frame.contentWindow === child) child.postMessage({
        channel: CHANNEL, type: 'recipes:response', requestId: recipe.data.requestId, ...reply,
      }, configiqOrigin);
      return;
    }
    const navigation = navigateRequestSchema.safeParse(event.data);
    if (navigation.success) {
      // A page may ask for a route the console did not list — a stale bundle
      // alongside a newer site, say — and is simply left where it is.
      if (entries.includes(navigation.data.path)) onNavigate?.(navigation.data.path);
      return;
    }
    const parsed = capabilityRequestSchema.safeParse(event.data);
    if (!parsed.success) return;
    let deploy = false;
    try {
      deploy = (await getCapabilities()).deploy === true;
    } catch {
      // An unavailable access-review service cannot enable deployment controls.
    }
    if (!active || frame.contentWindow !== child) return;
    child.postMessage({
      channel: CHANNEL, type: 'capabilities:response',
      requestId: parsed.data.requestId, capabilities: { deploy },
    }, configiqOrigin);
    // A second message, after the reply: the reply keeps the exact shape every
    // deployed site validates, and a page that predates navigation ignores
    // this one — so a new console never breaks an older page's handshake.
    child.postMessage({
      channel: CHANNEL, type: 'navigation:offer', paths: [...entries],
    }, configiqOrigin);
    // Third, for the same reason: the framed page can show which bundle is
    // running, and an older page ignores a message it does not know.
    child.postMessage({
      channel: CHANNEL, type: 'plugin:identity', version: PLUGIN_VERSION,
    }, configiqOrigin);
    // Last, and not awaited by anything above: whether recipes can be offered
    // takes a call to a service the handshake must not wait for. Nothing is sent
    // when there is nothing to offer, so the page shows no recipes control.
    if (recipes) {
      const offer = await recipes.offer().catch(() => null);
      if (active && frame.contentWindow === child && (offer || offered)) {
        // An offer that is no longer true is withdrawn once, because a page keeps
        // the last thing it was told and silence would leave it standing. A
        // console that never offered says nothing, as before.
        child.postMessage({ channel: CHANNEL, type: 'recipes:offer', capabilities: offer }, configiqOrigin);
        offered = offer !== null;
      }
    }
  };
  hostWindow.addEventListener('message', receive);
  return () => {
    active = false;
    hostWindow.removeEventListener('message', receive);
  };
}
