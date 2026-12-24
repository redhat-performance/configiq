/**
 * Two HTTPS origins for the embedded-deployment suite.
 *
 * The dashboard page and the ConfigIQ site must be different origins, and both
 * must be HTTPS: the embed config only accepts `https:` origins, and a secure
 * page cannot frame a plain-HTTP one. One listener serves the dashboard by host
 * name and reverse-proxies the site to the running app, which keeps the
 * certificate and the port count down without weakening the origin check.
 *
 * A third origin exists only to be untrusted: it runs the same dashboard page
 * and the same adapter, and is deliberately absent from the site's allow-list.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

/** One request the dashboard made to its Kubernetes proxy. */
export interface K8sCall {
  method: string
  /** The path after `/api/k8s`, including its query string. */
  path: string
  body: unknown
}

/** What one dashboard's stub lets a test decide, and what it records. */
export interface DashboardState {
  /** Answer access reviews with "denied", so the adapter reports no deployment. */
  denied: boolean
  /** Answer the review dry run with this status instead of accepting it. */
  reviewStatus: number | null
  /** The uid the stub reports for a created object. */
  uid: string
  /** The projects the stub reports, so a page can offer one the service covers. */
  projects: string[]
  /** What the stub recipes service does next. */
  recipes: {
    /** Answer a review that carries `expectedReviewDigest` as if what was shown had changed. */
    changed: boolean
    /** Answer a match as if the approved hardware changed since the page read it. */
    stale: boolean
  }
  calls: K8sCall[]
}

export interface Harness {
  /** The allow-listed dashboard origin. */
  parentOrigin: string
  /** The site origin the dashboard frames. */
  siteOrigin: string
  /** A dashboard origin the site was not told to trust. */
  untrustedOrigin: string
  parent: DashboardState
  untrusted: DashboardState
  close(): Promise<void>
}

const SERVICE_API = '/apis/serving.kserve.io/v1alpha2'
const ACCESS_REVIEWS = '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews'
const PROJECTS = '/apis/project.openshift.io/v1/projects'
const LIVE_READS = [SERVICE_API, PROJECTS, ACCESS_REVIEWS]
/** `<API>/namespaces/<namespace>/llminferenceservices[/<name>]`. */
const LIVE_COLLECTION =
  /^\/apis\/serving\.kserve\.io\/v1alpha2\/namespaces\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\/llminferenceservices(?:\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?))?$/

const API = `${SERVICE_API}/namespaces`

function freshState(): DashboardState {
  return {
    denied: false,
    reviewStatus: null,
    uid: 'd1e5f0a4-0000-4000-8000-000000000001',
    projects: ['configiq'],
    recipes: { changed: false, stale: false },
    calls: [],
  }
}

/** The recipes service as the plugin chart installs it: namespace, name and the fixed port. */
const RECIPES_PROXY = /^\/api\/v1\/namespaces\/configiq\/services\/configiq-plugin-recipes:8080\/proxy(\/.*)$/

/**
 * The service's own answers, captured from it (`services/aimanifests/tests/fixtures/responses`)
 * and kept current by a test in that service, so this stub cannot drift from what it returns.
 */
function recipesFixture(name: string): unknown {
  return JSON.parse(readFileSync(
    join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8',
  )) as unknown
}

/**
 * Answer a request to the recipes service the way the dashboard does.
 *
 * The one behaviour worth reproducing exactly is the status: through the
 * dashboard's `/api/k8s` proxy a service's refusal (a 409, a 422) reaches the
 * browser as a 200 carrying the service's own body, observed on a real console.
 * A relay that read the status line would call it success.
 */
