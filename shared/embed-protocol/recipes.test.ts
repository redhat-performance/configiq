import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import type { ZodObject, ZodRawShape, ZodTypeAny } from 'zod';

import { capabilityResponseSchema, CHANNEL } from './protocol';
import {
  benchmarkSchema, deploymentFieldsSchema, recipeCardSchema, recipeMatchSchema, recipeOptionsSchema,
  recipeReviewSchema, recipeSchema, recipesAvailabilitySchema, recipesErrorCodeSchema, recipesOfferSchema, recipesOperationSchema,
  recipesRequestSchema, recipesResponseSchema, recipeSelectionSchema, reviewCheckSchema,
  reviewFactSchema, serviceCapabilitiesSchema, sweepPointSchema,
} from './recipes';

const service = join(process.cwd(), 'services/aimanifests');
const read = (path: string) => JSON.parse(readFileSync(join(service, path), 'utf8')) as Record<string, unknown>;
const response = (name: string) => read(`tests/fixtures/responses/${name}.json`);
const openapi = read('docs/api/openapi.json') as {
  components: { schemas: Record<string, { properties: Record<string, unknown> }> };
};

const requestId = 'd1e5f0a4-0000-4000-8000-000000000001';
const revision = `sha256:${'1'.repeat(64)}`;
const selection = {
  model: 'chat', project: 'team', nodeType: 'h200-8', placement: '', revision,
};

describe('recipes request', () => {
  const request = {
    channel: CHANNEL, type: 'recipes:request', requestId,
    operation: { action: 'match', selection, include: ['older'] },
  };

  it('carries one explicit, bounded operation and nothing else', () => {
    expect(recipesRequestSchema.parse(request)).toEqual(request);
    expect(recipesRequestSchema.safeParse({ ...request, token: 'x' }).success).toBe(false);
    expect(recipesRequestSchema.safeParse({ ...request, operation: { action: 'delete' } }).success).toBe(false);
  });

  it('has no action that takes a catalog, a hardware description or a manifest', () => {
    const actions = recipesOperationSchema.options.map(option => option.shape.action.value);
    expect(actions).toEqual(['options', 'match', 'review']);
    for (const extra of [{ catalog: {} }, { snapshot: {} }, { manifest: {} }, { artifact: 'x' }]) {
      expect(recipesOperationSchema.safeParse({ action: 'match', selection, ...extra }).success).toBe(false);
      expect(recipesOperationSchema.safeParse({
        action: 'review', selection, entryId: 'e', ...extra,
      }).success).toBe(false);
    }
  });

  it('refuses a selection that is malformed, oversized or pinned to nothing', () => {
    for (const change of [
      { revision: 'latest' }, { revision: '' }, { model: '' }, { project: 'Team_A' },
      { project: 'x'.repeat(64) }, { placement: 'x'.repeat(16385) }, { nodeType: '' },
      { extra: 1 },
    ]) {
      expect(recipeSelectionSchema.safeParse({ ...selection, ...change }).success).toBe(false);
    }
    // A blank project is matching without a deployment target.
    expect(recipeSelectionSchema.safeParse({ ...selection, project: '' }).success).toBe(true);
  });

  it('lets a reviewer edit four fields and no others', () => {
    const edits = { name: 'chat', uri: 'pvc://a/b', displayName: '', description: '' };
    expect(deploymentFieldsSchema.safeParse(edits).success).toBe(true);
    expect(deploymentFieldsSchema.safeParse({ ...edits, namespace: 'other' }).success).toBe(false);
    expect(recipesOperationSchema.safeParse({
      action: 'review', selection, entryId: 'e', edits, expectedReviewDigest: revision,
    }).success).toBe(true);
    expect(recipesOperationSchema.safeParse({
      action: 'review', selection, entryId: 'e', expectedReviewDigest: 'nope',
    }).success).toBe(false);
  });

  it('only asks for the two release families the service knows', () => {
    expect(recipesOperationSchema.safeParse({ action: 'options', include: ['older', 'newer'] }).success).toBe(true);
    expect(recipesOperationSchema.safeParse({ action: 'options', include: ['future'] }).success).toBe(false);
  });
});

describe('recipes response', () => {
  it('is data or a coded error, never both a credential and a result', () => {
    const ok = { channel: CHANNEL, type: 'recipes:response', requestId, result: [] };
    const refused = {
      channel: CHANNEL, type: 'recipes:response', requestId,
      error: { code: 'blocked', message: 'No.', reasons: ['The binding changed.'] },
    };
    expect(recipesResponseSchema.parse(ok)).toEqual(ok);
    expect(recipesResponseSchema.parse(refused)).toEqual(refused);
    expect(recipesResponseSchema.safeParse({ ...ok, token: 'x' }).success).toBe(false);
    expect(recipesResponseSchema.safeParse({ ...refused, error: { code: 'surprise', message: 'x' } }).success)
      .toBe(false);
  });

  it('knows every code the service can return, so a client can act on each', () => {
    const codes = (openapi.components.schemas.Error.properties.code as { enum: string[] }).enum;
    for (const code of codes) expect(recipesErrorCodeSchema.options).toContain(code);
  });
});

