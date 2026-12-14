// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseEngineSection } from '@/lib/api/engine';
import type { ModelInfo } from '@/lib/api/model-info';
import { RhoaiDeployButton } from './RhoaiDeployButton';

const adapter = vi.hoisted(() => ({ canDeploy: true, request: vi.fn() }));
vi.mock('@/contexts/RhoaiContext', () => ({ useRhoai: () => adapter }));
const engine = parseEngineSection({
  model: 'Qwen/Qwen3-8B', backend: 'vllm', backend_version: '0.16.0', mode: 'agg',
  agg: { replicas: { value: 1, source: 'evaluated' }, tensor_parallel_size: { value: 1, source: 'evaluated' } },
})!;
const denseTp2 = parseEngineSection({
  model: 'Qwen/Qwen3-32B', backend: 'vllm', backend_version: '0.32.0', mode: 'agg',
  agg: {
    replicas: { value: 1, source: 'evaluated' },
    tensor_parallel_size: { value: 2, source: 'evaluated' },
    moe_tensor_parallel_size: { value: 1, source: 'evaluated' },
    moe_expert_parallel_size: { value: 1, source: 'evaluated' },
  },
})!;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  adapter.canDeploy = true;
  adapter.request.mockReset().mockImplementation(async operation => {
    if (operation.action === 'projects') return { projects: ['models'] };
    if (operation.action === 'review') return {
      reviewId: '12345678-1234-4234-8234-123456789abc', manifest: { kind: 'LLMInferenceService' }, warnings: [],
    };
    if (operation.action === 'submit') return { namespace: 'models', name: 'example', uid: 'uid' };
    return { conditions: [{ type: 'Ready', status: 'False' }] };
  });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
