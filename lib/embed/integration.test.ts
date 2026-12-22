// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/integration/route';
import { readEmbedConfig } from './config';
import { connectDashboard, requestNavigation, CAPABILITY_REFRESH_MS, CAPABILITY_TIMEOUT_MS } from './bridge';
import { attachConfigiqAdapter } from '../../plugin/src/adapter';
import { PLUGIN_VERSION } from '../../plugin/src/version';
import { CHANNEL } from '../../shared/embed-protocol/protocol';

const dashboard = 'https://dashboard.example.com';
const secondDashboard = 'https://other-dashboard.example.com';
const configiq = 'https://configiq.example.com';
const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function client(origins: string[] = [dashboard]) {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const events = new EventTarget();
  const child = Object.assign(events, { parent }) as unknown as Window;
  const changed = vi.fn();
  cleanups.push(connectDashboard(origins, changed, child));
  const requestId = vi.mocked(parent.postMessage).mock.calls[0][0].requestId as string;
  const data = {
    channel: CHANNEL, type: 'capabilities:response', requestId, capabilities: { deploy: true },
  };
  const send = (overrides: MessageEventInit = {}) => events.dispatchEvent(
    new MessageEvent('message', { origin: dashboard, source: parent, data, ...overrides }),
  );
  return { events, parent, changed, data, send };
}