function answerRecipes(res: ServerResponse, state: DashboardState, method: string, path: string, body: unknown): void {
  const { pathname } = new URL(path, 'http://stub')
  const sent = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
  const revision = (recipesFixture('options') as { revision: string }).revision
  if (method === 'GET' && pathname === '/capabilities') { sendJson(res, 200, recipesFixture('capabilities')); return }
  if (method === 'GET' && pathname === '/recipes/options') { sendJson(res, 200, recipesFixture('options')); return }
  if (method === 'POST' && (pathname === '/recipes/match' || pathname === '/recipes/review')) {
    if (state.recipes.stale || sent.revision !== revision) {
      sendJson(res, 200, { code: 'snapshot_changed', message: 'Hardware or recipe data changed. Reload and select again.' })
      return
    }
    if (pathname === '/recipes/match') { sendJson(res, 200, recipesFixture('match')); return }
    if (state.recipes.changed && sent.expectedReviewDigest !== undefined) {
      sendJson(res, 200, { code: 'review_changed', message: 'What the review shows changed. Review again.' })
      return
    }
    sendJson(res, 200, recipesFixture('review'))
    return
  }
  sendJson(res, 200, { detail: 'Not Found' })
}

/** A throwaway certificate covering both host names the harness serves. */
function certificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'configiq-embed-tls-'))
  try {
    const config = join(dir, 'openssl.cnf')
    writeFileSync(config, [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3',
      'prompt=no',
      '[dn]',
      'CN=localhost',
      '[v3]',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      'basicConstraints=CA:TRUE',
      '',
    ].join('\n'))
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(dir, 'key.pem'),
      '-out', join(dir, 'cert.pem'),
      '-days', '1',
      '-config', config,
    ], { stdio: 'pipe' })
    // The certificate is read into memory and the throwaway key never stays on
    // disk, even when `openssl` fails part-way through.
    return {
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The dashboard page's script: the plugin's real adapter and operations. */
function dashboardBundle(): string {
  const built = buildSync({
    entryPoints: [join(process.cwd(), 'e2e/embedded/parent-client.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    // The real bundle gets this from webpack's DefinePlugin; the harness builds
    // the same adapter with esbuild, so it stamps the same version.
    define: {
      __PLUGIN_VERSION__: JSON.stringify(
        JSON.parse(readFileSync(join(process.cwd(), 'plugin/package.json'), 'utf8')).version,
      ),
    },
  })
  const output = built.outputFiles[0]
  if (!output) throw new Error('esbuild produced no dashboard bundle.')
  return output.text
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' })
  res.end(body)
}

function sendText(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' })
  res.end(body)
}

/** The stubbed Kubernetes API the dashboard operations module talks to. */
function answerKubernetes(res: ServerResponse, state: DashboardState, method: string, path: string, body: unknown): void {
  const { pathname, searchParams } = new URL(path, 'http://stub')
  if (method === 'GET' && pathname === SERVICE_API) {
    sendJson(res, 200, { kind: 'APIResourceList', groupVersion: 'serving.kserve.io/v1alpha2', resources: [{ name: 'llminferenceservices', kind: 'LLMInferenceService', namespaced: true, verbs: ['create', 'get', 'list'] }] })
    return
  }
  if (method === 'POST' && pathname === ACCESS_REVIEWS) {
    sendJson(res, 200, { status: { allowed: !state.denied } })
    return
  }
  if (method === 'GET' && pathname === PROJECTS) {
    sendJson(res, 200, { items: state.denied ? [] : state.projects.map(name => ({ metadata: { name } })) })
    return
  }
  const recipes = RECIPES_PROXY.exec(pathname)
  if (recipes?.[1]) {
    answerRecipes(res, state, method, `${recipes[1]}${path.includes('?') ? path.slice(path.indexOf('?')) : ''}`, body)
    return
  }
  if (pathname.startsWith(`${API}/`)) {
    // `<API>/<namespace>/llminferenceservices[/<name>]`
    const [namespace, resource, name, ...rest] = pathname.slice(API.length + 1).split('/')
    if (rest.length > 0 || namespace === undefined || resource !== 'llminferenceservices') {
      sendJson(res, 404, { message: `The harness does not stub ${method} ${pathname}.` })
      return
    }
    if (name === undefined && method === 'POST') {
      if (searchParams.get('dryRun') === 'All') {
        // A server-side dry run answers with the object it would have stored.
        sendJson(res, 201, body ?? {})
        return
      }
      if (state.reviewStatus !== null) {
        sendJson(res, state.reviewStatus, { message: 'The stub API server refused the object.' })
        return
      }
      const created = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
      const metadata = created.metadata !== null && typeof created.metadata === 'object'
        ? created.metadata as Record<string, unknown>
        : {}
      sendJson(res, 201, { ...created, metadata: { ...metadata, uid: state.uid } })
      return
    }
    if (name === undefined && method === 'GET') {
      sendJson(res, 200, { items: [] })
      return
    }
    if (name !== undefined && method === 'GET') {
      sendJson(res, 200, {
        metadata: { name, namespace, uid: state.uid },
        status: { conditions: [{ type: 'Ready', status: 'False', reason: 'WaitingForModel' }], url: null },
      })
      return
    }
  }
  sendJson(res, 404, { message: `The harness does not stub ${method} ${pathname}.` })
}

/** A request the live harness forwards, and whether it is a dry run. */
interface LiveTarget {
  url: string
  dryRun: boolean
}

/**
 * The one request a live run forwards, or null.
 *
 * This is not a general-purpose gateway to the cluster: the path is rebuilt from
 * the requests the adapter makes, with each name re-checked against its own
 * shape, so a path the harness does not name cannot reach the proxy and cannot
 * address a different API. The review parameters are rebuilt the same way, and
 * `dryRun` describes the rebuilt request rather than the one received: a write
 * is forwarded only when it arrives as the dry run the adapter sends, so a
 * request that names `dryRun` but would be forwarded without it is refused.
 */
function liveTarget(pathname: string, searchParams: URLSearchParams): LiveTarget | null {
  if (LIVE_READS.includes(pathname)) return { url: pathname, dryRun: false }
  const match = LIVE_COLLECTION.exec(pathname)
  if (!match) return null
  const [, namespace, name] = match
  const base = `${SERVICE_API}/namespaces/${namespace}/llminferenceservices${name ? `/${name}` : ''}`
  const dryRun = searchParams.get('dryRun') === 'All'
    && searchParams.get('fieldValidation') === 'Strict'
  return { url: dryRun ? `${base}?dryRun=All&fieldValidation=Strict` : base, dryRun }
}

/**
 * Forward one dashboard request to a kubectl proxy.
 *
 * The proxy reads with the kubeconfig's credentials, so the guard is what makes
 * a live run safe: a request is forwarded only when it cannot persist anything.
 * A `dryRun=All` write is validated server-side and discarded, and an access
 * review is a query even though it is posted. Everything else is refused.
 */
function proxyToCluster(
  res: ServerResponse, proxyBase: string, method: string, path: string, raw: Buffer,
): void {
  const { pathname, searchParams } = new URL(path, 'http://stub')
  const target = liveTarget(pathname, searchParams)
  if (target === null) {
    sendJson(res, 404, { message: `The live harness does not forward ${method} ${pathname}.` })
    return
  }
  const readOnlyPost = target.url === ACCESS_REVIEWS
  if (method !== 'GET' && !(method === 'POST' && (readOnlyPost || target.dryRun))) {
    sendJson(res, 403, { message: `The live harness refuses ${method} ${pathname}; only reads, access reviews and dry runs are forwarded.` })
    return
  }
  const upstream = httpRequest(`${proxyBase}${target.url}`, {
    method,
    headers: { Accept: 'application/json', ...(raw.length > 0 ? { 'Content-Type': 'application/json', 'Content-Length': raw.length } : {}) },
  }, response => {
    const chunks: Buffer[] = []
    response.on('data', (chunk: Buffer) => chunks.push(chunk))
    response.on('end', () => {
      const payload = Buffer.concat(chunks)
      res.writeHead(response.statusCode ?? 502, {
        'Content-Type': response.headers['content-type'] ?? 'application/json',
        'Content-Length': payload.length,
        'Cache-Control': 'no-store',
      })
      res.end(payload)
    })
  })
  upstream.on('error', error => sendJson(res, 502, { message: `The kubectl proxy failed: ${error.message}` }))
  if (raw.length > 0) upstream.write(raw)
  upstream.end()
}

/** Serve the site from the Next app, rewriting the host the app sees. */
function proxyToSite(res: ServerResponse, req: IncomingMessage, appPort: number, raw: Buffer): void {
  const upstream = httpRequest({
    host: '127.0.0.1',
    port: appPort,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${appPort}`, 'x-forwarded-proto': 'https' },
  }, response => {
    res.writeHead(response.statusCode ?? 502, response.headers)
    response.pipe(res)
  })
  upstream.on('error', error => sendText(res, 502, `The ConfigIQ app is unreachable: ${error.message}`))
  if (raw.length > 0) upstream.write(raw)
  upstream.end()
}

export interface HarnessOptions {
  /** The port the Next app listens on. */
  appPort?: number
}

/**
 * Start the harness.
 *
 * `KUBE_API_PROXY_URL` switches the dashboard's Kubernetes calls from the stub to
 * a kubectl proxy. It is only read here, and the forwarding rule above refuses
 * every write that is not a dry run, so a live run cannot create anything.
 */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const appPort = options.appPort ?? 3200
  const port = Number(process.env.EMBED_HARNESS_PORT ?? 9443)
  const untrustedHttpPort = Number(process.env.EMBED_UNTRUSTED_PORT ?? 9445)
  const parentOrigin = `https://localhost:${port}`
  const siteOrigin = `https://127.0.0.1:${port}`
  const untrustedOrigin = `https://127.0.0.1:${untrustedHttpPort}`
  const proxyBase = process.env.KUBE_API_PROXY_URL?.replace(/\/+$/, '') ?? null

  const site = readFileSync(join(process.cwd(), 'e2e/embedded/parent.html'), 'utf8')
    .replaceAll('{{SITE_URL}}', siteOrigin)
    .replaceAll('{{SITE_ORIGIN}}', siteOrigin)
  const client = dashboardBundle()

  const parent = freshState()
  const untrusted = freshState()

  function handler(state: DashboardState, servesSite: boolean) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const raw = await readBody(req)
      const host = (req.headers.host ?? '').split(':')[0]
      const path = req.url ?? '/'
      const method = req.method ?? 'GET'
      // The allow-listed listener serves the dashboard on `localhost` and the
      // site on `127.0.0.1`; the untrusted listener is a dashboard only.
      const dashboard = !servesSite || host === 'localhost'
      try {
        if (dashboard && (path === '/api/k8s' || path.startsWith('/api/k8s/'))) {
          const rest = path.slice('/api/k8s'.length)
          let body: unknown = null
          if (raw.length > 0) {
            try { body = JSON.parse(raw.toString('utf8')) as unknown } catch { body = null }
          }
          state.calls.push({ method, path: rest, body })
          if (proxyBase) proxyToCluster(res, proxyBase, method, rest, raw)
          else answerKubernetes(res, state, method, rest, body)
          return
        }
        if (dashboard) {
          // The console is a single page app: every routed URL under the
          // plugin's prefix is the same document, exactly as the dashboard
          // serves its own routes.
          if (path === '/' || path.startsWith('/?') || path === '/configiq' || path.startsWith('/configiq/')) {
            sendText(res, 200, site, 'text/html; charset=utf-8'); return
          }
          if (path === '/client.js') { sendText(res, 200, client, 'text/javascript; charset=utf-8'); return }
          sendText(res, 404, `The harness does not serve ${path} on the dashboard origin.`)
          return
        }
        if (host === '127.0.0.1') { proxyToSite(res, req, appPort, raw); return }
        sendText(res, 404, `The harness does not serve the host ${host}.`)
      } catch (error) {
        // The answer says nothing about the failure: a caught error can carry
        // this machine's paths, and the page only needs to know it failed. The
        // test runner shows the detail on its own console.
        console.error('The embedded harness could not answer a request:', error)
        sendText(res, 500, 'The embedded harness could not answer this request.')
      }
    }
  }

  const tls = certificate()
  const allowed = createServer(tls, handler(parent, true))
  const rogue = createServer(tls, handler(untrusted, false))

  await Promise.all([
    new Promise<void>((resolve, reject) => {
      allowed.once('error', reject)
      allowed.listen(port, resolve)
    }),
    new Promise<void>((resolve, reject) => {
      rogue.once('error', reject)
      rogue.listen(untrustedHttpPort, resolve)
    }),
  ])

  return {
    parentOrigin,
    siteOrigin,
    untrustedOrigin,
    parent,
    untrusted,
    async close() {
      await Promise.all([
        new Promise<void>(resolve => { allowed.close(() => resolve()) }),
        new Promise<void>(resolve => { rogue.close(() => resolve()) }),
      ])
    },
  }
}