function button(label: string) {
  const found = Array.from(document.body.querySelectorAll('button')).find(el => el.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
function projectOptions() {
  return Array.from((document.getElementById('rhoai-project') as HTMLSelectElement).options)
    .map(option => option.value)
    .filter(Boolean);
}
function projectCalls() {
  return adapter.request.mock.calls.filter(([operation]) => operation.action === 'projects');
}
const resolvedFacts: ModelInfo = {
  model: 'Qwen/Qwen3-32B',
  available: true,
  isMoe: false,
  architecture: 'Qwen3ForCausalLM',
  source: 'resolved',
  reason: null,
};
async function renderButton(rendered = engine, modelInfo: ModelInfo | null = null) {
  await act(async () => root.render(
    <RhoaiDeployButton engine={rendered} disabledReason={null} modelInfo={modelInfo} />,
  ));
}
async function click(label: string) { await act(async () => button(label).click()); }
async function input(id: string, value: string) {
  await act(async () => {
    const el = document.getElementById(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function open(rendered = engine, modelInfo: ModelInfo | null = null) {
  await renderButton(rendered, modelInfo);
  await click('Deploy to OpenShift AI');
  await act(async () => {});
  await act(async () => {
    const select = document.getElementById('rhoai-project') as HTMLSelectElement;
    select.value = 'models'; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await input('rhoai-name', 'example');
  await input('rhoai-image', 'vllm/vllm-openai:latest');
  await input('rhoai-cpu', '8');
  await input('rhoai-memoryGi', '32');
}
it('keeps the real deployment button absent in standalone mode', async () => {
  adapter.canDeploy = false;
  await renderButton();
  expect(host.textContent).toBe('');
  expect(adapter.request).not.toHaveBeenCalled();
});
it('loads permitted projects automatically on open and again on reopen', async () => {
  await renderButton();
  await click('Deploy to OpenShift AI');
  await act(async () => {});
  expect(projectCalls()).toHaveLength(1);
  expect(adapter.request).toHaveBeenCalledWith({ action: 'projects' });
  expect(projectOptions()).toEqual(['models']);
  expect(Array.from(document.body.querySelectorAll('button'))
    .some(el => el.textContent === 'Load permitted projects')).toBe(false);
  await click('Close');
  await click('Deploy to OpenShift AI');
  await act(async () => {});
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
  await click('Deploy to OpenShift AI');
  await act(async () => {});
  expect(document.body.textContent).toContain('Loading permitted projects.');
  const select = document.getElementById('rhoai-project') as HTMLSelectElement;
  expect(select.disabled).toBe(true);
  expect(projectOptions()).toEqual([]);
  await act(async () => { resolveProjects({ projects: ['models'] }); });
  expect(document.body.textContent).not.toContain('Loading permitted projects.');
  expect(select.disabled).toBe(false);
  expect(projectOptions()).toEqual(['models']);
});
it('requests permitted projects once when the dialog mounts under StrictMode', async () => {
  await act(async () => root.render(<React.StrictMode>
    <RhoaiDeployButton engine={engine} disabledReason={null} />
  </React.StrictMode>));
  await click('Deploy to OpenShift AI');
  await act(async () => {});
  expect(projectCalls()).toHaveLength(1);
  expect(projectOptions()).toEqual(['models']);
});
it('shows a readable error when permitted projects cannot be loaded', async () => {
  adapter.request.mockImplementation(async operation => {
    if (operation.action === 'projects') throw new Error('Dashboard adapter is unavailable.');
    return {};
  });
  await renderButton();
  await click('Deploy to OpenShift AI');
  await act(async () => {});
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
  await click('Deploy to OpenShift AI');
  await act(async () => {});
  expect(projectCalls()).toHaveLength(1);
  expect(document.body.textContent)
    .toContain('No projects currently permit deployment creation and status access.');
  expect(document.body.textContent).not.toContain('Loading permitted projects.');
  expect(projectOptions()).toEqual([]);
});
it('requires review and acknowledgement before submit, then retrieves status', async () => {
  await open();
  await click('Review deployment');
  expect(adapter.request).toHaveBeenLastCalledWith(expect.objectContaining({
    action: 'review', intent: expect.objectContaining({
      namespace: 'models', cpu: 8, engine, image: 'vllm/vllm-openai:latest',
    }),
  }));
  expect(button('Create deployment').disabled).toBe(true);
  await act(async () => (document.getElementById('rhoai-confirm') as HTMLInputElement).click());
  await click('Create deployment');
  expect(adapter.request).toHaveBeenLastCalledWith({
    action: 'submit', reviewId: '12345678-1234-4234-8234-123456789abc',
  });
  expect(document.body.textContent).toContain('Readiness is not yet confirmed');
  await click('Refresh deployment status');
  expect(adapter.request).toHaveBeenLastCalledWith({ action: 'status', namespace: 'models', name: 'example', uid: 'uid' });
});
it('does not claim model facts when the expert layout already maps', async () => {
  await open(engine, resolvedFacts);
  await click('Review deployment');
  expect(adapter.request).toHaveBeenLastCalledWith(expect.objectContaining({
    action: 'review', intent: expect.not.objectContaining({ modelFacts: expect.anything() }),
  }));
});

it('carries the facts the evaluated run resolved into the review', async () => {
  await open(denseTp2, resolvedFacts);
  await click('Review deployment');
  expect(adapter.request).toHaveBeenLastCalledWith(expect.objectContaining({
    action: 'review',
    intent: expect.objectContaining({
      modelFacts: {
        model: 'Qwen/Qwen3-32B', isMoe: false, architecture: 'Qwen3ForCausalLM', source: 'resolved',
      },
    }),
  }));
});

it('does not send a review when required model facts are unavailable', async () => {
  await open(denseTp2, {
    model: 'Qwen/Qwen3-32B',
    available: false,
    isMoe: null,
    architecture: null,
    source: null,
    reason: 'config.json could not be downloaded',
  });
  await click('Review deployment');
  expect(document.body.textContent).toContain('config.json could not be downloaded');
  expect(adapter.request.mock.calls.some(([operation]) => operation.action === 'review')).toBe(false);
});

it('invalidates the reviewed manifest when deployment inputs change', async () => {
  await open();
  await click('Review deployment');
  await input('rhoai-cpu', '16');
  expect(document.getElementById('rhoai-confirm')).toBeNull();
  expect(adapter.request.mock.calls.some(([operation]) => operation.action === 'submit')).toBe(false);
});

it('shows readable image validation without sending a malformed review', async () => {
  await open();
  await input('rhoai-image', 'https://invalid/image:latest');
  await click('Review deployment');
  expect(document.body.textContent).toContain('image: Enter an image with a tag');
  expect(document.body.textContent).not.toContain('"invalid_format"');
  expect(adapter.request.mock.calls.some(([operation]) => operation.action === 'review')).toBe(false);
});
