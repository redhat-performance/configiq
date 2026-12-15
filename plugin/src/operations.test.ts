import { describe, expect, it, vi } from 'vitest'

import { createDeploymentOperations } from './operations'

const discovery = { resources: [{ name: 'llminferenceservices' }] }
const projects = { items: [{ metadata: { name: 'configiq' } }] }
const allowed = { status: { allowed: true } }

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })
}

/** A stub dashboard proxy that can answer the capability probe's three reads. */
function stubProxy() {
  const calls: string[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/apis/serving.kserve.io/v1alpha2')) return json(discovery)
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
    const failing = vi.fn(async () => { throw new Error('proxy unavailable') })
    let refuse = true
    const proxy = stubProxy()
    const operations = createDeploymentOperations((async (input: RequestInfo | URL) => {
      if (refuse) return failing()
      return proxy.fetch(input)
    }) as typeof fetch)

    expect(await operations.capabilities()).toEqual({ deploy: false })
    refuse = false
    expect(await operations.capabilities()).toEqual({ deploy: true })
  })
})
