// @vitest-environment happy-dom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/contexts/SettingsContext', () => ({
  simulatorSupportsBackend: () => true,
  useSettings: vi.fn(),
}))
const embed = vi.hoisted(() => ({ recipes: null as object | null }))
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => ({ recipes: embed.recipes }) }))
vi.mock('@/lib/hooks/useCatalog', () => ({ useCatalog: vi.fn() }))
vi.mock('@/lib/hooks/useCapabilities', () => ({ useCapabilities: vi.fn() }))
vi.mock('@/lib/hooks/useDeployTargets', () => ({ useDeployTargets: vi.fn() }))
vi.mock('@/lib/hooks/useTestedModels', () => ({ useTestedModels: vi.fn() }))
vi.mock('@/lib/app-config', () => ({
  getAppConfig: () => ({ modelRequestUrl: '' }),
}))

import { Settings } from './Settings'
import { useSettings } from '@/contexts/SettingsContext'
import { useCatalog, type BackendOption } from '@/lib/hooks/useCatalog'
import { useCapabilities } from '@/lib/hooks/useCapabilities'
import { useDeployTargets } from '@/lib/hooks/useDeployTargets'
import { useTestedModels } from '@/lib/hooks/useTestedModels'

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  embed.recipes = null
  vi.mocked(useSettings).mockReturnValue({
    hydrated: true,
    defaultModel: '',
    defaultSystem: '',
    hfToken: '',
    backendVersion: '',
    inferenceBackend: 'vllm',
    simulator: 'aisim',
    costingsEnabled: false,
    deploymentTarget: null,
    defaultDeploymentTarget: null,
    preferredCloudProvider: null,
    pricingSource: 'merged',
    setDefaultModel: vi.fn(),
    setDefaultSystem: vi.fn(),
    setHfToken: vi.fn(),
    setInferenceBackend: vi.fn(),
    setSimulator: vi.fn(),
    setBackendVersion: vi.fn(),
    setCostingsEnabled: vi.fn(),
    setDeploymentTarget: vi.fn(),
    setPreferredCloudProvider: vi.fn(),
    setPricingSource: vi.fn(),
    recipesIncludeOlder: false,
    recipesIncludeNewer: false,
    setRecipesIncludeOlder: vi.fn(),
    setRecipesIncludeNewer: vi.fn(),
    applyViewForSession: vi.fn(),
  })
  vi.mocked(useCatalog).mockReturnValue({
    gpuOptions: [],
    modelOptions: [],
    modelSpecs: new Map(),
    backendOptions: [],
    networkOptions: [],
    simulatorSupport: {},
    simulators: [],
    objectives: [],
    timeoutSeconds: 180,
    isLoading: false,
    error: null,
  })
  vi.mocked(useTestedModels).mockReturnValue({
    pairs: [],
    modelIds: ['org/tested-model'],
    validatedModelIds: ['org/tested-model'],
    measuredModelIds: [],
    approvedModels: ['org/tested-model'],
    modelStatus: () => 'validated',
    gate: null,
    schemaVersion: 2,
    dataset: null,
    isLoading: false,
    isAvailable: true,
  })
  vi.mocked(useDeployTargets).mockReturnValue({
    targets: null,
    isLoading: false,
    error: null,
  })
  vi.mocked(useCapabilities).mockReturnValue({
    costings: { available: true, reason: null },
    deploy: { available: true, reason: null },
    hfConfig: { available: true, reason: null },
    inferencex: { available: true, reason: null },
    assistant: { available: true, reason: null },
    recipes: { available: false, reason: null },
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

async function render() {
  await act(async () => root.render(<Settings />))
}

function settingsState(overrides: Partial<ReturnType<typeof useSettings>>) {
  vi.mocked(useSettings).mockReturnValue({
    ...vi.mocked(useSettings)(),
    ...overrides,
  })
}

type DeployTarget = NonNullable<ReturnType<typeof useDeployTargets>['targets']>[number]

function deployTarget(overrides: Partial<DeployTarget>): DeployTarget {
  return {
    id: 'target',
    name: 'Target',
    description: '',
    kind: 'kind',
    modes: ['agg'],
    backends: ['vllm'],
    engineVersions: [],
    pins: {},
    available: true,
    unavailableReason: null,
    artifactSchemaVersion: '1',
    experimental: true,
    requires: [],
    modelSources: [],
    ...overrides,
  }
}

async function openDeploymentSection() {
  const toggle = [...host.querySelectorAll('button')]
    .find(button => button.textContent?.includes('Deployment target'))!
  expect(toggle).toBeTruthy()
  await act(async () => {
    toggle.click()
    await Promise.resolve()
  })
}

describe('costings availability', () => {
  async function openCostingsSection() {
    const toggle = [...host.querySelectorAll('button')]
      .find(button => button.textContent?.includes('Costings features'))!
    expect(toggle).toBeTruthy()
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
  }

  it('disables the switch and names the missing configuration when there is no pricing service', async () => {
    vi.mocked(useCapabilities).mockReturnValue({
      costings: {
        available: false,
        reason: 'This deployment has no pricing service configured (AICOSTINGS_GATEWAY_URL is unset).',
      },
      deploy: { available: true, reason: null },
      hfConfig: { available: true, reason: null },
      inferencex: { available: true, reason: null },
      assistant: { available: true, reason: null },
      recipes: { available: false, reason: null },
    })
    await render()
    await openCostingsSection()

    const toggle = host.querySelector<HTMLInputElement>('#settings-costings-enabled')
    expect(toggle?.disabled).toBe(true)
    expect(host.textContent).toContain('AICOSTINGS_GATEWAY_URL')
  })

  it('leaves the switch usable when a pricing service is configured', async () => {
    await render()
    await openCostingsSection()

    const toggle = host.querySelector<HTMLInputElement>('#settings-costings-enabled')
    expect(toggle?.disabled).toBe(false)
    expect(host.textContent).not.toContain('AICOSTINGS_GATEWAY_URL')
  })
})

describe('deployment target selector', () => {
  it('has no switch: the section is there whenever the deployment can render', async () => {
    await render()

    // Availability is a capability, not a preference, so nothing here turns
    // deployment on; the section only chooses which target a dialog starts on.
    expect(host.textContent).toContain('Deployment target')
    expect(host.textContent).not.toContain('Deployment artifacts')
    expect(host.querySelector('#settings-deployment-enabled')).toBeNull()
    expect(host.textContent).not.toContain('Experimental. Adds a deploy action')
    await openDeploymentSection()
    expect(host.querySelector('#settings-deployment-target')).not.toBeNull()
  })

  it('names the missing configuration instead of a selector when nothing can render', async () => {
    vi.mocked(useCapabilities).mockReturnValue({
      costings: { available: true, reason: null },
      deploy: {
        available: false,
        reason: 'This deployment has no service that renders deployment artifacts configured (AIMANIFESTS_GATEWAY_URL is unset).',
      },
      hfConfig: { available: true, reason: null },
      inferencex: { available: true, reason: null },
      assistant: { available: true, reason: null },
      recipes: { available: false, reason: null },
    })
    await render()
    await openDeploymentSection()

    expect(host.querySelector('#settings-deployment-target')).toBeNull()
    expect(host.textContent).toContain('AIMANIFESTS_GATEWAY_URL is unset')
    // Once the deployment is known to be unable, the targets are not requested.
    // The first render, before the probe answers, may still have asked.
    expect(vi.mocked(useDeployTargets)).toHaveBeenLastCalledWith(false)
  })

  it('lists targets in service order and keeps an unavailable one visible with its reason', async () => {
    settingsState({})
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [
        deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true }),
        deployTarget({
          id: 'dynamo',
          name: 'Dynamo',
          available: false,
          unavailableReason: 'the pinned source tree is not installed',
        }),
      ],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    expect(select).not.toBeNull()
    const options = [...(select?.options ?? [])]
    expect(options[0].textContent).toContain('Service default (llm-d)')
    expect(options[1].textContent).toContain('llm-d')
    expect(options[1].disabled).toBe(false)
    expect(options[2].textContent).toContain('Dynamo')
    expect(options[2].disabled).toBe(true)
    expect(host.textContent).toContain('Dynamo (the pinned source tree is not installed)')
  })

  it('warns when the saved target is no longer available', async () => {
    settingsState({ deploymentTarget: 'dynamo' })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [
        deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true }),
        deployTarget({
          id: 'dynamo',
          name: 'Dynamo',
          available: false,
          unavailableReason: 'no source tree',
        }),
      ],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    expect(host.textContent).toContain('Dynamo is unavailable here: no source tree')
    expect(host.textContent).toContain('The service default (llm-d) is used instead')
  })

  it('warns when the service no longer offers the saved target', async () => {
    settingsState({ deploymentTarget: 'retired-target' })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true })],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    expect(host.textContent).toContain('retired-target')
    expect(host.textContent).toContain('is not offered by this service anymore')
    expect(host.textContent).toContain('The service default (llm-d) is used instead')
  })

  it('names the deployment default when the deployment configures one', async () => {
    settingsState({ defaultDeploymentTarget: 'llminferenceservice' })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [
        deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true }),
        deployTarget({ id: 'llminferenceservice', name: 'LLMInferenceService' }),
      ],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    expect([...(select?.options ?? [])][0].textContent).toBe('Default (LLMInferenceService)')
    // The configured default is not a saved choice, so nothing is overridden.
    expect(select?.value).toBe('')
  })

  it('falls back to the service default when the configured one is not offered', async () => {
    settingsState({ defaultDeploymentTarget: 'not-in-catalog' })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true })],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    expect([...(select?.options ?? [])][0].textContent).toBe('Service default (llm-d)')
  })

  it('names the deployment default when replacing an unavailable saved target', async () => {
    settingsState({
      deploymentTarget: 'dynamo',
      defaultDeploymentTarget: 'llminferenceservice',
    })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [
        deployTarget({ id: 'llm-d', name: 'llm-d', isDefault: true }),
        deployTarget({ id: 'llminferenceservice', name: 'LLMInferenceService' }),
        deployTarget({
          id: 'dynamo',
          name: 'Dynamo',
          available: false,
          unavailableReason: 'no source tree',
        }),
      ],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    expect(host.textContent).toContain(
      'The deployment default (LLMInferenceService) is used instead until you pick another target.',
    )
  })

  it('shows a catalog error and invents no target', async () => {
    settingsState({})
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: null,
      isLoading: false,
      error: 'The deployment service is unreachable.',
    })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    expect(select?.disabled).toBe(true)
    expect([...(select?.options ?? [])]).toHaveLength(1)
    expect(host.textContent).toContain('Deployment targets could not be read: The deployment service is unreachable.')
  })

  it('disables the selector and explains an empty target catalog', async () => {
    settingsState({})
    vi.mocked(useDeployTargets).mockReturnValue({ targets: [], isLoading: false, error: null })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    expect(select?.disabled).toBe(true)
    expect([...(select?.options ?? [])][0].textContent).toContain('No targets available')
    expect(host.textContent).toContain('This service reports no deployment targets')
  })

  it('does not call a first-available target the service default', async () => {
    settingsState({})
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [deployTarget({ id: 'first-target', name: 'First target' })],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    const select = host.querySelector<HTMLSelectElement>('#settings-deployment-target')
    const options = [...(select?.options ?? [])]
    expect(options[0].textContent).toContain('First available target')
    expect(options[0].textContent).not.toContain('Service default')
  })

  it('does not claim a replacement when no target can replace the saved one', async () => {
    settingsState({ deploymentTarget: 'retired-target' })
    vi.mocked(useDeployTargets).mockReturnValue({
      targets: [deployTarget({
        id: 'dynamo',
        name: 'Dynamo',
        available: false,
        unavailableReason: 'no source tree',
      })],
      isLoading: false,
      error: null,
    })
    await render()
    await openDeploymentSection()

    expect(host.textContent).toContain('No replacement target is available here.')
    expect(host.textContent).not.toContain('An available target is used instead')
  })
})

