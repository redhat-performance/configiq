import { hostname } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { GET } from './route'
import { VERSION } from '@/lib/version'

describe('GET /api/version', () => {
  it('reports the build metadata baked into the image', async () => {
    const response = await GET()
    const body = await response.json()
    expect(body).toEqual({
      version: VERSION.number,
      gitCommit: VERSION.gitCommit,
      instance: hostname(),
      bootedAt: expect.any(String),
    })
  })

  it('keeps one boot time for the life of the process', async () => {
    const first = await (await GET()).json()
    const second = await (await GET()).json()
    expect(first.bootedAt).toBe(second.bootedAt)
  })

  it('reports when the process started, not when it was first asked', async () => {
    // A fresh module has no memoized value, so this is the first request.
    vi.resetModules()
    const before = Date.now()
    const { GET: firstRequest } = await import('./route')
    const body = await (await firstRequest()).json()
    // The test process has been up for some time, so the start is before the
    // call; a first-request timestamp would be at or after it.
    expect(Date.parse(body.bootedAt)).toBeLessThan(before)
  })
})
