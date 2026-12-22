import { describe, expect, it } from 'vitest'
import { recommendLink } from '@/lib/deep-links/pages'
import { recommendHandoff, type HandoffInput } from './handoff'

const input: HandoffInput = {
  model: 'Qwen/Qwen3-32B', systemId: 'h200_sxm', isl: 2048, osl: 128, ttftMs: 1000, tpotMs: 30,
  prefixTokens: 200, peakRequestsPerSecond: 12.34567, simulator: 'aisim', backend: 'vllm', backendVersion: null,
}

describe('recommendHandoff', () => {
  it('opens Recommend on a demand target for the workload the comparison priced', () => {
    const result = recommendHandoff(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const parsed = recommendLink.parse(result.href.slice(result.href.indexOf('?')))
    expect(parsed.values).toMatchObject({
      model: 'Qwen/Qwen3-32B', system: 'h200_sxm', goal: 'demand', demandRate: 12.3457,
      isl: 2048, osl: 128, ttft: 1000, tpot: 30, prefix: 200, simulator: 'aisim', backend: 'vllm',
    })
    expect(parsed.warnings).toEqual([])
    expect(result.href.startsWith('/recommend?')).toBe(true)
  })

  it('leaves serving mode out so both aggregated and disaggregated are searched', () => {
    const result = recommendHandoff(input)
    expect(result.ok && result.href).not.toContain('servingMode')
  })

  it('omits the system for a comparison that is not tied to one, and a zero prefix', () => {
    const result = recommendHandoff({ ...input, systemId: null, prefixTokens: 0 })
    expect(result.ok && result.href).not.toContain('system=')
    expect(result.ok && result.href).not.toContain('prefix=')
  })

  it('refuses rather than rounding a rate the link cannot carry', () => {
    expect(recommendHandoff({ ...input, peakRequestsPerSecond: 2_000_000 })).toEqual({
      ok: false, reason: 'Recommend cannot take demandRate from this comparison.',
    })
    expect(recommendHandoff({ ...input, peakRequestsPerSecond: 0 })).toMatchObject({ ok: false })
  })

  it('refuses a request shape the contract rejects', () => {
    expect(recommendHandoff({ ...input, isl: 0 })).toMatchObject({ ok: false })
  })
})
