/**
 * The dashboard half of the embedded channel, exactly as a dashboard wires it.
 *
 * The page imports the plugin's real adapter, operations module and tool list —
 * nothing is reimplemented here — and hands the adapter the iframe, the pinned
 * ConfigIQ origin, a capability resolver and the site paths it has an entry for.
 * `createDeploymentOperations()` fetches `/api/k8s/*` on this origin, which the
 * harness answers with a stub or a kubectl proxy.
 *
 * The navigation mirrors the console: one link per site path, a routed frame
 * that renders the path in the URL, and a cross-tool link inside the page that
 * moves *this* route rather than the frame. `?entries=/` narrows the advertised
 * list so a test can prove a link with no entry stays inside the frame.
 */

import { attachConfigiqAdapter } from '../../plugin/src/adapter'
import { createDeploymentOperations } from '../../plugin/src/operations'
import { createRecipesRelay } from '../../plugin/src/recipes'
import { TOOLS, consolePath, sitePath, toolFor, type ConfigiqTool } from '../../plugin/src/tools'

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
const nav = document.querySelector<HTMLElement>('#nav')
const origin = frame?.dataset.origin
if (!frame || !nav || !origin) throw new Error('The harness page is missing its iframe or its origin.')
// Bound after the guard: the closures below are created once, so they use the
// checked element rather than a value that could still be null.
const iframe: HTMLIFrameElement = frame
const navigation: HTMLElement = nav
const site = new URL(frame.src).origin

const requested = new URLSearchParams(window.location.search).get('entries')
const entries: readonly ConfigiqTool[] = requested === null
  ? TOOLS
  : TOOLS.filter(tool => requested.split(',').includes(tool.path))

/** The site path the current console location renders. */
function currentPath(): string {
  if (!window.location.pathname.startsWith('/configiq')) {
    // The harness opens on the iframe's own page; only a routed URL says more.
    return iframe.dataset.initial ?? '/'
  }
  return sitePath(window.location.pathname)
}

function render(): void {
  const path = currentPath()
  if (iframe.dataset.path !== path) {
    iframe.dataset.path = path
    iframe.src = `${site}${path}`
  }
  for (const link of navigation.querySelectorAll('a[data-path]')) {
    link.setAttribute('aria-current', link.getAttribute('data-path') === path ? 'page' : 'false')
  }
  document.title = `Dashboard — ${toolFor(path).label}`
}

/** A console navigation: the URL changes, then the routed view follows it. */
function navigate(path: string): void {
  if (window.location.pathname === path) return
  window.history.pushState({}, '', path)
  render()
}

for (const tool of entries) {
  const link = document.createElement('a')
  link.href = consolePath(tool.path)
  link.dataset.path = tool.path
  link.textContent = tool.label
  link.addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(consolePath(tool.path))
  })
  navigation.append(link)
}

const operations = createDeploymentOperations()
// A console with the recipes service installed reads its address from site.json;
// the harness has no such file, so `?recipes=1` states the same two names.
const recipes = new URLSearchParams(window.location.search).get('recipes') === '1'
  ? createRecipesRelay({ namespace: 'configiq', service: 'configiq-plugin-recipes' })
  : null
attachConfigiqAdapter({
  frame: iframe,
  configiqOrigin: origin,
  getCapabilities: () => operations.capabilities(),
  execute: operation => operations.execute(operation),
  ...(recipes ? { recipes } : {}),
  entries: entries.map(tool => tool.path),
  onNavigate: path => navigate(consolePath(path)),
})

window.addEventListener('popstate', render)
render()

window.__forgeCapabilities = capabilities => {
  iframe.contentWindow?.postMessage({
    channel: 'configiq.embed/v1',
    type: 'capabilities:response',
    requestId: crypto.randomUUID(),
    capabilities,
  }, origin)
}
