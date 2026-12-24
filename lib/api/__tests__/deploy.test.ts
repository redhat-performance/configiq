// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EngineSection } from '../engine'
import {
  buildDeployRequestBody,
  DeployError,
  downloadDeployArtifact,
  fetchDeployTargets,
  renderDeployArtifact,
  resolveDeployTargetId,
  saveDeployDownload,
  savedTargetUnavailable,
  type DeployRequestInput,
  type DeployTargetInfo,
} from '../deploy'

function engineSection(overrides: Partial<EngineSection> = {}): EngineSection {
  return {
    model: 'Qwen/Qwen3-32B',
    backend: 'vllm',
    backend_version: '0.31.0',
    mode: 'agg',
    agg: {
      replicas: { value: 1, source: 'evaluated' },
      tensor_parallel_size: { value: 2, source: 'evaluated' },
      pipeline_parallel_size: { value: 1, source: 'evaluated' },
      data_parallel_size: { value: 1, source: 'evaluated' },
      context_parallel_size: { value: 1, source: 'evaluated' },
      decode_context_parallel_size: { value: 1, source: 'evaluated' },
      moe_tensor_parallel_size: { value: 2, source: 'evaluated' },
      moe_expert_parallel_size: { value: 1, source: 'evaluated' },
      max_model_len: { value: 5000, source: 'evaluated' },
      max_num_seqs: { value: 128, source: 'evaluated' },
      max_num_batched_tokens: { value: 8192, source: 'evaluated' },
      block_size: { value: 64, source: 'evaluated' },
      gpu_memory_utilization: { value: 0.9, source: 'evaluated' },
      enable_prefix_caching: { value: true, source: 'evaluated' },
      enable_chunked_prefill: { value: null, source: 'not-modeled' },
      kv_cache_dtype: { value: null, source: 'not-modeled' },
      quantization: { value: null, source: 'not-modeled' },
      extra_args: [],
      env: {},
    },
    prefill: null,
    decode: null,
    router: null,
    ...overrides,
  }
}