describe('runtime embed configuration', () => {
  it('is standalone until an allow-list is configured', () => {
    expect(readEmbedConfig({})).toEqual({ mode: 'standalone' });
    expect(readEmbedConfig({ CONFIGIQ_EMBED_ORIGINS: '   ' })).toEqual({ mode: 'standalone' });
    expect(readEmbedConfig({ CONFIGIQ_EMBED_ORIGINS: `${dashboard}, ${secondDashboard}` }))
      .toEqual({ mode: 'embedded', dashboardOrigins: [dashboard, secondDashboard] });
  });

  it('refuses a malformed allow-list instead of quietly shrinking it', () => {
    for (const value of [
      '*', 'null', 'http://dashboard.example.com', `${dashboard}/`, `${dashboard}/path`,
      `${dashboard}?x=1`, 'https://user:password@dashboard.example.com',
      `${dashboard},${dashboard}`,
      // One more origin than the schema allows.
      Array.from({ length: 17 }, (_, index) => `https://d${index}.example.com`).join(','),
    ]) {
      expect(() => readEmbedConfig({ CONFIGIQ_EMBED_ORIGINS: value })).toThrow();
    }
  });

  it('reads configuration at request time and never caches or returns invalid config', async () => {
    vi.stubEnv('CONFIGIQ_EMBED_ORIGINS', '');
    expect(await (await GET()).json()).toEqual({ mode: 'standalone' });
    vi.stubEnv('CONFIGIQ_EMBED_ORIGINS', dashboard);
    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ mode: 'embedded', dashboardOrigins: [dashboard] });
    vi.stubEnv('CONFIGIQ_EMBED_ORIGINS', 'https://user:secret@example.com');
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
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true },
    });
    send({ data: { ...data, capabilities: { deploy: false } } });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('asks every allowed dashboard with one nonce so the framer identifies itself', () => {
    const { parent } = client([dashboard, secondDashboard]);
    const calls = vi.mocked(parent.postMessage).mock.calls;
    expect(calls.map(([, origin]) => origin)).toEqual([dashboard, secondDashboard]);
    expect(new Set(calls.map(([message]) => message.requestId)).size).toBe(1);
  });

  it('will not be driven by a second dashboard once pinned', () => {
    const events = new EventTarget();
    const parent = { postMessage: vi.fn() } as unknown as Window;
    const child = Object.assign(events, { parent }) as unknown as Window;
    const changed = vi.fn();
    cleanups.push(connectDashboard([dashboard, secondDashboard], changed, child));
    const requestId = vi.mocked(parent.postMessage).mock.calls[0][0].requestId as string;
    const reply = {
      channel: CHANNEL, type: 'capabilities:response', requestId, capabilities: { deploy: true },
    };
    const send = (origin: string) => events.dispatchEvent(
      new MessageEvent('message', { origin, source: parent, data: reply }),
    );
    send(secondDashboard);
    expect(changed).toHaveBeenLastCalledWith({
      origin: secondDashboard, capabilities: { deploy: true },
    });
    // A replayed answer from the other allowed origin cannot take the page over.
    send(dashboard);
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

  it("takes the console's navigation offer only from the dashboard that pinned it", () => {
    const { events, parent, changed, data, send } = client([dashboard, secondDashboard]);
    const offer = { channel: CHANNEL, type: 'navigation:offer', paths: ['/', '/docs'] };
    const offerFrom = (overrides: MessageEventInit = {}) => events.dispatchEvent(
      new MessageEvent('message', { origin: dashboard, source: parent, data: offer, ...overrides }),
    );
    // An offer is not a handshake: it identifies no framer, so it cannot pin one
    // or open deployment controls by itself.
    offerFrom();
    expect(changed).not.toHaveBeenCalled();
    send();
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true } });
    // Only the pinned dashboard can add to what the page already agreed to.
    offerFrom({ source: window });
    offerFrom({ origin: secondDashboard });
    offerFrom({ data: { ...offer, paths: ['https://example.com'] } });
    offerFrom({ data: { ...data } });
    expect(changed).toHaveBeenCalledTimes(1);
    offerFrom();
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, paths: ['/', '/docs'] },
    });
    // A later offer replaces the list rather than accumulating it.
    offerFrom({ data: { ...offer, paths: [] } });
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, paths: [] },
    });
  });

  it('drops the offered navigation with the session that earned it', () => {
    vi.useFakeTimers();
    const { events, parent, changed, send } = client();
    const offer = { channel: CHANNEL, type: 'navigation:offer', paths: ['/', '/docs'] };
    send();
    events.dispatchEvent(new MessageEvent('message', {
      origin: dashboard, source: parent, data: offer,
    }));
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, paths: ['/', '/docs'] },
    });
    // The dashboard goes quiet: its session and its offer go together, so the
    // next answer cannot arrive with paths the console never re-offered.
    vi.advanceTimersByTime(CAPABILITY_REFRESH_MS); // the refresh that goes unanswered
    vi.advanceTimersByTime(CAPABILITY_TIMEOUT_MS);
    expect(changed).toHaveBeenLastCalledWith(null);
    vi.advanceTimersByTime(CAPABILITY_REFRESH_MS - 1000); // the next refresh, answered
    const reply = vi.mocked(parent.postMessage).mock.calls.at(-1)![0] as { requestId: string };
    events.dispatchEvent(new MessageEvent('message', {
      origin: dashboard,
      source: parent,
      data: {
        channel: CHANNEL, type: 'capabilities:response', requestId: reply.requestId,
        capabilities: { deploy: true },
      },
    }));
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true },
    });
  });

  it("takes the bundle identity only from the dashboard that pinned it", () => {
    const { events, parent, changed, data, send } = client([dashboard, secondDashboard]);
    const identity = { channel: CHANNEL, type: 'plugin:identity', version: '0.3.0' };
    const identityFrom = (overrides: MessageEventInit = {}) => events.dispatchEvent(
      new MessageEvent('message', { origin: dashboard, source: parent, data: identity, ...overrides }),
    );
    // Identity identifies no framer: it cannot pin one or open a session.
    identityFrom();
    expect(changed).not.toHaveBeenCalled();
    send();
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true } });
    // Only the pinned dashboard can add to what the page already agreed to.
    identityFrom({ source: window });
    identityFrom({ origin: secondDashboard });
    identityFrom({ data: { ...identity, version: '0.3.0 extra' } });
    identityFrom({ data: { ...data } });
    expect(changed).toHaveBeenCalledTimes(1);
    identityFrom();
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, pluginVersion: '0.3.0' },
    });
  });

  it('drops the bundle identity with the session that earned it', () => {
    vi.useFakeTimers();
    const { events, parent, changed, send } = client();
    const identity = { channel: CHANNEL, type: 'plugin:identity', version: '0.3.0' };
    send();
    events.dispatchEvent(new MessageEvent('message', {
      origin: dashboard, source: parent, data: identity,
    }));
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, pluginVersion: '0.3.0' },
    });
    // The dashboard goes quiet: the version belonged to that session, so the
    // next answered probe must not carry it as if the console had said it again.
    vi.advanceTimersByTime(CAPABILITY_REFRESH_MS);
    vi.advanceTimersByTime(CAPABILITY_TIMEOUT_MS);
    expect(changed).toHaveBeenLastCalledWith(null);
    vi.advanceTimersByTime(CAPABILITY_REFRESH_MS - 1000);
    const reply = vi.mocked(parent.postMessage).mock.calls.at(-1)![0] as { requestId: string };
    events.dispatchEvent(new MessageEvent('message', {
      origin: dashboard,
      source: parent,
      data: {
        channel: CHANNEL, type: 'capabilities:response', requestId: reply.requestId,
        capabilities: { deploy: true },
      },
    }));
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true },
    });
  });

  it('never connects when opened top-level and cleans up listeners/timers', () => {
    const changed = vi.fn();
    const top = { postMessage: vi.fn() } as unknown as Window;
    Object.assign(top, { parent: top });
    connectDashboard([dashboard], changed, top)();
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

  it('checks the configured iframe and origin before consulting permissions', async () => {
    const events = new EventTarget();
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
    expect(child.postMessage).toHaveBeenCalledWith({
      channel: CHANNEL, type: 'capabilities:response', requestId: request.requestId,
      capabilities: { deploy: true },
    }, configiq);
    // The reply keeps the shape every deployed site validates; the entries are
    // offered in a separate message a page that predates it ignores.
    expect(child.postMessage).toHaveBeenCalledWith({
      channel: CHANNEL, type: 'navigation:offer', paths: [],
    }, configiq);
    expect(child.postMessage).toHaveBeenLastCalledWith({
      channel: CHANNEL, type: 'plugin:identity', version: PLUGIN_VERSION,
    }, configiq);
    getCapabilities.mockRejectedValueOnce(new Error('Access review unavailable'));
    send(configiq, child);
    await Promise.resolve();
    expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      capabilities: expect.objectContaining({ deploy: false }),
    }), configiq);
  });
});

