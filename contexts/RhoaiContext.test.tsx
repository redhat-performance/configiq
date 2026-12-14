// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RhoaiDeploymentControls, RhoaiProvider } from './RhoaiContext';
import type { RhoaiCapabilities } from '@/lib/rhoai/protocol';

const bridge = vi.hoisted(() => ({ connectRhoai: vi.fn() }));
vi.mock('@/lib/rhoai/bridge', () => bridge);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const disconnected = vi.fn();
let update: (capabilities: RhoaiCapabilities | null) => void;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: vi.fn() } as unknown as Window);
  bridge.connectRhoai.mockReset().mockImplementation((_origin, onCapabilities) => {
    update = onCapabilities;
    return disconnected;
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(config: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(config, { status })));
  await act(async () => root.render(
    <RhoaiProvider>
      <span>Sizing UI</span>
      <RhoaiDeploymentControls><button>Deploy to OpenShift AI</button></RhoaiDeploymentControls>
    </RhoaiProvider>,
  ));
}

it('never renders deployment controls in standalone mode, even inside an iframe', async () => {
  await render({ mode: 'standalone' });
  expect(host.textContent).toBe('Sizing UI');
  expect(host.querySelector('button')).toBeNull();
  expect(bridge.connectRhoai).not.toHaveBeenCalled();
});

it('hides controls until a trusted adapter advertises permission, and removes them on disconnect', async () => {
  await render({ mode: 'rhoai', dashboardOrigin: 'https://dashboard.example.com' });
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(bridge.connectRhoai).toHaveBeenCalledWith('https://dashboard.example.com', expect.any(Function));
  expect(host.querySelector('button')).toBeNull();
  await act(async () => update({ deploy: false }));
  expect(host.querySelector('button')).toBeNull();
  await act(async () => update({ deploy: true }));
  expect(host.querySelector('button')?.textContent).toBe('Deploy to OpenShift AI');
  await act(async () => update(null));
  expect(host.querySelector('button')).toBeNull();
});

it.each([
  [{ mode: 'rhoai', dashboardOrigin: '*' }, 200],
  [{ error: 'unavailable' }, 503],
])('fails closed for invalid/unavailable runtime configuration', async (config, status) => {
  await render(config, status);
  expect(host.textContent).toBe('Sizing UI');
  expect(bridge.connectRhoai).not.toHaveBeenCalled();
});

it('keeps direct top-level visits free of deployment controls in rhoai mode', async () => {
  vi.spyOn(window, 'parent', 'get').mockReturnValue(window);
  await render({ mode: 'rhoai', dashboardOrigin: 'https://dashboard.example.com' });
  expect(host.querySelector('button')).toBeNull();
  expect(bridge.connectRhoai).not.toHaveBeenCalled();
});