function input(overrides: Partial<DeployRequestInput> = {}): DeployRequestInput {
  return {
    target: 'llm-d',
    engine: engineSection(),
    system: 'h200',
    isl: 2048,
    osl: 128,
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const ARTIFACT_BODY = {
  target: 'llm-d',
  artifact_schema_version: '1',
  engine: engineSection(),
  pins: { engine: 'vllm 0.31.0', 'llm-d': 'v1.0.0' },
  checks: [
    { id: 'kustomize-build', status: 'passed', detail: 'rendered 4 resources' },
    { id: 'images', status: 'skipped', detail: 'no image assertion' },
  ],
  warnings: ['engine release differs from the target pin'],
  files: [
    { path: 'install.sh', contents: '#!/usr/bin/env bash\n', mode: 0o755 },
    { path: 'kustomization.yaml', contents: 'resources: []\n', mode: 0o644 },
  ],
}

const TARGETS_BODY = {
  targets: [
    {
      id: 'llm-d',
      name: 'llm-d well-lit path',
      description: 'A pinned model server.',
      kind: 'llm-d',
      modes: ['agg', 'disagg'],
      backends: ['vllm'],
      engine_versions: ['0.31.0'],
      pins: { 'llm-d': 'v1.0.0' },
      available: true,
      unavailable_reason: null,
      artifact_schema_version: '1',
      experimental: true,
    },
    {
      id: 'dynamo-dgd',
      name: 'Dynamo DynamoGraphDeployment',
      description: 'One DGD.',
      kind: 'dynamo-dgd',
      modes: ['agg'],
      backends: ['vllm'],
      engine_versions: ['0.24.0'],
      pins: {},
      available: false,
      unavailable_reason: 'the pinned source tree is not installed',
      artifact_schema_version: '1',
      experimental: true,
    },
  ],
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('buildDeployRequestBody', () => {
  it('sends only what the caller chose', () => {
    expect(buildDeployRequestBody(input())).toEqual({
      target: 'llm-d',
      engine: engineSection(),
      system: 'h200',
      isl: 2048,
      osl: 128,
    })
  })

  it('trims the optional text fields and drops blank ones', () => {
    const body = buildDeployRequestBody(input({
      namespace: '  team-a  ',
      namePrefix: '   ',
      image: ' registry.example/vllm:0.31.0 ',
      servedModelName: '',
    }))

    expect(body.namespace).toBe('team-a')
    expect(body.image).toBe('registry.example/vllm:0.31.0')
    expect(body.name_prefix).toBeUndefined()
    expect(body.served_model_name).toBeUndefined()
  })

  it('omits a mismatch allowance that was not granted', () => {
    const allowed = buildDeployRequestBody(input({ allowEngineVersionMismatch: true }))
    const refused = buildDeployRequestBody(input({ allowEngineVersionMismatch: false }))

    expect(allowed.allow_engine_version_mismatch).toBe(true)
    expect(refused.allow_engine_version_mismatch).toBeUndefined()
  })

  it('sends a concurrency only when it is a positive integer', () => {
    expect(buildDeployRequestBody(input({ concurrency: 64 })).concurrency).toBe(64)
    expect(buildDeployRequestBody(input({ concurrency: 0 })).concurrency).toBeUndefined()
    expect(buildDeployRequestBody(input({ concurrency: -1 })).concurrency).toBeUndefined()
    expect(buildDeployRequestBody(input({ concurrency: 1.5 })).concurrency).toBeUndefined()
    expect(buildDeployRequestBody(input({ concurrency: null })).concurrency).toBeUndefined()
  })

  it('forwards the model config only when the evaluation supplied one', () => {
    const modelConfigData = { hidden_size: 5120, num_hidden_layers: 64 }

    expect(buildDeployRequestBody(input({ modelConfigData })).model_config_data).toEqual(modelConfigData)
    expect(buildDeployRequestBody(input({ modelConfigData: null })).model_config_data).toBeUndefined()
  })

  it('forwards a node selector unless it names no labels', () => {
    expect(buildDeployRequestBody(input({ nodeSelector: {} })).node_selector).toBeUndefined()
    expect(buildDeployRequestBody(input({
      nodeSelector: { ' nvidia.com/gpu.product ': ' NVIDIA-H200 ' },
    })).node_selector).toEqual({ 'nvidia.com/gpu.product': 'NVIDIA-H200' })
  })

  it('keeps a label whose value is empty, which Kubernetes permits', () => {
    expect(buildDeployRequestBody(input({
      nodeSelector: { ' workload.example.com/llm ': '' },
    })).node_selector).toEqual({ 'workload.example.com/llm': '' })
  })

  it('forwards stated CPU and host memory only when they are positive', () => {
    const body = buildDeployRequestBody(input({ cpuCores: 8, memoryGib: 32 }))

    expect(body.cpu_cores).toBe(8)
    expect(body.memory_gib).toBe(32)
    for (const value of [0, -1, null, undefined]) {
      const refused = buildDeployRequestBody(input({ cpuCores: value, memoryGib: value }))
      expect(refused.cpu_cores).toBeUndefined()
      expect(refused.memory_gib).toBeUndefined()
    }
    expect(buildDeployRequestBody(input({ cpuCores: 0.5 })).cpu_cores).toBe(0.5)
    expect(buildDeployRequestBody(input({ memoryGib: 2.5 })).memory_gib).toBeUndefined()
  })
})

describe('fetchDeployTargets', () => {
  it('parses the catalog, keeping the availability reason per target', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(TARGETS_BODY))
    vi.stubGlobal('fetch', fetchMock)

    const targets = await fetchDeployTargets()

    expect(fetchMock.mock.calls[0][0]).toBe('/api/deploy/targets')
    expect(targets).toHaveLength(2)
    expect(targets[0]).toEqual({
      id: 'llm-d',
      name: 'llm-d well-lit path',
      description: 'A pinned model server.',
      kind: 'llm-d',
      modes: ['agg', 'disagg'],
      backends: ['vllm'],
      engineVersions: ['0.31.0'],
      pins: { 'llm-d': 'v1.0.0' },
      available: true,
      unavailableReason: null,
      artifactSchemaVersion: '1',
      experimental: true,
      requires: [],
      modelSources: [],
      isDefault: false,
    })
    expect(targets[1].available).toBe(false)
    expect(targets[1].unavailableReason).toBe('the pinned source tree is not installed')
  })

  it('keeps every model-source scheme the service advertises', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      targets: [{
        id: 't', available: true,
        model_sources: [
          { id: 'pvc', acquisition: 'mount', verifiable: true },
          { id: 'git', acquisition: 'copy', verifiable: false, description: 'A checkout.' },
        ],
      }],
    })))

    const [target] = await fetchDeployTargets()

    // The dialog lists what the target accepts; a scheme this build has never
    // heard of is still a capability the service may have, not a typo to drop.
    expect(target!.modelSources.map(source => source.id)).toEqual(['pvc', 'git'])
    expect(target!.modelSources[1]!.acquisition).toBe('copy')
  })

  it('reads the service default without requiring it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      targets: [
        { id: 'a', name: 'A', available: true, is_default: true },
        { id: 'b', name: 'B', available: true },
      ],
    })))

    const targets = await fetchDeployTargets()

    expect(targets.map(target => target.isDefault)).toEqual([true, false])
  })

  it('drops an entry without an id rather than rendering a blank option', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      targets: [{ name: 'nameless' }, { id: 'llm-d', name: 'llm-d' }],
    })))

    const targets = await fetchDeployTargets()

    expect(targets.map(target => target.id)).toEqual(['llm-d'])
  })

  it('rejects a body that is not a target list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ targets: 'nope' })))

    await expect(fetchDeployTargets()).rejects.toMatchObject({
      name: 'DeployError',
      code: 'DEPLOY_INVALID_RESPONSE',
    })
  })

  it('surfaces the service error code and message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      detail: 'the pinned source tree is not installed',
    }, 503)))

    await expect(fetchDeployTargets()).rejects.toMatchObject({
      code: 'DEPLOY_FAILED',
      message: 'the pinned source tree is not installed',
    })
  })

  it('reports an unreachable service without leaking the fetch error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))

    await expect(fetchDeployTargets()).rejects.toMatchObject({
      code: 'DEPLOY_UNAVAILABLE',
    })
  })
})

