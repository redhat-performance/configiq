import { httpsOrigin } from '../../shared/embed-protocol/origin';
import {
  capabilityRequestSchema, operationRequestSchema, CHANNEL, type EmbedCapabilities,
} from '../../shared/embed-protocol/protocol';
import type { DeploymentOperation } from '../../shared/embed-protocol/protocol';

/**
 * Parent-side entry point for the thin plugin. The plugin supplies its iframe
 * reference, exact ConfigIQ origin, and a permission-aware capability resolver. Importing this module does not import React or the ConfigIQ UI.
 */
export function attachConfigiqAdapter({
  frame,
  configiqOrigin,
  getCapabilities,
  execute,
  hostWindow = window,
}: {
  frame: HTMLIFrameElement;
  configiqOrigin: string;
  getCapabilities: () => Promise<EmbedCapabilities>;
  execute?: (operation: DeploymentOperation) => Promise<unknown>;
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
  };
  hostWindow.addEventListener('message', receive);
  return () => {
    active = false;
    hostWindow.removeEventListener('message', receive);
  };
}
