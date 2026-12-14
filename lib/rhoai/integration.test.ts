// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/integration/route';
import { readIntegrationConfig } from './config';
import { connectRhoai, CAPABILITY_REFRESH_MS, CAPABILITY_TIMEOUT_MS } from './bridge';
import { attachConfigiqAdapter } from './adapter';
import { CHANNEL } from './protocol';

const dashboard = 'https://dashboard.example.com';
const configiq = 'https://configiq.example.com';
const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function client() {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const events = new EventTarget();
  const child = Object.assign(events, { parent }) as unknown as Window;
  const changed = vi.fn();
  cleanups.push(connectRhoai(dashboard, changed, child));
  const requestId = vi.mocked(parent.postMessage).mock.calls[0][0].requestId as string;
  const data = { channel: CHANNEL, type: 'capabilities:response', requestId, capabilities: { deploy: true } };
  const send = (overrides: MessageEventInit = {}) => events.dispatchEvent(
    new MessageEvent('message', { origin: dashboard, source: parent, data, ...overrides }),
  );
  return { parent, changed, data, send };
}

describe('runtime integration configuration', () => {
  it('defaults to standalone and rejects malformed RHOAI trust configuration', () => {
    expect(readIntegrationConfig({})).toEqual({ mode: 'standalone' });
    expect(readIntegrationConfig({ CONFIGIQ_MODE: 'rhoai', CONFIGIQ_RHOAI_ORIGIN: dashboard }))
      .toEqual({ mode: 'rhoai', dashboardOrigin: dashboard });
    for (const value of [undefined, '*', 'null', 'http://dashboard.example.com', `${dashboard}/`,
      `${dashboard}/path`, `${dashboard}?x=1`, 'https://user:password@dashboard.example.com']) {
      expect(() => readIntegrationConfig({ CONFIGIQ_MODE: 'rhoai', CONFIGIQ_RHOAI_ORIGIN: value })).toThrow();
    }
    expect(() => readIntegrationConfig({ CONFIGIQ_MODE: 'auto' })).toThrow();
  });

  it('reads mode at request time and never caches or returns invalid config', async () => {
    vi.stubEnv('CONFIGIQ_MODE', 'standalone');
    expect(await (await GET()).json()).toEqual({ mode: 'standalone' });
    vi.stubEnv('CONFIGIQ_MODE', 'rhoai');
    vi.stubEnv('CONFIGIQ_RHOAI_ORIGIN', dashboard);
    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ mode: 'rhoai', dashboardOrigin: dashboard });
    vi.stubEnv('CONFIGIQ_RHOAI_ORIGIN', 'https://user:secret@example.com');
    const invalid = await GET();
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).not.toContain('secret');
  });
});

