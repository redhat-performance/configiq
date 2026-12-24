// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { connectDashboard, requestRecipes, RecipesRequestError } from './bridge';
import { attachConfigiqAdapter, type RecipesHandler } from '../../plugin/src/adapter';
import { RecipesFailure } from '../../plugin/src/recipes';
import { CHANNEL } from '../../shared/embed-protocol/protocol';

const dashboard = 'https://dashboard.example.com';
const other = 'https://other-dashboard.example.com';
const configiq = 'https://configiq.example.com';
const revision = `sha256:${'1'.repeat(64)}`;
const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  vi.useRealTimers();
});

const offer = {
  match: { available: true, reason: null },
  liveReview: { available: false, reason: 'No inventory namespace is configured.' },
  deployableTargets: [{ platform: 'rhoai', version: '3.6' }],
};
const selection = { model: 'chat', project: 'team', nodeType: 'h200-8', placement: '', revision };

describe('the console side', () => {
  function attach(recipes?: RecipesHandler) {
    const events = new EventTarget();
    const child = { postMessage: vi.fn() } as unknown as Window;
    cleanups.push(attachConfigiqAdapter({
      frame: { contentWindow: child } as HTMLIFrameElement,
      configiqOrigin: configiq,
      getCapabilities: async () => ({ deploy: true }),
      recipes,
      hostWindow: events as unknown as Window,
    }));
    const send = (origin: string, source: Window, data: unknown) => events.dispatchEvent(
      new MessageEvent('message', { origin, source, data }),
    );
    const sent = () => vi.mocked(child.postMessage).mock.calls.map(([message]) => message as { type: string });
    return { child, send, sent };
  }
  const request = (operation: unknown) => ({
    channel: CHANNEL, type: 'recipes:request', requestId: crypto.randomUUID(), operation,
  });
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  it('runs a recipes request only from the configured frame and origin', async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const { child, send } = attach({ offer: async () => offer, execute });
    const message = request({ action: 'match', selection });

    send(dashboard, child, message);
    send(configiq, window, message);
    send(configiq, child, request({ action: 'match', selection: { ...selection, revision: 'latest' } }));
    send(configiq, child, request({ action: 'match', selection, catalog: {} }));
    await flush();
    expect(execute).not.toHaveBeenCalled();

    send(configiq, child, message);
    await flush();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ action: 'match', selection });
    expect(child.postMessage).toHaveBeenCalledWith(
      { channel: CHANNEL, type: 'recipes:response', requestId: message.requestId, result: [] },
      configiq,
    );
  });

  it('answers with the relay\'s coded failure, and never with an unexpected error\'s text', async () => {
    const failures = [
      new RecipesFailure('blocked', 'No.', ['The binding changed.']),
      new Error('connect ECONNREFUSED 10.0.0.7:8080 with a secret path'),
    ];
    const execute = vi.fn()
      .mockRejectedValueOnce(failures[0])
      .mockRejectedValueOnce(failures[1]);
    const { child, send } = attach({ offer: async () => offer, execute });

    send(configiq, child, request({ action: 'options' }));
    send(configiq, child, request({ action: 'options' }));
    await flush();

    const replies = vi.mocked(child.postMessage).mock.calls.map(([message]) => message as { error: unknown });
    expect(replies[0].error).toEqual({ code: 'blocked', message: 'No.', reasons: ['The binding changed.'] });
    expect(replies[1].error).toEqual({ code: 'recipes_unavailable', message: 'The recipes request failed.' });
    expect(JSON.stringify(replies)).not.toContain('10.0.0.7');
  });

  it('says so, in a coded reply, when this console has no recipes service', async () => {
    const { child, send } = attach();
    const message = request({ action: 'options' });

    send(configiq, child, message);
    await flush();

    expect(child.postMessage).toHaveBeenCalledWith({
      channel: CHANNEL, type: 'recipes:response', requestId: message.requestId,
      error: { code: 'recipes_unavailable', message: 'This console has no recipes service.' },
    }, configiq);
  });

  describe('the offer', () => {
    const handshake = (send: ReturnType<typeof attach>['send'], child: Window) => send(configiq, child, {
      channel: CHANNEL, type: 'capabilities:request', requestId: crypto.randomUUID(),
    });

    it('comes after the capability reply and its companions, never inside it', async () => {
      const { child, send, sent } = attach({ offer: async () => offer, execute: vi.fn() });

      handshake(send, child);
      await flush();

      expect(sent().map(message => message.type)).toEqual([
        'capabilities:response', 'navigation:offer', 'plugin:identity', 'recipes:offer',
      ]);
      expect(sent()[0]).toMatchObject({ capabilities: { deploy: true } });
      expect(Object.keys((sent()[0] as unknown as { capabilities: object }).capabilities)).toEqual(['deploy']);
      expect(sent()[3]).toEqual({ channel: CHANNEL, type: 'recipes:offer', capabilities: offer });
    });

    it('is not sent when there is nothing to offer, so the page shows no control', async () => {
      for (const handler of [
        { offer: async () => null, execute: vi.fn() },
        { offer: async () => { throw new Error('down'); }, execute: vi.fn() },
      ]) {
        const { child, send, sent } = attach(handler);
        handshake(send, child);
        await flush();
        expect(sent().map(message => message.type)).toEqual([
          'capabilities:response', 'navigation:offer', 'plugin:identity',
        ]);
      }
      const { child, send, sent } = attach();
      handshake(send, child);
      await flush();
      expect(sent().some(message => message.type === 'recipes:offer')).toBe(false);
    });

    it('is withdrawn, once, when the console can no longer offer, and never when it never did', async () => {
      const answers: (typeof offer | null)[] = [offer, null, null];
      const { child, send, sent } = attach({ offer: async () => answers.shift() ?? null, execute: vi.fn() });
      const offers = () => sent().filter(message => message.type === 'recipes:offer') as unknown as { capabilities: unknown }[];

      handshake(send, child);
      await flush();
      expect(offers().map(message => message.capabilities)).toEqual([offer]);

      handshake(send, child);
      await flush();
      // Silence would leave the page holding an offer that is no longer true.
      expect(offers().map(message => message.capabilities)).toEqual([offer, null]);

      handshake(send, child);
      await flush();
      expect(offers()).toHaveLength(2);

      const never = attach({ offer: async () => null, execute: vi.fn() });
      handshake(never.send, never.child);
      await flush();
      expect(never.sent().some(message => message.type === 'recipes:offer')).toBe(false);
    });

    it('does not hold up the handshake while the service is slow', async () => {
      let answer: (value: typeof offer) => void = () => {};
      const { child, send, sent } = attach({
        offer: () => new Promise(resolve => { answer = resolve; }), execute: vi.fn(),
      });

      handshake(send, child);
      await flush();
      expect(sent().map(message => message.type)).toEqual([
        'capabilities:response', 'navigation:offer', 'plugin:identity',
      ]);
      answer(offer);
      await flush();
      expect(sent().at(-1)?.type).toBe('recipes:offer');
    });
  });
});