describe('recipes offer', () => {
  const offer = {
    channel: CHANNEL, type: 'recipes:offer',
    capabilities: {
      match: { available: true, reason: null },
      liveReview: { available: false, reason: 'No inventory namespace is configured.' },
      deployableTargets: [{ platform: 'rhoai', version: '3.6' }],
    },
  };

  it('travels in a message of its own, so the capability reply keeps its frozen shape', () => {
    expect(recipesOfferSchema.parse(offer)).toEqual(offer);
    expect(capabilityResponseSchema.safeParse({
      channel: CHANNEL, type: 'capabilities:response', requestId,
      capabilities: { deploy: true, recipes: offer.capabilities },
    }).success).toBe(false);
  });

  it('can be withdrawn, once, with a null that says the console no longer offers recipes', () => {
    expect(recipesOfferSchema.parse({ channel: CHANNEL, type: 'recipes:offer', capabilities: null }))
      .toEqual({ channel: CHANNEL, type: 'recipes:offer', capabilities: null });
    expect(recipesOfferSchema.safeParse({ channel: CHANNEL, type: 'recipes:offer' }).success).toBe(false);
  });

  it('is strict: no field the console has not agreed to say', () => {
    expect(recipesOfferSchema.safeParse({ ...offer, capabilities: { ...offer.capabilities, namespace: 'x' } }).success)
      .toBe(false);
    expect(recipesOfferSchema.safeParse({ ...offer, token: 'x' }).success).toBe(false);
  });
});

describe('what the service returns', () => {
  it('parses the service\'s real capabilities, options, matches and reviews', () => {
    expect(() => serviceCapabilitiesSchema.parse(response('capabilities'))).not.toThrow();
    expect(() => recipeOptionsSchema.parse(response('options'))).not.toThrow();
    expect(() => recipeMatchSchema.parse(response('match'))).not.toThrow();
    expect(() => recipeReviewSchema.parse(response('review'))).not.toThrow();
    expect(() => recipeReviewSchema.parse(response('review-edited'))).not.toThrow();
  });

  it('keeps what a reviewer must see', () => {
    const review = recipeReviewSchema.parse(response('review'));
    expect(review.facts.map(fact => fact.id)).toContain('weights');
    expect(review.checks.every(check => ['passed', 'skipped'].includes(check.status))).toBe(true);
    expect(review.reviewDigest).toMatch(/^sha256:/);
  });

  it('refuses a review whose manifest is not the serving resource it can create', () => {
    const review = response('review') as { manifest: Record<string, unknown> };
    for (const manifest of [
      { ...review.manifest, kind: 'Deployment' },
      { ...review.manifest, apiVersion: 'apps/v1' },
      { ...review.manifest, metadata: { name: 'Bad Name', namespace: 'team' } },
    ]) {
      expect(recipeReviewSchema.safeParse({ ...review, manifest }).success).toBe(false);
    }
  });

  it('ignores a field it does not know, because the service and the bundle release separately', () => {
    const options = { ...response('options'), addedLater: true };
    expect(recipeOptionsSchema.parse(options)).not.toHaveProperty('addedLater');
  });

  it('ignores an added field at any depth, so a newer service can say more', () => {
    const capabilities = response('capabilities') as { match: object };
    const grown = serviceCapabilitiesSchema.parse({ ...capabilities, match: { ...capabilities.match, reasonCode: 'x' } });
    expect(grown.match).toEqual({ available: true, reason: null });

    const [row] = response('match') as unknown as { defaults: object }[];
    const recipes = recipeMatchSchema.parse([{ ...row, defaults: { ...row.defaults, helpText: 'new' } }]);
    expect(recipes[0].defaults).not.toHaveProperty('helpText');
  });

  it('stays strict about what the console sends and what a reviewer edits', () => {
    expect(recipesAvailabilitySchema.safeParse({ available: true, reason: null, extra: 1 }).success).toBe(false);
    expect(deploymentFieldsSchema.safeParse({ name: 'a', uri: 'b', displayName: '', description: '', extra: 1 }).success)
      .toBe(false);
  });

  it('refuses a missing or mistyped field instead of guessing', () => {
    const { revision: _omitted, ...withoutRevision } = response('options');
    expect(recipeOptionsSchema.safeParse(withoutRevision).success).toBe(false);
    expect(recipeOptionsSchema.safeParse({ ...response('options'), liveReview: 'yes' }).success).toBe(false);
  });
});

describe('the schemas and the service document name the same fields', () => {
  const keys = (schema: ZodTypeAny): string[] => Object.keys((schema as ZodObject<ZodRawShape>).shape).sort();
  const documented = (name: string) => Object.keys(openapi.components.schemas[name].properties).sort();
  const element = (schema: ZodTypeAny) => (schema as unknown as { element: ZodTypeAny }).element;

  it.each([
    ['Options', recipeOptionsSchema],
    ['ModelCard', recipeCardSchema],
    ['Recipe', recipeSchema],
    ['Benchmark', benchmarkSchema],
    ['SweepPoint', sweepPointSchema],
    ['Review', recipeReviewSchema],
    ['Fact', reviewFactSchema],
    ['Check', reviewCheckSchema],
    ['DeploymentFields', deploymentFieldsSchema],
  ])('%s', (name, schema) => {
    expect(keys(schema)).toEqual(documented(name));
  });

  it('nested shapes', () => {
    expect(keys(element(recipeOptionsSchema.shape.classes))).toEqual(documented('HardwareClass'));
    expect(keys(recipeReviewSchema.shape.provenance)).toEqual(documented('Provenance'));
    expect(keys(recipeReviewSchema.shape.provenance.shape.catalog)).toEqual(documented('CatalogProvenance'));
    expect(keys(recipeReviewSchema.shape.provenance.shape.snapshot)).toEqual(documented('SnapshotProvenance'));
    expect(keys(element(recipeSchema.shape.reasons))).toEqual(['code', 'message', 'role']);
  });

  it('only what the relay reads from the capabilities', () => {
    for (const key of keys(serviceCapabilitiesSchema)) expect(documented('Capabilities')).toContain(key);
  });
});