describe('renderDeployArtifact', () => {
  it('posts the request and returns the files, checks, and pins', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(ARTIFACT_BODY))
    vi.stubGlobal('fetch', fetchMock)

    const artifact = await renderDeployArtifact(input())

    expect(fetchMock.mock.calls[0][0]).toBe('/api/deploy')
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual(buildDeployRequestBody(input()))

    expect(artifact.target).toBe('llm-d')
    expect(artifact.artifactSchemaVersion).toBe('1')
    expect(artifact.engine.mode).toBe('agg')
    expect(artifact.pins).toEqual({ engine: 'vllm 0.31.0', 'llm-d': 'v1.0.0' })
    expect(artifact.checks).toEqual([
      { id: 'kustomize-build', status: 'passed', detail: 'rendered 4 resources' },
      { id: 'images', status: 'skipped', detail: 'no image assertion' },
    ])
    expect(artifact.warnings).toEqual(['engine release differs from the target pin'])
    expect(artifact.files.map(file => file.path)).toEqual(['install.sh', 'kustomization.yaml'])
    expect(artifact.files[0].mode).toBe(0o755)
  })

  it('reads what the render service really answers, including the review it adds', async () => {
    // The service commits its own answer; the site is held to it.
    const real = JSON.parse(readFileSync(
      join(process.cwd(), 'services/aimanifests/tests/fixtures/responses/deploy.json'),
      'utf8',
    )) as Record<string, unknown>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(real)))

    const artifact = await renderDeployArtifact(input())

    expect(artifact.target).toBe('llminferenceservice')
    expect(artifact.manifest).toEqual(real.manifest)
    expect(artifact.files.map(file => file.path)).toContain('manifest.yaml')
    expect(artifact.checks.length).toBeGreaterThan(0)
  })

  it('defaults a missing file mode to a non-executable one', async () => {
    const body = {
      ...ARTIFACT_BODY,
      files: [{ path: 'kustomization.yaml', contents: 'resources: []\n' }],
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(body)))

    const artifact = await renderDeployArtifact(input())

    expect(artifact.files[0].mode).toBe(0o644)
  })

  it('refuses an artifact with no engine limits', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ...ARTIFACT_BODY, engine: null })))

    await expect(renderDeployArtifact(input())).rejects.toMatchObject({
      code: 'DEPLOY_INVALID_RESPONSE',
    })
  })

  it('refuses an artifact with no files', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ...ARTIFACT_BODY, files: [] })))

    await expect(renderDeployArtifact(input())).rejects.toMatchObject({
      code: 'DEPLOY_INVALID_RESPONSE',
    })
  })

  it('surfaces a refusal as the service stated it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      detail: 'the evaluated limits cannot be reproduced by this target',
    }, 422)))

    const error = await renderDeployArtifact(input()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DeployError)
    expect(error).toMatchObject({
      code: 'DEPLOY_FAILED',
      message: 'the evaluated limits cannot be reproduced by this target',
    })
  })

  it('names the field when the service rejects a value it bounds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      detail: [
        { loc: ['body', 'cpu_cores'], msg: 'Input should be less than or equal to 512' },
        { loc: ['body', 'memory_gib'], msg: 'Input should be greater than or equal to 1' },
      ],
    }, 422)))

    const error = await renderDeployArtifact(input()).catch((err: unknown) => err)

    expect(error).toMatchObject({
      code: 'DEPLOY_FAILED',
      message: 'body.cpu_cores: Input should be less than or equal to 512\n'
        + 'body.memory_gib: Input should be greater than or equal to 1',
    })
  })

  it('surfaces a structured error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      error: { code: 'TARGET_UNAVAILABLE', message: 'kustomize is not installed' },
    }, 503)))

    await expect(renderDeployArtifact(input())).rejects.toMatchObject({
      code: 'TARGET_UNAVAILABLE',
      message: 'kustomize is not installed',
    })
  })

  it('does not fall back to a message when the request is aborted', async () => {
    const abort = new DOMException('aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort))
    const controller = new AbortController()
    controller.abort()

    await expect(renderDeployArtifact(input(), controller.signal)).rejects.toBe(abort)
  })
})

