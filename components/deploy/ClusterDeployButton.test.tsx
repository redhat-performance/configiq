// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api/deploy', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/deploy')>();
  return {
    ...actual,
    fetchDeployTargets: vi.fn(),
    renderDeployArtifact: vi.fn(),
    downloadDeployArtifact: vi.fn(),
    saveDeployDownload: vi.fn(),
  };
});

const settings = vi.hoisted(() => ({
  deploymentTarget: null as string | null,
  defaultDeploymentTarget: null as string | null,
}));
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => settings }));

const adapter = vi.hoisted(() => ({ canDeploy: true, request: vi.fn() }));
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => adapter }));

import {
  downloadDeployArtifact,
  fetchDeployTargets,
  renderDeployArtifact,
  saveDeployDownload,
  type DeployArtifact,
  type DeployTargetInfo,
} from '@/lib/api/deploy';
import type { EngineSection } from '@/lib/api/engine';
import { resetDeployTargetsCache } from '@/lib/hooks/useDeployTargets';
import { ClusterDeployButton } from './ClusterDeployButton';

const fetchTargets = vi.mocked(fetchDeployTargets);
const renderArtifact = vi.mocked(renderDeployArtifact);
const downloadArtifact = vi.mocked(downloadDeployArtifact);
const saveDownload = vi.mocked(saveDeployDownload);

function engine(): EngineSection {
  const evaluated = <T,>(value: T) => ({ value, source: 'evaluated' as const });
  return {
    model: 'Qwen/Qwen3-32B',
    backend: 'vllm',
    backend_version: '0.31.0',
    mode: 'agg',
    agg: {
      replicas: evaluated(1),
      tensor_parallel_size: evaluated(1),
      pipeline_parallel_size: evaluated(1),
      data_parallel_size: evaluated(1),
      context_parallel_size: evaluated(1),
      decode_context_parallel_size: evaluated(1),
      moe_tensor_parallel_size: evaluated(1),
      moe_expert_parallel_size: evaluated(1),
      max_model_len: evaluated(4096),
      max_num_seqs: evaluated(32),
      max_num_batched_tokens: evaluated(8192),
      block_size: evaluated(64),
      gpu_memory_utilization: evaluated(0.9),
      enable_prefix_caching: evaluated(true),
      enable_chunked_prefill: evaluated(true),
      kv_cache_dtype: evaluated('fp8'),
      quantization: evaluated('fp8'),
      extra_args: [],
      env: {},
    },
    prefill: null,
    decode: null,
    router: null,
  };
}

function target(overrides: Partial<DeployTargetInfo> = {}): DeployTargetInfo {
  return {
    id: 'llminferenceservice',
    name: 'OpenShift AI serving resource',
    description: 'The platform renders the serving resource it manages.',
    kind: 'llminferenceservice',
    modes: ['agg', 'disagg'],
    backends: ['vllm'],
    engineVersions: ['0.31.0'],
    pins: {},
    available: true,
    unavailableReason: null,
    artifactSchemaVersion: '2',
    experimental: false,
    requires: [],
    modelSources: [{ id: 'pvc', acquisition: 'mount', verifiable: true, description: '' }],
    isDefault: true,
    ...overrides,
  };
}

const rendered = {
  apiVersion: 'serving.kserve.io/v1alpha2',
  kind: 'LLMInferenceService',
  metadata: { name: 'configiq-qwen3-32b-agg', namespace: 'models' },
  spec: { template: {} },
};