describe('child capability handshake', () => {
  it('requires the exact origin, parent window, schema and outstanding nonce', () => {
    const { parent, changed, data, send } = client();
    expect(vi.mocked(parent.postMessage).mock.calls[0][1]).toBe(dashboard);
    send({ origin: configiq });
    send({ source: window });
    send({ data: { ...data, requestId: crypto.randomUUID() } });
    send({ data: { ...data, capabilities: { deploy: 'true' } } });
    send({ data: { ...data, token: 'not-accepted' } });
    expect(changed).not.toHaveBeenCalled();
    send();
    expect(changed).toHaveBeenLastCalledWith({ deploy: true });
    send({ data: { ...data, capabilities: { deploy: false } } });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('withdraws controls when the adapter stops responding and rejects late replies', () => {
    vi.useFakeTimers();
    const { changed, send } = client();
    send();
    vi.advanceTimersByTime(CAPABILITY_REFRESH_MS + CAPABILITY_TIMEOUT_MS);
    expect(changed).toHaveBeenLastCalledWith(null);
    send();
    expect(changed).toHaveBeenLastCalledWith(null);
  });

  it('never connects when opened top-level and cleans up listeners/timers', () => {
    const changed = vi.fn();
    const top = { postMessage: vi.fn() } as unknown as Window;
    Object.assign(top, { parent: top });
    connectRhoai(dashboard, changed, top)();
    expect(top.postMessage).not.toHaveBeenCalled();
    vi.useFakeTimers();
    const clientState = client();
    cleanups.pop()?.();
    clientState.send();
    vi.advanceTimersByTime(60_000);
    expect(clientState.changed).not.toHaveBeenCalled();
    expect(clientState.parent.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe('parent adapter', () => {
  it('executes deployment requests only from the configured iframe and origin', async () => {
    const events = new EventTarget();
    const child = { postMessage: vi.fn() } as unknown as Window;
    const execute = vi.fn().mockResolvedValue({ projects: ['models'] });
    cleanups.push(attachConfigiqAdapter({
      frame: { contentWindow: child } as HTMLIFrameElement,
      configiqOrigin: configiq, getCapabilities: async () => ({ deploy: true }),
      execute, hostWindow: events as unknown as Window,
    }));
    const data = {
      channel: CHANNEL, type: 'deployment:request', requestId: crypto.randomUUID(),
      operation: { action: 'projects' },
    };
    const send = (origin: string, source: Window, payload: unknown = data) => events.dispatchEvent(
      new MessageEvent('message', { origin, source, data: payload }),
    );
    send(dashboard, child);
    send(configiq, window);
    send(configiq, child, { ...data, operation: { action: 'delete' } });
    expect(execute).not.toHaveBeenCalled();
    send(configiq, child);
    await Promise.resolve();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ action: 'projects' });
    expect(child.postMessage).toHaveBeenCalledWith({
      channel: CHANNEL, type: 'deployment:response', requestId: data.requestId,
      result: { projects: ['models'] },
    }, configiq);
  });
  it('accepts a review only for an object it can address', async () => {
    const events = new EventTarget();
    const child = { postMessage: vi.fn() } as unknown as Window;
    const execute = vi.fn().mockImplementation(async (operation: unknown) => operation);
    cleanups.push(attachConfigiqAdapter({
      frame: { contentWindow: child } as HTMLIFrameElement,
      configiqOrigin: configiq, getCapabilities: async () => ({ deploy: true }),
      execute, hostWindow: events as unknown as Window,
    }));
    const manifest = {
      apiVersion: 'serving.kserve.io/v1alpha2', kind: 'LLMInferenceService',
      metadata: { name: 'served', namespace: 'models' }, spec: { replicas: 1 },
    };
    const send = (operation: unknown) => {
      const requestId = crypto.randomUUID();
      events.dispatchEvent(new MessageEvent('message', {
        origin: configiq, source: child,
        data: { channel: CHANNEL, type: 'deployment:request', requestId, operation },
      }));
      return requestId;
    };
    send({ action: 'review', manifest: { ...manifest, metadata: { name: 'served' } } });
    send({ action: 'review', manifest: { ...manifest, kind: '' } });
    send({ action: 'review', manifest, extra: true });
    await Promise.resolve();
    expect(execute).not.toHaveBeenCalled();
    send({ action: 'review', manifest });
    await Promise.resolve();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ action: 'review', manifest });
  });

  it('checks the configured iframe and origin before consulting permissions', async () => {    const events = new EventTarget();
    const child = { postMessage: vi.fn() } as unknown as Window;
    const getCapabilities = vi.fn().mockResolvedValue({ deploy: true });
    cleanups.push(attachConfigiqAdapter({
      frame: { contentWindow: child } as HTMLIFrameElement,
      configiqOrigin: configiq, getCapabilities, hostWindow: events as unknown as Window,
    }));
    const request = { channel: CHANNEL, type: 'capabilities:request', requestId: crypto.randomUUID() };
    const send = (origin: string, source: Window) => events.dispatchEvent(
      new MessageEvent('message', { origin, source, data: request }),
    );
    send(dashboard, child);
    send(configiq, window);
    expect(getCapabilities).not.toHaveBeenCalled();
    send(configiq, child);
    await Promise.resolve();
    expect(child.postMessage).toHaveBeenLastCalledWith({
      channel: CHANNEL, type: 'capabilities:response', requestId: request.requestId,
      capabilities: { deploy: true },
    }, configiq);
    getCapabilities.mockRejectedValueOnce(new Error('Access review unavailable'));
    send(configiq, child);
    await Promise.resolve();
    expect(child.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      capabilities: { deploy: false },
    }), configiq);
  });
});