describe('downloadDeployArtifact', () => {
  it('asks the same endpoint for an archive and keeps the served filename', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('PK\u0003\u0004', {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="configiq-llm-d-agg.zip"',
      },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const download = await downloadDeployArtifact(input())

    expect(fetchMock.mock.calls[0][0]).toBe('/api/deploy?format=zip')
    expect(download.fileName).toBe('configiq-llm-d-agg.zip')
    expect(download.blob.size).toBeGreaterThan(0)
  })

  it('falls back to a deterministic filename when none is served', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('PK', {
      status: 200,
      headers: { 'Content-Type': 'application/zip' },
    })))

    const download = await downloadDeployArtifact(input())

    expect(download.fileName).toBe('configiq-llm-d-agg.zip')
  })

  it('surfaces a refusal instead of saving an error body as an archive', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      detail: 'the deployment service did not return an archive',
    }, 502)))

    await expect(downloadDeployArtifact(input())).rejects.toMatchObject({
      code: 'DEPLOY_FAILED',
      message: 'the deployment service did not return an archive',
    })
  })
})

describe('saveDeployDownload', () => {
  it('hands the archive to the browser and releases the object URL', () => {
    const createObjectURL = vi.fn(() => 'blob:artifact')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const clicks: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download)
    })

    saveDeployDownload({ blob: new Blob(['PK']), fileName: 'configiq-llm-d-agg.zip' })

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clicks).toEqual(['configiq-llm-d-agg.zip'])
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:artifact')
    click.mockRestore()
  })
})