describe('the site side', () => {
  function client(origins = [dashboard, other]) {
    const parent = { postMessage: vi.fn() } as unknown as Window;
    const events = new EventTarget();
    const child = Object.assign(events, { parent }) as unknown as Window;
    const changed = vi.fn();
    cleanups.push(connectDashboard(origins, changed, child));
    const requestId = vi.mocked(parent.postMessage).mock.calls[0][0].requestId as string;
    const reply = { channel: CHANNEL, type: 'capabilities:response', requestId, capabilities: { deploy: true } };
    const from = (data: unknown, overrides: MessageEventInit = {}) => events.dispatchEvent(
      new MessageEvent('message', { origin: dashboard, source: parent, data, ...overrides }),
    );
    return { changed, from, reply };
  }
  const offered = { channel: CHANNEL, type: 'recipes:offer', capabilities: offer };

  it('takes the offer only from the dashboard that pinned the session', () => {
    const { changed, from, reply } = client();

    // An offer is not a handshake: it opens nothing by itself.
    from(offered);
    expect(changed).not.toHaveBeenCalled();
    from(reply);
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true } });

    from(offered, { source: window });
    from(offered, { origin: other });
    from({ ...offered, capabilities: { ...offer, namespace: 'x' } });
    from({ ...offered, capabilities: { ...offer, match: { available: 'yes' } } });
    expect(changed).toHaveBeenCalledTimes(1);

    from(offered);
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, recipes: offer },
    });
  });

  it('drops the offer when the console withdraws it, and keeps the session', () => {
    const { changed, from, reply } = client();
    from(reply);
    from(offered);
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true, recipes: offer } });

    from({ channel: CHANNEL, type: 'recipes:offer', capabilities: null });
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true } });
    // A withdrawal is as much the pinned dashboard's to make as an offer.
    from(offered);
    from({ channel: CHANNEL, type: 'recipes:offer', capabilities: null }, { origin: other });
    expect(changed).toHaveBeenLastCalledWith({ origin: dashboard, capabilities: { deploy: true, recipes: offer } });
  });

  it('forgets the offer with the session that earned it', () => {
    vi.useFakeTimers();
    const { changed, from, reply } = client();
    from(reply);
    from(offered);
    expect(changed).toHaveBeenLastCalledWith({
      origin: dashboard, capabilities: { deploy: true, recipes: offer },
    });

    vi.advanceTimersByTime(20_000);
    expect(changed).toHaveBeenLastCalledWith(null);
  });

  describe('a request', () => {
    function framed() {
      const parent = { postMessage: vi.fn() } as unknown as Window;
      const events = new EventTarget();
      const host = Object.assign(events, { parent }) as unknown as Window;
      const reply = (data: unknown, overrides: MessageEventInit = {}) => events.dispatchEvent(
        new MessageEvent('message', { origin: dashboard, source: parent, data, ...overrides }),
      );
      const sentId = () => vi.mocked(parent.postMessage).mock.calls.at(-1)![0].requestId as string;
      return { parent, host, reply, sentId };
    }

    it('goes to the pinned origin and resolves with the relay\'s result', async () => {
      const { parent, host, reply, sentId } = framed();
      const promise = requestRecipes(dashboard, { action: 'options' }, host);

      expect(parent.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ channel: CHANNEL, type: 'recipes:request', operation: { action: 'options' } }),
        dashboard,
      );
      reply({ channel: CHANNEL, type: 'recipes:response', requestId: sentId(), result: { models: [] } });
      await expect(promise).resolves.toEqual({ models: [] });
    });

    it('ignores an answer from another origin, another window or another request', async () => {
      const { host, reply, sentId } = framed();
      const promise = requestRecipes(dashboard, { action: 'options' }, host);
      const answer = { channel: CHANNEL, type: 'recipes:response', requestId: sentId(), result: 1 };

      reply(answer, { origin: other });
      reply(answer, { source: window });
      reply({ ...answer, requestId: crypto.randomUUID() });
      reply({ ...answer, extra: true });
      reply({ ...answer, result: 2 });
      await expect(promise).resolves.toBe(2);
    });

    it('rejects with the coded error so the page can act on it', async () => {
      const { host, reply, sentId } = framed();
      const promise = requestRecipes(dashboard, { action: 'options' }, host);
      reply({
        channel: CHANNEL, type: 'recipes:response', requestId: sentId(),
        error: { code: 'snapshot_changed', message: 'Hardware or recipe data changed.' },
      });

      const error = await promise.catch((caught: unknown) => caught) as RecipesRequestError;
      expect(error).toBeInstanceOf(RecipesRequestError);
      expect(error.code).toBe('snapshot_changed');
    });

    it('gives up when the console never answers', async () => {
      vi.useFakeTimers();
      const { host } = framed();
      const promise = requestRecipes(dashboard, { action: 'options' }, host);
      const settled = promise.catch((caught: unknown) => caught) as Promise<RecipesRequestError>;

      await vi.advanceTimersByTimeAsync(91_000);
      expect((await settled).code).toBe('recipes_unavailable');
    });

    it('sends nothing from a page that is not framed, or to an origin that is not exact', async () => {
      const events = new EventTarget();
      const top = Object.assign(events, { postMessage: vi.fn() }) as unknown as Window;
      Object.assign(top, { parent: top });

      await expect(requestRecipes(dashboard, { action: 'options' }, top)).rejects.toThrow('unavailable');
      expect(() => requestRecipes('https://dashboard.example.com/x', { action: 'options' }, top)).toThrow();
      expect(top.postMessage).not.toHaveBeenCalled();
    });
  });
});
