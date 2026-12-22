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
  return canDeploy ? <button>Deploy</button> : null;
}

/** Whether the framer question is settled, which decides framed chrome. */
function Answered() {
  const { answered } = useEmbed();
  return <span data-answered={answered ? 'true' : 'false'} />;
}

/** Links the page would hand to the dashboard that owns the navigation. */
function NavigationControl({ path }: { path: string }) {
  const { navigate } = useEmbed();
  return <button onClick={() => navigate(path)}>Go</button>;
}

/** What the console announced about the bundle framing this page. */
function PluginIdentity() {
  const { pluginVersion } = useEmbed();
  return <span data-plugin={pluginVersion ?? 'none'} />;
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

async function renderAnswered(config: unknown, status = 200): Promise<string | null | undefined> {
  // A fresh tree per case: the provider's setup runs once on mount, so reusing
  // the instance would answer with the previous configuration's state.
  await act(async () => root.unmount());
  root = createRoot(host);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(config, { status })));
  await act(async () => root.render(<EmbedProvider><Answered /></EmbedProvider>));
  return host.querySelector('[data-answered]')?.getAttribute('data-answered');
}

it('settles the framer question when there is no dashboard to talk to', async () => {
  // A framed page whose deployment is not embed-capable, or whose
  // configuration cannot be read, must not stay hidden behind a console that
  // will never answer: the stylesheet keys the site's chrome on this.
  expect(await renderAnswered({ mode: 'standalone' })).toBe('true');
  expect(await renderAnswered({ error: 'unavailable' }, 503)).toBe('true');
  expect(await renderAnswered({ mode: 'embedded', dashboardOrigins: ['*'] })).toBe('true');
  // An embedded deployment that has not heard back yet is still pending.
  expect(await renderAnswered(embedded)).toBe('false');
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector('[data-answered]')?.getAttribute('data-answered')).toBe('false');
  await act(async () => update({ origin: dashboard, capabilities: { deploy: false } }));
  expect(host.querySelector('[data-answered]')?.getAttribute('data-answered')).toBe('true');
});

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
  expect(host.querySelector('button')?.textContent).toBe('Deploy');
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

it('reports the plugin version the console announced, for that session only', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(embedded)));
  await act(async () => root.render(<EmbedProvider><PluginIdentity /></EmbedProvider>));
  await act(async () => { await vi.dynamicImportSettled(); });
  const reported = () => host.querySelector('[data-plugin]')?.getAttribute('data-plugin');
  expect(reported()).toBe('none');

  await act(async () => update({
    origin: dashboard, capabilities: { deploy: false, pluginVersion: '0.3.0' },
  }));
  expect(reported()).toBe('0.3.0');

  // The version described that session; a console that goes quiet takes it away
  // rather than leaving the page claiming a bundle may still be there.
  await act(async () => update(null));
  expect(reported()).toBe('none');
});
