import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { recipesErrorSchema } from '../../shared/embed-protocol/recipes';

import { RecipesFailure, createRecipesRelay, recipesServiceFrom } from './recipes';

const fixture = <T = Record<string, unknown>>(name: string): T => JSON.parse(
  readFileSync(join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8'),
) as T;

const service = { namespace: 'configiq', service: 'configiq-plugin-recipes' };
const base = '/api/k8s/api/v1/namespaces/configiq/services/configiq-plugin-recipes:8080/proxy';
const selection = {
  model: 'chat', project: 'team', nodeType: 'h200-8', placement: '',
  revision: fixture<{ revision: string }>('options').revision,
};
const edits = { name: 'chat-prod', uri: 'pvc://weights/chat', displayName: 'Chat', description: '' };

type Reply = { status?: number; body?: unknown; throws?: boolean; raw?: string };

/** A fetch that answers by path, and remembers what it was asked. */
function backend(routes: Record<string, Reply | (() => Reply)>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchStub = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const route = routes[url.replace(base, '')] ?? { status: 404, body: { kind: 'Status' } };
    const reply = typeof route === 'function' ? route() : route;
    if (reply.throws) throw new TypeError('network down');
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
  });
  return { calls, fetch: fetchStub as unknown as typeof fetch };
}

const failure = async (promise: Promise<unknown>) => promise.then(
  () => { throw new Error('expected a RecipesFailure'); },
  (error: unknown) => error as RecipesFailure,
);

afterEach(() => { vi.useRealTimers(); });

describe('the recipes block of site.json', () => {
  it('is read when it names a namespace and a service', () => {
    expect(recipesServiceFrom(service)).toEqual(service);
  });

  it('is ignored when it is missing or cannot be trusted, never fatal', () => {
    for (const value of [undefined, null, 'x', {}, { namespace: 'a' }, { namespace: 'Bad', service: 's' },
      { namespace: 'a', service: 's/../x' }, { namespace: 'a', service: 'b'.repeat(64) }]) {
      expect(recipesServiceFrom(value)).toBeNull();
    }
  });
});

