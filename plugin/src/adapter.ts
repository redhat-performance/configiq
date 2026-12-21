import { httpsOrigin } from '../../shared/embed-protocol/origin';
import {
  capabilityRequestSchema, operationRequestSchema, navigateRequestSchema, CHANNEL,
  type EmbedCapabilities,
} from '../../shared/embed-protocol/protocol';
import type { DeploymentOperation } from '../../shared/embed-protocol/protocol';
import { PLUGIN_VERSION } from './version';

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
  entries = [],
  onNavigate,
  hostWindow = window,
}: {
  frame: HTMLIFrameElement;
  configiqOrigin: string;
  getCapabilities: () => Promise<EmbedCapabilities>;
  execute?: (operation: DeploymentOperation) => Promise<unknown>;
  entries?: readonly string[];
  onNavigate?: (path: string) => void;
  hostWindow?: Window;
}): () => void {
  httpsOrigin.parse(configiqOrigin);
  let active = true;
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
  };
  hostWindow.addEventListener('message', receive);
  return () => {
    active = false;
    hostWindow.removeEventListener('message', receive);
  };
}
