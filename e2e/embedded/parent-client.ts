/**
 * The dashboard half of the embedded channel, exactly as a dashboard wires it.
 *
 * The page imports the plugin's real adapter and operations module — nothing is
 * reimplemented here — and hands the adapter the iframe, the pinned ConfigIQ
 * origin and a capability resolver. `createDeploymentOperations()` fetches
 * `/api/k8s/*` on this origin, which the harness answers with a stub or a
 * kubectl proxy.
 */

import { attachConfigiqAdapter } from '../../plugin/src/adapter'
import { createDeploymentOperations } from '../../plugin/src/operations'

declare global {
  interface Window {
    /**
     * Speak the channel from the parent without going through the adapter.
     *
     * This is what a second, untrusted framer would look like: a well-formed
     * message from the allowed origin carrying a request id the page never
     * issued. The page must ignore it.
     */
    __forgeCapabilities?: (capabilities: unknown) => void
  }
}

const frame = document.querySelector<HTMLIFrameElement>('#configiq')
const origin = frame?.dataset.origin
if (!frame || !origin) throw new Error('The harness page is missing its iframe or its origin.')

const operations = createDeploymentOperations()
attachConfigiqAdapter({
  frame,
  configiqOrigin: origin,
  getCapabilities: () => operations.capabilities(),
  execute: operation => operations.execute(operation),
})

window.__forgeCapabilities = capabilities => {
  frame.contentWindow?.postMessage({
    channel: 'configiq.embed/v1',
    type: 'capabilities:response',
    requestId: crypto.randomUUID(),
    capabilities,
  }, origin)
}