function artifact(overrides: Partial<DeployArtifact> = {}): DeployArtifact {
  return {
    target: 'llminferenceservice',
    artifactSchemaVersion: '2',
    engine: engine(),
    pins: {},
    checks: [{ id: 'engine-limits', status: 'passed', detail: 'TP 1, max seqs 32' }],
    warnings: ['The model-server image is the platform default.'],
    files: [{ path: 'manifest.yaml', contents: 'kind: LLMInferenceService\n', mode: 0o644 }],
    manifest: rendered,
    ...overrides,
  };
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDeployTargetsCache();
  settings.deploymentTarget = null;
  settings.defaultDeploymentTarget = null;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  adapter.canDeploy = true;
  adapter.request.mockReset().mockImplementation(async operation => {
    if (operation.action === 'projects') return { projects: ['models'] };
    if (operation.action === 'review') {
      return {
        reviewId: '12345678-1234-4234-8234-123456789abc', manifest: rendered, warnings: [],
      };
    }
    if (operation.action === 'submit') return { namespace: 'models', name: 'configiq-qwen3-32b-agg', uid: 'uid' };
    return { conditions: [{ type: 'Ready', status: 'False' }] };
  });
  fetchTargets.mockReset().mockResolvedValue([target()]);
  renderArtifact.mockReset().mockResolvedValue(artifact());
  downloadArtifact.mockReset();
  downloadArtifact.mockResolvedValue({
    blob: new Blob(['zip']), fileName: 'configiq-llminferenceservice-agg.zip',
  });
  saveDownload.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function button(label: string) {
  const found = Array.from(document.body.querySelectorAll('button'))
    .find(element => element.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function hasButton(label: string) {
  return Array.from(document.body.querySelectorAll('button'))
    .some(element => element.textContent === label);
}

function projectOptions() {
  return Array.from((document.getElementById('deploy-project') as HTMLSelectElement).options)
    .map(option => option.value)
    .filter(Boolean);
}

function projectCalls() {
  return adapter.request.mock.calls.filter(([operation]) => operation.action === 'projects');
}

function reviewCalls() {
  return adapter.request.mock.calls.filter(([operation]) => operation.action === 'review');
}

async function settle() {
  await act(async () => {});
}

async function renderButton(renderedEngine: EngineSection | null = engine()) {
  await act(async () => root.render(
    <ClusterDeployButton
      engine={renderedEngine}
      system="h200_sxm"
      isl={2048}
      osl={128}
      concurrency={32}
      disabledReason={null}
    />,
  ));
}

async function click(label: string) {
  await act(async () => button(label).click());
  await settle();
}

async function input(id: string, value: string) {
  await act(async () => {
    const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
    const prototype = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function open(renderedEngine: EngineSection | null = engine()) {
  await renderButton(renderedEngine);
  await click('Deploy');
  await act(async () => {
    const select = document.getElementById('deploy-project') as HTMLSelectElement;
    select.value = 'models';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await input('deploy-name', 'example');
  // A target that advertises no model source renders no such field.
  if (document.getElementById('deploy-modelUri')) {
    await input('deploy-modelUri', 'pvc://models/Qwen/Qwen3-32B');
  }
}

it('keeps the real deployment button absent in standalone mode', async () => {
  adapter.canDeploy = false;
  await renderButton();
  expect(host.textContent).toBe('');
  expect(adapter.request).not.toHaveBeenCalled();
});

it('renders the Deploy action in the same shape as the neighbouring result actions', async () => {
  await renderButton();
  const action = button('Deploy');
  // Link styling is what Save result and the standalone download use; the icon
  // keeps the header action from reading as plain body text.
  expect(action.className).toContain('pf-m-link');
  expect(action.querySelector('svg')).not.toBeNull();
});

it('names the result when the action is icon-only', async () => {
  await act(async () => root.render(
    <ClusterDeployButton
      iconOnly
      accessibleName="Llama · H200"
      engine={engine()}
      system="h200_sxm"
      isl={2048}
      osl={128}
      concurrency={32}
      disabledReason={null}
    />,
  ));
  const action = document.querySelector('button[aria-label="Deploy for Llama · H200"]');
  expect(action).not.toBeNull();
  // The column heading names the action, so the control repeats no visible text.
  expect(action?.textContent).toBe('');
});

it('requires the same inputs to download as to create', async () => {
  await renderButton();
  await click('Deploy');
  expect(button('Download files').disabled).toBe(true);
  expect(button('Review deployment').disabled).toBe(true);
});

it('downloads the render the review would create, without contacting the dashboard', async () => {
  await open();
  await click('Download files');

  expect(downloadArtifact).toHaveBeenCalledWith(expect.objectContaining({
    target: 'llminferenceservice',
    namespace: 'models',
    namePrefix: 'example',
    model: { uri: 'pvc://models/Qwen/Qwen3-32B' },
  }));
  expect(saveDownload).toHaveBeenCalledWith({
    blob: expect.any(Blob), fileName: 'configiq-llminferenceservice-agg.zip',
  });
  expect(reviewCalls()).toHaveLength(0);
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('omits the model from a target whose catalog entry advertises no model source', async () => {
  fetchTargets.mockResolvedValue([target({ id: 'llm-d', modelSources: [] })]);
  await renderButton();
  await click('Deploy');
  await act(async () => {
    const select = document.getElementById('deploy-project') as HTMLSelectElement;
    select.value = 'models';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await input('deploy-name', 'example');

  // The service refuses `model` for this target, so the dialog does not ask for
  // one and does not hold the actions until it is filled.
  expect(document.getElementById('deploy-modelUri')).toBeNull();
  expect(button('Review deployment').disabled).toBe(false);

  await click('Download files');
  expect(downloadArtifact).toHaveBeenCalledWith(expect.objectContaining({
    target: 'llm-d',
    model: null,
  }));
});

it('loads permitted projects automatically on open and again on reopen', async () => {
  await renderButton();
  await click('Deploy');
  expect(projectCalls()).toHaveLength(1);
  expect(adapter.request).toHaveBeenCalledWith({ action: 'projects' });
  expect(projectOptions()).toEqual(['models']);
  expect(hasButton('Load permitted projects')).toBe(false);
  await click('Close');
  await click('Deploy');
  expect(projectCalls()).toHaveLength(2);
  expect(projectOptions()).toEqual(['models']);
});

it('shows loading state and disables project selection until permitted projects resolve', async () => {
  let resolveProjects!: (value: { projects: string[] }) => void;
  adapter.request.mockImplementation(operation => {
    if (operation.action === 'projects') {
      return new Promise(resolve => { resolveProjects = resolve; });
    }
    return Promise.resolve({});
  });
  await renderButton();
  await click('Deploy');
  expect(document.body.textContent).toContain('Loading permitted projects.');
  const select = document.getElementById('deploy-project') as HTMLSelectElement;
  expect(select.disabled).toBe(true);
  expect(projectOptions()).toEqual([]);
  await act(async () => { resolveProjects({ projects: ['models'] }); });
  expect(document.body.textContent).not.toContain('Loading permitted projects.');
  expect(select.disabled).toBe(false);
  expect(projectOptions()).toEqual(['models']);
});

it('requests permitted projects once when the dialog mounts under StrictMode', async () => {
  await act(async () => root.render(<React.StrictMode>
    <ClusterDeployButton
      engine={engine()} system="h200_sxm" isl={2048} osl={128} concurrency={32}
      disabledReason={null}
    />
  </React.StrictMode>));
  await click('Deploy');
  expect(projectCalls()).toHaveLength(1);
  expect(projectOptions()).toEqual(['models']);
});

it('shows a readable error when permitted projects cannot be loaded', async () => {
  adapter.request.mockImplementation(async operation => {
    if (operation.action === 'projects') throw new Error('Dashboard adapter is unavailable.');
    return {};
  });
  await renderButton();
  await click('Deploy');
  expect(projectCalls()).toHaveLength(1);
  expect(document.body.textContent).toContain('Could not load permitted projects.');
  expect(document.body.textContent).toContain('Dashboard adapter is unavailable.');
  expect(document.body.textContent).not.toContain('Loading permitted projects.');
  expect(projectOptions()).toEqual([]);
});

it('explains when no project permits deployment', async () => {
  adapter.request.mockImplementation(async operation => {
    if (operation.action === 'projects') return { projects: [] };
    return {};
  });
  await renderButton();
  await click('Deploy');
  expect(projectCalls()).toHaveLength(1);
  expect(document.body.textContent)
    .toContain('No projects currently permit deployment creation and status access.');
  expect(projectOptions()).toEqual([]);
});

it('starts from the deployment default when the reader saved no target', async () => {
  settings.defaultDeploymentTarget = 'llminferenceservice';
  fetchTargets.mockResolvedValue([
    target({ id: 'llm-d', name: 'llm-d', isDefault: true }),
    target({ id: 'llminferenceservice' }),
  ]);
  await open();
  await click('Review deployment');

  expect(renderArtifact).toHaveBeenCalledWith(expect.objectContaining({ target: 'llminferenceservice' }));
});

it('asks the service to render the object, then reviews, submits and reads status', async () => {
  await open();
  await click('Review deployment');

  expect(renderArtifact).toHaveBeenCalledWith(expect.objectContaining({
    target: 'llminferenceservice',
    engine: engine(),
    system: 'h200_sxm',
    isl: 2048,
    osl: 128,
    concurrency: 32,
    namespace: 'models',
    namePrefix: 'example',
    image: null,
    allowEngineVersionMismatch: false,
    model: { uri: 'pvc://models/Qwen/Qwen3-32B' },
    nodeSelector: {},
    cpuCores: null,
    memoryGib: null,
  }));
  expect(reviewCalls()).toHaveLength(1);
  expect(reviewCalls()[0][0]).toEqual({ action: 'review', manifest: rendered });
  expect(button('Create deployment').disabled).toBe(true);

  await act(async () => (document.getElementById('deploy-confirm') as HTMLInputElement).click());
  await click('Create deployment');
  expect(adapter.request).toHaveBeenLastCalledWith({
    action: 'submit', reviewId: '12345678-1234-4234-8234-123456789abc',
  });
  expect(document.body.textContent).toContain('Readiness is not yet confirmed');

  await click('Refresh deployment status');
  expect(adapter.request).toHaveBeenLastCalledWith({
    action: 'status', namespace: 'models', name: 'configiq-qwen3-32b-agg', uid: 'uid',
  });
});

it('sends the user to the project when a submission fails, and never retries it', async () => {
  const accepted = adapter.request.getMockImplementation()!;
  adapter.request.mockImplementation(async operation => {
    if (operation.action === 'submit') throw new Error('Adapter response timed out.');
    return accepted(operation);
  });
  await open();
  await click('Review deployment');
  await act(async () => (document.getElementById('deploy-confirm') as HTMLInputElement).click());
  await click('Create deployment');

  // A lost answer may still have created the object, so the dialog reports the
  // project to look in and offers no second create.
  expect(document.body.textContent).toContain('Check models/example in the dashboard for a new deployment');
  expect(hasButton('Create deployment')).toBe(false);
  expect(reviewCalls()).toHaveLength(1);
});

it('forwards the platform assumptions the dialog states', async () => {
  await open();
  await input('deploy-nodeSelector', '{"nvidia.com/gpu.product":"NVIDIA-H200"}');
  await input('deploy-cpu', '8');
  await input('deploy-memoryGi', '32');
  await click('Review deployment');

  expect(renderArtifact).toHaveBeenCalledWith(expect.objectContaining({
    nodeSelector: { 'nvidia.com/gpu.product': 'NVIDIA-H200' },
    cpuCores: 8,
    memoryGib: 32,
  }));
});

it('requires the explicit opt-in before sending an image of its own', async () => {
  await open();
  await input('deploy-image', 'registry.example/vllm:custom');

  expect(button('Review deployment').disabled).toBe(true);
  await act(async () => (document.getElementById('deploy-image-verified') as HTMLInputElement).click());
  await click('Review deployment');

  expect(renderArtifact).toHaveBeenCalledWith(expect.objectContaining({
    image: 'registry.example/vllm:custom',
    allowEngineVersionMismatch: true,
  }));
});

it('invalidates the reviewed manifest when deployment inputs change', async () => {
  await open();
  await click('Review deployment');
  await input('deploy-cpu', '16');
  expect(document.getElementById('deploy-confirm')).toBeNull();
  expect(adapter.request.mock.calls.some(([operation]) => operation.action === 'submit')).toBe(false);
});

it('shows the service checks and warnings it rendered the object with', async () => {
  renderArtifact.mockResolvedValue(artifact({
    warnings: ['The model-server image is the platform default.'],
  }));
  await open();
  await click('Review deployment');
  expect(document.body.textContent).toContain('The model-server image is the platform default.');
});

it('refuses a target that renders files instead of an object to create', async () => {
  renderArtifact.mockResolvedValue(artifact({ manifest: null }));
  await open();
  await click('Review deployment');

  expect(document.body.textContent).toContain('renders files, not a serving resource');
  expect(reviewCalls()).toHaveLength(0);
  expect(hasButton('Create deployment')).toBe(false);
});

it('refuses an object it cannot address instead of sending it on', async () => {
  renderArtifact.mockResolvedValue(artifact({ manifest: { kind: 'LLMInferenceService' } }));
  await open();
  await click('Review deployment');

  expect(document.body.textContent).toContain('without the apiVersion, kind, name and namespace');
  expect(reviewCalls()).toHaveLength(0);
});

it('explains when no target is available to render a deployment', async () => {
  fetchTargets.mockResolvedValue([target({ available: false, unavailableReason: 'CRM unavailable' })]);
  resetDeployTargetsCache();
  await open();
  await click('Review deployment');

  expect(document.body.textContent).toContain('No deployment target is available');
  expect(renderArtifact).not.toHaveBeenCalled();
  expect(reviewCalls()).toHaveLength(0);
});

it('requires a model location instead of choosing a source for the user', async () => {
  await renderButton();
  await click('Deploy');
  await act(async () => {
    const select = document.getElementById('deploy-project') as HTMLSelectElement;
    select.value = 'models';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await input('deploy-name', 'example');

  expect(button('Review deployment').disabled).toBe(true);
  // The accepted schemes come from the service, so the field says which ones
  // this target takes rather than assuming one.
  const field = document.getElementById('deploy-modelUri') as HTMLInputElement;
  expect(field.getAttribute('placeholder')).toBe('pvc://…');

  await input('deploy-modelUri', 'pvc://models/Qwen/Qwen3-32B');
  expect(button('Review deployment').disabled).toBe(false);
});

it('rejects a node selector that is not JSON, without asking the service', async () => {
  await open();
  await input('deploy-nodeSelector', 'nvidia.com/gpu.product=NVIDIA-H200');
  await click('Review deployment');

  expect(document.body.textContent).toContain('must be a JSON object of string labels');
  expect(renderArtifact).not.toHaveBeenCalled();
  expect(reviewCalls()).toHaveLength(0);
});

it('rejects node selector values that are not strings', async () => {
  await open();
  await input('deploy-nodeSelector', '{"nvidia.com/gpu": 1}');
  await click('Review deployment');

  expect(document.body.textContent).toContain('labels and values must both be strings');
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('rejects a node selector without a label name, without asking the service', async () => {
  await open();
  await input('deploy-nodeSelector', '{" ": "value"}');
  await click('Review deployment');

  expect(document.body.textContent).toContain('Node selector labels must be non-empty');
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('rejects a deployment name Kubernetes would not accept, without asking the service', async () => {
  await open();
  await input('deploy-name', 'Qwen 3');
  await click('Review deployment');

  expect(document.body.textContent).toContain('Deployment name must be lowercase letters');
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('rejects a CPU value that is not a positive number', async () => {
  await open();
  await input('deploy-cpu', '8 cores');
  await click('Review deployment');

  expect(document.body.textContent).toContain('CPU cores per replica must be a positive number');
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('rejects a memory value that is not a whole number of GiB', async () => {
  await open();
  await input('deploy-memoryGi', '1.5');
  await click('Review deployment');

  expect(document.body.textContent).toContain('Memory GiB per replica must be a positive whole number');
  expect(renderArtifact).not.toHaveBeenCalled();
});

it('sends unstated platform assumptions as absent, so the service can report them', async () => {
  await open();
  await click('Review deployment');

  expect(renderArtifact).toHaveBeenCalledWith(
    expect.objectContaining({ nodeSelector: {}, cpuCores: null, memoryGib: null }),
  );
});