describe('backend version picker', () => {
  function backendOption(overrides: Partial<BackendOption>): BackendOption {
    return {
      id: 'vllm',
      aisimulateId: 'vllm',
      versions: [],
      defaultVersion: null,
      memoryFraction: null,
      memoryFractionKind: 'of_total',
      runtimeField: null,
      systems: {},
      systemDefaults: {},
      versionSupport: {},
      disaggregationRequiresFabric: false,
      capacityOptions: { disaggregated: false },
      ...overrides,
    }
  }

  function catalogState(overrides: Partial<ReturnType<typeof useCatalog>>) {
    vi.mocked(useCatalog).mockReturnValue({
      ...vi.mocked(useCatalog)(),
      ...overrides,
    })
  }

  async function versionOptions() {
    const toggle = host.querySelector<HTMLButtonElement>('#settings-backend-version-toggle')
    expect(toggle).not.toBeNull()
    await act(async () => { toggle!.click() })
    return [...document.body.querySelectorAll('[role="option"]')]
      .map(option => option.textContent?.trim() ?? '')
  }

  it('names a reported default once and keeps it selectable', async () => {
    catalogState({
      backendOptions: [backendOption({
        versions: ['0.35.0+3b3ffc977c2a'],
        defaultVersion: '0.35.0+3b3ffc977c2a',
      })],
    })
    await render()

    expect(await versionOptions()).toEqual([
      'Simulator default',
      '0.35.0+3b3ffc977c2a',
    ])
  })

  it('does not repeat a reported default in the default entry', async () => {
    catalogState({
      backendOptions: [backendOption({
        versions: ['0.31.0', '0.32.0'],
        defaultVersion: '0.31.0',
      })],
    })
    await render()

    expect(await versionOptions()).toEqual([
      'Simulator default',
      '0.31.0',
      '0.32.0',
    ])
  })

  it('names a default that is not itself a reported version', async () => {
    catalogState({
      backendOptions: [backendOption({
        versions: ['0.31.0'],
        defaultVersion: 'current',
      })],
    })
    await render()

    expect(await versionOptions()).toEqual([
      'Simulator default (current)',
      '0.31.0',
    ])
  })

  it('shows a saved concrete pin as that version', async () => {
    settingsState({ backendVersion: '0.35.0+3b3ffc977c2a' })
    catalogState({
      backendOptions: [backendOption({
        versions: ['0.35.0+3b3ffc977c2a'],
        defaultVersion: '0.35.0+3b3ffc977c2a',
      })],
    })
    await render()

    const toggle = host.querySelector('#settings-backend-version-toggle')
    expect(toggle?.textContent).toContain('0.35.0+3b3ffc977c2a')
    expect(toggle?.textContent).not.toContain('Simulator default')
  })
})