describe('framed navigation', () => {
  /** The adapter over a frame, with the entries a console would advertise. */
  function framed(entries: readonly string[] = ['/', '/predict']) {
    const events = new EventTarget();
    const child = { postMessage: vi.fn() } as unknown as Window;
    const onNavigate = vi.fn();
    cleanups.push(attachConfigiqAdapter({
      frame: { contentWindow: child } as HTMLIFrameElement,
      configiqOrigin: configiq, getCapabilities: async () => ({ deploy: true }),
      entries, onNavigate, hostWindow: events as unknown as Window,
    }));
    const send = (message: unknown, source: Window = child, origin = configiq) => events.dispatchEvent(
      new MessageEvent('message', { origin, source, data: message }),
    );
    const navigate = (path: unknown) => send({
      channel: CHANNEL, type: 'navigate:request', path,
    });
    return { child, onNavigate, send, navigate };
  }

  it('advertises its entries, then moves only to one of them from its own frame', () => {
    const { child, onNavigate, send, navigate } = framed();
    const request = { channel: CHANNEL, type: 'capabilities:request', requestId: crypto.randomUUID() };
    send(request);
    return Promise.resolve().then(() => {
      expect(child.postMessage).toHaveBeenCalledWith({
        channel: CHANNEL, type: 'capabilities:response', requestId: request.requestId,
        capabilities: { deploy: true },
      }, configiq);
      expect(child.postMessage).toHaveBeenCalledWith({
        channel: CHANNEL, type: 'navigation:offer', paths: ['/', '/predict'],
      }, configiq);
      expect(child.postMessage).toHaveBeenLastCalledWith({
        channel: CHANNEL, type: 'plugin:identity', version: PLUGIN_VERSION,
      }, configiq);
      navigate('/predict');
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith('/predict');
      // Not an entry: a stale page alongside a newer console, or a guess.
      navigate('/settings');
      navigate('https://example.com');
      navigate('/predict#done');
      // Right shape, wrong frame or wrong origin.
      send({ channel: CHANNEL, type: 'navigate:request', path: '/predict' }, window);
      send({ channel: CHANNEL, type: 'navigate:request', path: '/predict' }, child, dashboard);
      expect(onNavigate).toHaveBeenCalledTimes(1);
    });
  });

  it('sends nothing from a page that is not framed or names another origin', () => {
    const top = { postMessage: vi.fn() } as unknown as Window;
    Object.assign(top, { parent: top });
    expect(requestNavigation(dashboard, '/predict', top, top)).toBe(false);
    const parent = { postMessage: vi.fn() } as unknown as Window;
    const child = { postMessage: vi.fn() } as unknown as Window;
    for (const path of ['https://example.com', '//example.com', '/../settings', '/docs#x']) {
      expect(requestNavigation(dashboard, path, child, parent)).toBe(false);
    }
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(requestNavigation(dashboard, '/predict', child, parent)).toBe(true);
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: CHANNEL, type: 'navigate:request', path: '/predict',
    }, dashboard);
  });
});
