// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmbedProvider, useEmbed } from './EmbedContext';
import type { DashboardSession } from '@/lib/embed/bridge';

const bridge = vi.hoisted(() => ({ connectDashboard: vi.fn(), requestNavigation: vi.fn() }));
vi.mock('@/lib/embed/bridge', () => bridge);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const disconnected = vi.fn();
let update: (session: DashboardSession | null) => void;

/** A control that only exists while a trusted adapter enables deployment. */
function DeployControl() {
  const { canDeploy } = useEmbed();
  return canDeploy ? <button>Deploy to OpenShift AI</button> : null;
}

/** Links the page would hand to the dashboard that owns the navigation. */
function NavigationControl({ path }: { path: string }) {
  const { navigate } = useEmbed();
  return <button onClick={() => navigate(path)}>Go</button>;
}

const dashboard = 'https://dashboard.example.com';
const embedded = { mode: 'embedded', dashboardOrigins: [dashboard] };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: vi.fn() } as unknown as Window);
  bridge.connectDashboard.mockReset().mockImplementation((_origins, onSession) => {
    update = onSession;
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
    <EmbedProvider>
      <span>Sizing UI</span>
      <DeployControl />
    </EmbedProvider>,
  ));
}

it('never renders deployment controls in standalone mode, even inside an iframe', async () => {
  await render({ mode: 'standalone' });
  expect(host.textContent).toBe('Sizing UI');
  expect(host.querySelector('button')).toBeNull();
  expect(bridge.connectDashboard).not.toHaveBeenCalled();
});

it('hides controls until a trusted adapter advertises permission, and removes them on disconnect', async () => {
  await render(embedded);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(bridge.connectDashboard).toHaveBeenCalledWith([dashboard], expect.any(Function));
  expect(host.querySelector('button')).toBeNull();
  await act(async () => update({ origin: dashboard, capabilities: { deploy: false } }));
  expect(host.querySelector('button')).toBeNull();
  await act(async () => update({ origin: dashboard, capabilities: { deploy: true } }));
  expect(host.querySelector('button')?.textContent).toBe('Deploy to OpenShift AI');
  await act(async () => update(null));
  expect(host.querySelector('button')).toBeNull();
});

it.each([
  [{ mode: 'embedded', dashboardOrigins: ['*'] }, 200],
  [{ mode: 'embedded', dashboardOrigins: [] }, 200],
  [{ mode: 'embedded', dashboardOrigin: dashboard }, 200],
  [{ error: 'unavailable' }, 503],
])('fails closed for invalid/unavailable runtime configuration', async (config, status) => {
  await render(config, status);
  expect(host.textContent).toBe('Sizing UI');
  expect(bridge.connectDashboard).not.toHaveBeenCalled();
});

it('keeps direct top-level visits free of deployment controls when embedded', async () => {
  vi.spyOn(window, 'parent', 'get').mockReturnValue(window);
  await render(embedded);
  expect(host.querySelector('button')).toBeNull();
  expect(bridge.connectDashboard).not.toHaveBeenCalled();
});

it('hands a link to the dashboard only when it advertised that page', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(embedded)));
  await act(async () => root.render(
    <EmbedProvider><NavigationControl path="/predict" /></EmbedProvider>,
  ));
  await act(async () => { await vi.dynamicImportSettled(); });
  const button = host.querySelector('button');
  expect(button).not.toBeNull();

  // No session yet: nothing is sent, so a top-level or unhandshaken page keeps
  // its own navigation.
  await act(async () => { button?.click(); await vi.dynamicImportSettled(); });
  expect(bridge.requestNavigation).not.toHaveBeenCalled();

  await act(async () => update({ origin: dashboard, capabilities: { deploy: false } }));
  await act(async () => { button?.click(); await vi.dynamicImportSettled(); });
  expect(bridge.requestNavigation).not.toHaveBeenCalled();

  await act(async () => update({
    origin: dashboard, capabilities: { deploy: false, paths: ['/', '/predict'] },
  }));
  await act(async () => { button?.click(); await vi.dynamicImportSettled(); });
  expect(bridge.requestNavigation).toHaveBeenCalledExactlyOnceWith(dashboard, '/predict');
});