function target(overrides: Partial<DeployTargetInfo>): DeployTargetInfo {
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

describe('resolveDeployTargetId', () => {
  it('keeps a saved target the catalog still offers', () => {
    const targets = [target({ id: 'a' }), target({ id: 'b', isDefault: true })]

    expect(resolveDeployTargetId(targets, 'a')).toBe('a')
  })

  it('falls back to the service default when the saved target is unavailable', () => {
    const targets = [
      target({ id: 'a', available: false, unavailableReason: 'no source tree' }),
      target({ id: 'b', isDefault: true }),
    ]

    expect(resolveDeployTargetId(targets, 'a')).toBe('b')
  })

  it('uses the service default when nothing was saved', () => {
    const targets = [target({ id: 'a' }), target({ id: 'b', isDefault: true })]

    expect(resolveDeployTargetId(targets, null)).toBe('b')
  })

  it('starts from the deployment default when the reader saved none', () => {
    const targets = [
      target({ id: 'a' }),
      target({ id: 'b', isDefault: true }),
      target({ id: 'c' }),
    ]

    expect(resolveDeployTargetId(targets, null, 'c')).toBe('c')
  })

  it('keeps a saved target ahead of the deployment default', () => {
    const targets = [target({ id: 'a' }), target({ id: 'b', isDefault: true }), target({ id: 'c' })]

    expect(resolveDeployTargetId(targets, 'a', 'c')).toBe('a')
  })

  it('drops a deployment default this service does not offer or cannot use', () => {
    const targets = [
      target({ id: 'missing-in-catalog' }),
      target({ id: 'b', isDefault: true }),
      target({ id: 'c', available: false, unavailableReason: 'no source tree' }),
    ]

    // A configured default is a suggestion: the catalog decides what exists.
    expect(resolveDeployTargetId(targets, null, 'c')).toBe('b')
    expect(resolveDeployTargetId(targets, null, 'not-listed')).toBe('b')
    expect(resolveDeployTargetId([], null, 'c')).toBeNull()
  })

  it('uses service order when no default is advertised', () => {
    const targets = [target({ id: 'a' }), target({ id: 'b' })]

    expect(resolveDeployTargetId(targets, null)).toBe('a')
  })

  it('skips an unavailable default', () => {
    const targets = [
      target({ id: 'a', isDefault: true, available: false }),
      target({ id: 'b' }),
    ]

    expect(resolveDeployTargetId(targets, null)).toBe('b')
  })

  it('invents nothing when no target is available', () => {
    const targets = [target({ id: 'a', available: false, isDefault: true })]

    expect(resolveDeployTargetId(targets, 'a')).toBeNull()
    expect(resolveDeployTargetId([], 'a')).toBeNull()
  })
})

describe('savedTargetUnavailable', () => {
  it('reports the saved target only when it is no longer available', () => {
    const targets = [
      target({ id: 'a', available: false, unavailableReason: 'no source tree' }),
      target({ id: 'b' }),
    ]

    expect(savedTargetUnavailable(targets, 'a')?.unavailableReason).toBe('no source tree')
    expect(savedTargetUnavailable(targets, 'b')).toBeNull()
    expect(savedTargetUnavailable(targets, 'gone')).toBeNull()
    expect(savedTargetUnavailable(targets, null)).toBeNull()
  })
})
