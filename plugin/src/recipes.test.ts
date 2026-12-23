import { afterEach, expect, it, vi } from 'vitest';
import { recipeClient } from './recipes';
import { sizingHref, sizingSearch } from './sizing-intent';
import { FRAME_ENTRIES } from './tools';

const revision = `sha256:${'1'.repeat(64)}`;
const input = { model: 'chat', project: 'team', nodeType: 'pool', revision, placement: '' };
const manifest = {
  kind: 'LLMInferenceService', apiVersion: 'serving.kserve.io/v1alpha2',
  metadata: { name: 'chat', namespace: 'team' }, spec: { replicas: 1 },
};
const rendered = { manifest, yaml: 'kind: LLMInferenceService\n', changes: '[]', warnings: [], revision };

function setup() {
  const reviews = [{ ...rendered }, { ...rendered }];
  const calls: string[] = [];
  const creates: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === '/recipes/review') return Response.json(reviews.shift());
    if (url.endsWith('selfsubjectaccessreviews')) return Response.json({ status: { allowed: true } });
    if (url.endsWith('?dryRun=All&fieldValidation=Strict')) return Response.json(manifest);
    if (url.endsWith('/team/llminferenceservices')) {
      creates.push(JSON.parse(String(init.body)));
      return Response.json({ metadata: { ...manifest.metadata, uid: 'uid' } });
    }
    throw new Error(`Unexpected operation: ${url}`);
  });
  return { client: recipeClient('/recipes'), reviews, calls, creates };
}
afterEach(() => vi.unstubAllGlobals());

it('requires dry run and separate confirmation; revalidates before exactly one create', async () => {
  const { client, calls, creates } = setup();
  const review = await client.review(input, 'entry');
  expect(calls.at(-1)).toContain('?dryRun=All&fieldValidation=Strict');
  expect(creates).toHaveLength(0);
  await client.submit(input, review);
  expect(calls.filter(url => url === '/recipes/review')).toHaveLength(2);
  expect(creates).toEqual([manifest]);
});

it('blocks a changed hardware revision even when YAML is identical', async () => {
  const { client, reviews, creates } = setup();
  const review = await client.review(input, 'entry');
  reviews[0] = { ...rendered, revision: `sha256:${'2'.repeat(64)}` };
  await expect(client.submit(input, review)).rejects.toThrow('changed');
  expect(creates).toHaveLength(0);
});

it('rejects cross-project renders before calling Kubernetes', async () => {
  const { client, calls } = setup();
  await expect(client.review({ ...input, project: 'another' }, 'entry')).rejects.toThrow('Project');
  expect(calls).toEqual(['/recipes/review']);
});

it('refuses a changed URI before dry run even if the deployment name matches', async () => {
  const { client, reviews, calls } = setup();
  Object.assign(reviews[0], { manifest: { ...manifest, spec: { model: { uri: 'pvc://other/model' } } } });
  await expect(client.review(input, 'entry', {
    name: 'chat', uri: 'pvc://intended/model', displayName: '', description: '',
  })).rejects.toThrow('model URI changed');
  expect(calls).toEqual(['/recipes/review']);
});

it('keeps Recipes native and passes only supported sizing fields to the iframe', () => {
  expect(FRAME_ENTRIES).not.toContain('/recipes');
  expect(sizingHref('/models/Kimi-K3')).toBeUndefined();
  const url = new URL(sizingHref('moonshotai/Kimi-K3')!, 'https://console.test');
  expect(url.pathname).toBe('/configiq/recommend');
  expect(sizingSearch(`${url.search}&namespace=private&manifest=ignored`))
    .toBe('?v=1&model=moonshotai%2FKimi-K3');
});