describe('validated model disclosure', () => {
  it('is a keyboard-operable disclosure that starts closed', async () => {
    await render()

    const toggle = [...host.querySelectorAll('button')]
      .find(button => button.textContent?.includes('Validated models'))!
    expect(toggle).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBe('validated-models-panel')
    expect(host.querySelector('#validated-models-panel')).toBeNull()

    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })

    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const panel = host.querySelector('#validated-models-panel')
    expect(panel).not.toBeNull()
    expect(panel!.textContent).toContain('tested-model')
    expect(panel!.querySelector('button')?.textContent).toContain('tested-model')
  })
})

describe('recipes preferences', () => {
  const offer = { match: { available: true, reason: null } }
  const toggleSection = async () => {
    const toggle = [...host.querySelectorAll('button')].find(button => button.textContent?.startsWith('Recipes'))!
    await act(async () => { toggle.click(); await Promise.resolve() })
  }

  it('has no section for a reader whose console offered no recipes', async () => {
    await render()

    expect([...host.querySelectorAll('button')].some(button => button.textContent?.startsWith('Recipes'))).toBe(false)
    expect(host.textContent).not.toContain('Show recipes for older releases')
  })

  it('offers both release families, off by default, when recipes were offered', async () => {
    embed.recipes = offer
    await render()
    await toggleSection()

    const older = host.querySelector<HTMLInputElement>('#settings-recipes-older')!
    const newer = host.querySelector<HTMLInputElement>('#settings-recipes-newer')!
    expect([older.checked, newer.checked]).toEqual([false, false])
    expect(host.textContent).toContain('Show recipes for older releases')
    expect(host.textContent).toContain('Show recipes for newer releases')
  })

  it('saves each choice through the setting it names', async () => {
    embed.recipes = offer
    const setters = { older: vi.fn(), newer: vi.fn() }
    vi.mocked(useSettings).mockReturnValue({
      ...vi.mocked(useSettings)(), setRecipesIncludeOlder: setters.older, setRecipesIncludeNewer: setters.newer,
    })
    await render()
    await toggleSection()

    await act(async () => host.querySelector<HTMLInputElement>('#settings-recipes-newer')!.click())
    expect(setters.newer).toHaveBeenCalledExactlyOnceWith(true)
    expect(setters.older).not.toHaveBeenCalled()
  })
})
