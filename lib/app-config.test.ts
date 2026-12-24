import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('app config loading', () => {
  beforeEach(() => vi.resetModules())
  afterEach(() => vi.unstubAllGlobals())

  it('ignores malformed approved model data from config.json', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ approvedModels: 'Qwen/Qwen3-8B' }),
    }))

    const { loadAppConfig } = await import('./app-config')
    expect((await loadAppConfig()).approvedModels).toEqual([])
  })

  it('keeps only string model identifiers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ approvedModels: ['Qwen/Qwen3-8B', null, 42] }),
    }))

    const { loadAppConfig } = await import('./app-config')
    expect((await loadAppConfig()).approvedModels).toEqual(['Qwen/Qwen3-8B'])
  })

  it('reads the embedded profile a framed page starts from', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        embeddedDefaults: {
          simulator: 'blis',
          deploymentEnabled: true,
          deploymentTarget: 'llminferenceservice',
        },
      }),
    }))

    const { loadAppConfig } = await import('./app-config')
    // `deploymentEnabled` belonged to a retired experimental setting. A
    // deployed config that still names it must keep working, so it is read past.
    expect((await loadAppConfig()).embeddedDefaults).toEqual({
      simulator: 'blis',
      deploymentTarget: 'llminferenceservice',
    })
  })

  it('drops malformed embedded profile entries instead of the whole block', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        embeddedDefaults: {
          simulator: '   ',
          deploymentTarget: 7,
        },
      }),
    }))

    const { loadAppConfig } = await import('./app-config')
    // A value of the wrong type is not a default: leaving it out lets the
    // catalogue's own answer apply, rather than inventing one here.
    expect((await loadAppConfig()).embeddedDefaults).toEqual({
      simulator: undefined,
      deploymentTarget: undefined,
    })
  })

  it('treats a malformed embedded profile as absent', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddedDefaults: ['blis'] }),
    }))

    const { loadAppConfig } = await import('./app-config')
    expect((await loadAppConfig()).embeddedDefaults).toEqual({})
  })

  it('ignores the retired testedModels key', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ testedModels: ['Qwen/Qwen3-8B'] }),
    }))

    const { loadAppConfig } = await import('./app-config')
    expect((await loadAppConfig()).approvedModels).toEqual([])
  })
})
