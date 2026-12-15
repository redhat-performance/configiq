import { describe, expect, it, vi } from 'vitest'

import { REVIEW_TTL_MS } from '../../shared/embed-protocol/protocol'
import { createDeploymentOperations } from './operations'

const discovery = { resources: [{ name: 'llminferenceservices' }] }
const projects = { items: [{ metadata: { name: 'configiq' } }] }
const allowed = { status: { allowed: true } }

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * A stub dashboard proxy that can answer the capability probe's three reads.
 *
 * `discovery` is overridable so a cluster whose installed CRD is a different
 * version can be represented.
 */
function stubProxy(options: { discovery?: unknown } = {}) {
  const calls: string[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/apis/serving.kserve.io/v1alpha2')) return json(options.discovery ?? discovery)
    if (url.endsWith('/apis/project.openshift.io/v1/projects')) return json(projects)
    if (url.endsWith('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews')) return json(allowed)
    throw new Error(`The stub proxy does not answer ${url}`)
  })
  return { fetch: fetch as unknown as typeof fetch, calls }
}

describe('deployment capabilities', () => {
  it('answers a repeated probe from one set of access reads', async () => {
    const proxy = stubProxy()
    const operations = createDeploymentOperations(proxy.fetch)

    expect(await operations.capabilities()).toEqual({ deploy: true })
    const afterFirst = proxy.calls.length
    expect(afterFirst).toBeGreaterThan(0)

    // The page probes every 15 s while it is framed; a second probe inside the
    // cache window must not repeat the project list or the access reviews.
    expect(await operations.capabilities()).toEqual({ deploy: true })
    expect(proxy.calls).toHaveLength(afterFirst)
  })

  it('shares one probe between concurrent callers', async () => {
    const proxy = stubProxy()
    const operations = createDeploymentOperations(proxy.fetch)

    const [first, second] = await Promise.all([operations.capabilities(), operations.capabilities()])
    expect(first).toEqual({ deploy: true })
    expect(second).toEqual(first)
    expect(proxy.calls.filter(url => url.endsWith('/apis/project.openshift.io/v1/projects')))
      .toHaveLength(1)
  })

  it('does not remember a failed probe as a denial', async () => {
    let refuse = true
    const proxy = stubProxy()
    const operations = createDeploymentOperations((async (input: RequestInfo | URL) => {
      if (refuse) throw new Error('proxy unavailable')
      return proxy.fetch(input)
    }) as typeof fetch)

    expect(await operations.capabilities()).toEqual({ deploy: false })
    refuse = false
    expect(await operations.capabilities()).toEqual({ deploy: true })
  })

  it('does not offer a project when the installed CRD is missing', async () => {
    const proxy = stubProxy({ discovery: { resources: [{ name: 'inferenceservices' }] } })
    const operations = createDeploymentOperations(proxy.fetch)

    // A cluster without the v1alpha2 CRD cannot serve what the dialog renders,
    // so a project must not be reported as deployable.
    expect(await operations.capabilities()).toEqual({ deploy: false })
  })
})

const manifest = {
  apiVersion: 'serving.kserve.io/v1alpha2',
  kind: 'LLMInferenceService',
  metadata: { name: 'configiq-qwen3-8b', namespace: 'configiq' },
  spec: {},
}

interface StubOptions {
  create?: boolean
  read?: boolean
  discovery?: unknown
  reviewed?: (url: string, body: unknown) => Response | undefined
  created?: (url: string, body: unknown) => Response | undefined
  stored?: { uid: string; status?: unknown }
}

/** A dashboard proxy that answers the reads, the dry run, the create and status. */
function proxy(options: StubOptions = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = []
  const permit = { create: options.create ?? true, read: options.read ?? true }
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body)) as unknown
    calls.push({ method, url, body })
    if (url.endsWith('/apis/serving.kserve.io/v1alpha2')) return json(options.discovery ?? discovery)
    if (url.endsWith('/apis/project.openshift.io/v1/projects')) return json(projects)
    if (url.endsWith('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews')) {
      const { verb } = (body as { spec: { resourceAttributes: { verb: string } } }).spec.resourceAttributes
      return json({ status: { allowed: verb === 'get' ? permit.read : permit.create } })
    }
    if (method === 'POST' && url.includes('dryRun=All')) {
      return options.reviewed?.(url, body) ?? json({})
    }
    if (method === 'POST') return options.created?.(url, body) ?? json({ metadata: { ...manifest.metadata, uid: 'uid-1' } })
    if (method === 'GET') {
      const stored = options.stored ?? { uid: 'uid-1' }
      return json({ metadata: { ...manifest.metadata, uid: stored.uid }, status: stored.status ?? {} })
    }
    throw new Error(`The stub proxy does not answer ${method} ${url}`)
  })
  return { fetch: fetch as unknown as typeof fetch, calls }
}

