import { hostname } from 'node:os'
import { describe, expect, it } from 'vitest'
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
    expect(Number.isNaN(Date.parse(first.bootedAt))).toBe(false)
  })
})