describe('what the console offers the site', () => {
  it('is what the service says it can do, read as the signed-in user, and nothing more', async () => {
    const { fetch, calls } = backend({ '/capabilities': { body: fixture('capabilities') } });
    const offer = await createRecipesRelay(service, fetch).offer();

    expect(offer).toEqual({
      match: { available: true, reason: null },
      liveReview: { available: true, reason: null },
      deployableTargets: [{ platform: 'rhoai', version: '3.6' }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${base}/capabilities`);
    expect(calls[0].init.credentials).toBe('same-origin');
    // The relay holds no credential: the user's own session is what authorizes the call.
    expect(JSON.stringify(calls[0].init.headers)).not.toMatch(/authorization|token/i);
  });

  it('reads a service that has grown a field the console does not know', async () => {
    const capabilities = fixture<{ match: object }>('capabilities');
    const { fetch } = backend({
      '/capabilities': { body: { ...capabilities, match: { ...capabilities.match, reasonCode: 'ok' } } },
    });

    expect(await createRecipesRelay(service, fetch).offer()).toEqual({
      match: { available: true, reason: null },
      liveReview: { available: true, reason: null },
      deployableTargets: [{ platform: 'rhoai', version: '3.6' }],
    });
  });

  it('is nothing when there is no service, so the site shows no control', async () => {
    const { fetch, calls } = backend({});
    const relay = createRecipesRelay(null, fetch);

    expect(relay.configured).toBe(false);
    expect(await relay.offer()).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('is nothing when the service cannot match, even though it answered', async () => {
    const capabilities = { ...fixture('capabilities'), match: { available: false, reason: 'No snapshot.' } };
    const { fetch } = backend({ '/capabilities': { body: capabilities } });

    expect(await createRecipesRelay(service, fetch).offer()).toBeNull();
  });

  it.each([
    ['the user may not call the service', { status: 403, body: { kind: 'Status', message: 'forbidden' } }],
    ['the service is not there', { status: 404 }],
    ['the service is down', { status: 503 }],
    ['the network fails', { throws: true }],
    ['the answer is not JSON', { raw: '<html>' }],
    ['the answer is not what the service returns', { body: { match: 'yes' } }],
  ] as [string, Reply][])('is nothing when %s', async (_, reply) => {
    const { fetch } = backend({ '/capabilities': reply });
    expect(await createRecipesRelay(service, fetch).offer()).toBeNull();
  });

  it('is reused for a short while, and a failure is not remembered', async () => {
    vi.useFakeTimers();
    let ok = false;
    const { fetch, calls } = backend({
      '/capabilities': () => (ok ? { body: fixture('capabilities') } : { status: 503 }),
    });
    const relay = createRecipesRelay(service, fetch);

    expect(await relay.offer()).toBeNull();
    ok = true;
    expect(await relay.offer()).not.toBeNull();
    expect(await relay.offer()).not.toBeNull();
    expect(calls).toHaveLength(2);
    vi.advanceTimersByTime(31_000);
    await relay.offer();
    expect(calls).toHaveLength(3);
  });
});

describe('browsing and matching', () => {
  it('reads the options with the releases the reader asked to include', async () => {
    const { fetch, calls } = backend({
      '/recipes/options?include=older&include=newer': { body: fixture('options') },
      '/recipes/options': { body: fixture('options') },
    });
    const relay = createRecipesRelay(service, fetch);

    await relay.execute({ action: 'options', include: ['older', 'newer'] });
    await relay.execute({ action: 'options' });

    expect(calls.map(call => call.url.replace(base, ''))).toEqual([
      '/recipes/options?include=older&include=newer', '/recipes/options',
    ]);
    expect(calls.every(call => call.init.method === 'GET')).toBe(true);
  });

  it('sends the selection and returns the recipes the service matched', async () => {
    const { fetch, calls } = backend({ '/recipes/match?include=older': { body: fixture('match') } });
    const result = await createRecipesRelay(service, fetch).execute({
      action: 'match', selection, include: ['older'],
    }) as { deployable: boolean }[];

    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body as string)).toEqual(selection);
    expect(result.some(recipe => recipe.deployable)).toBe(true);
  });

  it('refuses an operation it does not define before spending a request', async () => {
    const { fetch, calls } = backend({});
    const relay = createRecipesRelay(service, fetch);

    await expect(relay.execute({ action: 'match', selection, catalog: {} })).rejects.toThrow();
    await expect(relay.execute({ action: 'delete' })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('reviewing a recipe', () => {
  const entryId = fixture<{ entryId: string; deployable: boolean }[]>('match').find(row => row.deployable)!.entryId;

  it('forwards the reviewer\'s edits and the digest they saw, and returns the review', async () => {
    const { fetch, calls } = backend({ '/recipes/review': { body: fixture('review-edited') } });
    const review = await createRecipesRelay(service, fetch).execute({
      action: 'review', selection, entryId, edits, expectedReviewDigest: `sha256:${'a'.repeat(64)}`,
    }) as { reviewDigest: string };

    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      ...selection, entryId, edits, expectedReviewDigest: `sha256:${'a'.repeat(64)}`,
    });
    expect(review.reviewDigest).toMatch(/^sha256:/);
  });

  it('refuses a manifest for another project than the one selected', async () => {
    const { fetch } = backend({ '/recipes/review': { body: fixture('review') } });
    const relay = createRecipesRelay(service, fetch);

    const error = await failure(relay.execute({
      action: 'review', selection: { ...selection, project: 'elsewhere' }, entryId,
    }));
    expect(error.code).toBe('invalid_response');
    expect(error.message).toContain('different project');
  });

  it('refuses a review with no project, because there is nowhere to create it', async () => {
    const { fetch } = backend({ '/recipes/review': { body: fixture('review') } });
    const error = await failure(createRecipesRelay(service, fetch).execute({
      action: 'review', selection: { ...selection, project: '' }, entryId,
    }));
    expect(error.code).toBe('invalid_response');
  });

  it('refuses a manifest whose name or model location is not what the reviewer set', async () => {
    const { fetch } = backend({ '/recipes/review': { body: fixture('review') } });
    const relay = createRecipesRelay(service, fetch);

    // The unedited manifest carries the recipe's own name and location.
    const error = await failure(relay.execute({ action: 'review', selection, entryId, edits }));
    expect(error.code).toBe('invalid_response');
    expect(error.message).toContain('changed during review');
  });

  it('does not check names when nothing was edited', async () => {
    const { fetch } = backend({ '/recipes/review': { body: fixture('review') } });
    await expect(createRecipesRelay(service, fetch).execute({ action: 'review', selection, entryId }))
      .resolves.toMatchObject({ source: 'recipe' });
  });

  it('refuses anything that is not the serving resource the dashboard can create', async () => {
    const review = fixture<{ manifest: Record<string, unknown> }>('review');
    const { fetch } = backend({
      '/recipes/review': { body: { ...review, manifest: { ...review.manifest, kind: 'Deployment' } } },
    });
    const error = await failure(createRecipesRelay(service, fetch).execute({ action: 'review', selection, entryId }));
    expect(error.code).toBe('invalid_response');
  });
});

describe('when the service refuses or cannot be reached', () => {
  const run = (reply: Reply, operation: unknown = { action: 'options' }) => {
    const { fetch } = backend({ '/recipes/options': reply, '/recipes/review': reply });
    return failure(createRecipesRelay(service, fetch).execute(operation));
  };

  it('passes the service\'s own code through so the page can act on it', async () => {
    const error = await run({
      status: 409, body: { code: 'snapshot_changed', message: 'Hardware or recipe data changed.' },
    });
    expect(error.toJSON()).toEqual({ code: 'snapshot_changed', message: 'Hardware or recipe data changed.' });
  });

  it('keeps the reasons a live review gave for blocking', async () => {
    const blocked = fixture('error-blocked');
    const entryId = 'e';
    const error = await run({ status: 409, body: blocked }, { action: 'review', selection, entryId });

    expect(error.code).toBe('blocked');
    expect(error.reasons).toEqual(['The approved network binding changed.']);
    expect(error.toJSON().reasons).toEqual(['The approved network binding changed.']);
  });

  it('says denied when the user may not call the service, in the proxy\'s own words or none', async () => {
    expect((await run({ status: 403, body: { kind: 'Status', message: 'forbidden: secret detail' } })).toJSON())
      .toEqual({ code: 'denied', message: 'You do not have access to the recipes service.' });
    expect((await run({ status: 401 })).code).toBe('denied');
  });

  it.each([[404], [502], [503], [504], [500]])('says unavailable for a %i without a coded body', async status => {
    const error = await run({ status, body: { kind: 'Status' } });
    expect(error.code).toBe('recipes_unavailable');
  });

  it('says unavailable when the network fails, and invalid when the answer is unusable', async () => {
    expect((await run({ throws: true })).code).toBe('recipes_unavailable');
    expect((await run({ raw: 'not json' })).code).toBe('invalid_response');
    expect((await run({ body: { cards: 'many' } })).code).toBe('invalid_response');
  });

  it('says unavailable when no service is configured', async () => {
    const error = await failure(createRecipesRelay(null).execute({ action: 'options' }));
    expect(error.code).toBe('recipes_unavailable');
  });

  it('bounds what it reports, so the answer always fits the protocol', async () => {
    const reasons = Array.from({ length: 40 }, (_, index) => `reason ${index} ${'x'.repeat(2100)}`);
    const error = await run(
      { status: 409, body: { code: 'blocked', message: 'm'.repeat(5000), details: { reasons } } },
      { action: 'review', selection, entryId: 'e' },
    );

    expect(error.code).toBe('blocked');
    expect(recipesErrorSchema.safeParse(error.toJSON()).success).toBe(true);
    expect(error.reasons).toHaveLength(32);
    expect(error.reasons![0]).toHaveLength(2048);
  });

  it('keeps short reasons exactly as the service gave them', async () => {
    const blocked = fixture<{ details: { reasons: string[] } }>('error-blocked');
    const error = await run({ status: 409, body: blocked }, { action: 'review', selection, entryId: 'e' });

    expect(error.reasons).toEqual(blocked.details.reasons);
  });

  it('does not repeat a service message that is not a code it knows', async () => {
    const error = await run({ status: 409, body: { code: 'something_new', message: 'x' } });
    expect(error.code).toBe('recipes_unavailable');
  });
});

describe('through the Dashboard\'s proxy, which reports a service\'s refusal with status 200', () => {
  // Observed on a real console: the service answered 409, 422 or 404 and the
  // Dashboard returned its body with status 200. Only the body says it failed.
  const run = (reply: Reply, operation: unknown = { action: 'options' }) => {
    const { fetch } = backend({ '/recipes/options': { status: 200, ...reply }, '/recipes/review': { status: 200, ...reply } });
    return failure(createRecipesRelay(service, fetch).execute(operation));
  };

  it('still passes the service\'s code through', async () => {
    const error = await run({ body: { code: 'snapshot_changed', message: 'Hardware or recipe data changed.' } });
    expect(error.toJSON()).toEqual({ code: 'snapshot_changed', message: 'Hardware or recipe data changed.' });
  });

  it('still carries the reasons a live review gave for blocking', async () => {
    const error = await run(
      { body: fixture('error-blocked') },
      { action: 'review', selection, entryId: 'e' },
    );
    expect(error.code).toBe('blocked');
    expect(error.reasons).toEqual(['The approved network binding changed.']);
  });

  it('reads a Kubernetes refusal in a 200 as a refusal', async () => {
    const forbidden = { kind: 'Status', status: 'Failure', code: 403, reason: 'Forbidden', message: 'secret detail' };
    expect((await run({ body: forbidden })).toJSON())
      .toEqual({ code: 'denied', message: 'You do not have access to the recipes service.' });
    expect((await run({ body: { kind: 'Status', status: 'Failure', code: 503, reason: 'ServiceUnavailable' } })).code)
      .toBe('recipes_unavailable');
  });

  it('reads the service framework\'s own error, such as an unknown route, as unavailable', async () => {
    expect((await run({ body: { detail: 'Not Found' } })).code).toBe('recipes_unavailable');
  });

  it('does not mistake a real answer for a refusal', async () => {
    const { fetch } = backend({
      '/recipes/options': { body: fixture('options') },
      '/capabilities': { body: fixture('capabilities') },
    });
    const relay = createRecipesRelay(service, fetch);
    await expect(relay.execute({ action: 'options' })).resolves.toBeDefined();
    await expect(relay.offer()).resolves.not.toBeNull();
  });
});

describe('load', () => {
  it('runs a few requests at once and refuses the rest, then recovers', async () => {
    const release: (() => void)[] = [];
    const fetchStub = vi.fn(() => new Promise<Response>(resolve => {
      release.push(() => resolve(new Response(JSON.stringify(fixture('options')))));
    }));
    const relay = createRecipesRelay(service, fetchStub as unknown as typeof fetch);

    const running = Array.from({ length: 4 }, () => relay.execute({ action: 'options' }));
    const refused = await failure(relay.execute({ action: 'options' }));
    expect(refused.code).toBe('too_many_requests');

    release.forEach(done => done());
    await Promise.all(running);
    release.length = 0;
    const again = relay.execute({ action: 'options' });
    release.forEach(done => done());
    await expect(again).resolves.toBeDefined();
  });

  it('gives a request a time limit', async () => {
    const seen: AbortSignal[] = [];
    const fetchStub = vi.fn(async (_: string, init: RequestInit) => {
      seen.push(init.signal as AbortSignal);
      return new Response(JSON.stringify(fixture('options')));
    });
    await createRecipesRelay(service, fetchStub as unknown as typeof fetch).execute({ action: 'options' });

    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});