describe('the review contract', () => {
  it('refuses a review the caller may not create', async () => {
    const stub = proxy({ create: false })
    const operations = createDeploymentOperations(stub.fetch)

    await expect(operations.execute({ action: 'review', manifest }))
      .rejects.toThrow('Deployment permission denied.')
    // No permission, no dry run: the check gates the request, it does not follow it.
    expect(stub.calls.filter(call => call.method === 'POST' && call.url.includes('dryRun=All'))).toHaveLength(0)
  })

  it('reviews the object with a server-side dry run and strict field validation', async () => {
    const stub = proxy()
    const operations = createDeploymentOperations(stub.fetch)

    const result = await operations.execute({ action: 'review', manifest }) as { reviewId: string; manifest: unknown }

    const dryRun = stub.calls.find(call => call.method === 'POST' && call.url.includes('dryRun=All'))
    expect(dryRun?.url).toBe('/api/k8s/apis/serving.kserve.io/v1alpha2/namespaces/configiq/llminferenceservices?dryRun=All&fieldValidation=Strict')
    // The reviewed object is the object that was posted, not a copy of it.
    expect(dryRun?.body).toEqual(manifest)
    expect(result.manifest).toEqual(manifest)
    expect(result.reviewId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('surfaces the dashboard message when the dry run is refused', async () => {
    const operations = createDeploymentOperations(proxy({
      reviewed: () => new Response(JSON.stringify({ message: 'admission webhook denied the request' }), {
        status: 422, headers: { 'Content-Type': 'application/json' },
      }),
    }).fetch)

    await expect(operations.execute({ action: 'review', manifest }))
      .rejects.toThrow('admission webhook denied the request')
  })

  it('creates only from a review, once', async () => {
    const stub = proxy()
    const operations = createDeploymentOperations(stub.fetch)
    const { reviewId } = await operations.execute({ action: 'review', manifest }) as { reviewId: string }

    await expect(operations.execute({ action: 'submit', reviewId })).resolves.toEqual({
      name: manifest.metadata.name, namespace: manifest.metadata.namespace, uid: 'uid-1', state: 'Created',
    })
    const creates = stub.calls.filter(call => call.method === 'POST' && call.url.endsWith('/llminferenceservices'))
    expect(creates).toHaveLength(1)
    // A second submit cannot replay the token into a second create.
    await expect(operations.execute({ action: 'submit', reviewId }))
      .rejects.toThrow('Review expired or already submitted.')
    expect(stub.calls.filter(call => call.method === 'POST' && call.url.endsWith('/llminferenceservices'))).toHaveLength(1)
  })

  it('consumes the review before the create, so a lost response cannot create twice', async () => {
    const stub = proxy({
      created: () => { throw new Error('the proxy dropped the connection') },
    })
    const operations = createDeploymentOperations(stub.fetch)
    const { reviewId } = await operations.execute({ action: 'review', manifest }) as { reviewId: string }

    await expect(operations.execute({ action: 'submit', reviewId })).rejects.toThrow('the proxy dropped the connection')
    await expect(operations.execute({ action: 'submit', reviewId }))
      .rejects.toThrow('Review expired or already submitted.')
  })

  it('refuses a review it cannot address', async () => {
    const operations = createDeploymentOperations(proxy().fetch)

    // The channel's schema is the boundary: a name the dashboard cannot put in
    // a URL is rejected before any request is made.
    await expect(operations.execute({
      action: 'review', manifest: { ...manifest, metadata: { name: 'Not A Name', namespace: 'configiq' } },
    })).rejects.toThrow()
  })

  it('expires a review after the window the dialog states', async () => {
    vi.useFakeTimers()
    try {
      const operations = createDeploymentOperations(proxy().fetch)
      const { reviewId } = await operations.execute({ action: 'review', manifest }) as { reviewId: string }
      vi.setSystemTime(Date.now() + REVIEW_TTL_MS + 1)
      await expect(operations.execute({ action: 'submit', reviewId }))
        .rejects.toThrow('Review expired or already submitted.')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a create the caller lost permission for after reviewing', async () => {
    let permitCreate = true
    const stub = proxy()
    const operations = createDeploymentOperations((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('selfsubjectaccessreviews')) {
        const body = JSON.parse(String(init?.body)) as { spec: { resourceAttributes: { verb: string } } }
        if (body.spec.resourceAttributes.verb === 'create' && !permitCreate) return json({ status: { allowed: false } })
      }
      return stub.fetch(input, init)
    }) as typeof fetch)
    const { reviewId } = await operations.execute({ action: 'review', manifest }) as { reviewId: string }

    // Permission is re-checked at submit: a grant revoked between review and
    // create must not be carried by the earlier check.
    permitCreate = false
    await expect(operations.execute({ action: 'submit', reviewId })).rejects.toThrow('Deployment permission denied.')
    expect(stub.calls.filter(call => call.method === 'POST' && call.url.endsWith('/llminferenceservices'))).toHaveLength(0)
  })

  it('reports the conditions of the deployment it addressed', async () => {
    const operations = createDeploymentOperations(proxy({
      stored: { uid: 'uid-1', status: { conditions: [{ type: 'Ready', status: 'False' }], url: 'https://configiq-qwen3-8b' } },
    }).fetch)

    await expect(operations.execute({
      action: 'status', namespace: 'configiq', name: manifest.metadata.name, uid: 'uid-1',
    })).resolves.toEqual({
      conditions: [{ type: 'Ready', status: 'False' }], url: 'https://configiq-qwen3-8b',
    })
  })

  it('refuses the status of a deployment that was replaced', async () => {
    const operations = createDeploymentOperations(proxy({ stored: { uid: 'uid-2' } }).fetch)

    // A recreate keeps the name but is a different object; reporting its
    // conditions as the reviewed deployment's would be wrong.
    await expect(operations.execute({
      action: 'status', namespace: 'configiq', name: manifest.metadata.name, uid: 'uid-1',
    })).rejects.toThrow('The deployment was replaced.')
  })

  it('refuses a status the caller may not read', async () => {
    const operations = createDeploymentOperations(proxy({ read: false }).fetch)

    await expect(operations.execute({
      action: 'status', namespace: 'configiq', name: manifest.metadata.name, uid: 'uid-1',
    })).rejects.toThrow('Status permission denied.')
  })
})
