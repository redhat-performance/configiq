import { z } from 'zod';

import { CHANNEL } from './protocol';

/**
 * Recipes: the framed site asks the console to match published recipes to the
 * cluster's approved hardware and to return the manifest to review.
 *
 * The recipes service is cluster-local and is reached only through the
 * dashboard's own service proxy, as the signed-in user. The framed page holds no
 * credential and has no route to it, so the console relays: it forwards one of
 * the strictly validated operations below, checks what comes back, and returns
 * only data that passed. Nothing here creates anything. A reviewed recipe is
 * created through the existing `review` and `submit` deployment operations, which
 * dry-run and create as the user.
 *
 * Both sides import this file. The result shapes mirror the service's OpenAPI
 * document, and `recipes.test.ts` fails when they differ, so a change on either
 * side is one change that breaks both. Results ignore fields they do not know,
 * because the bundle and the service release separately; a missing or mistyped
 * field is an explicit error, never a guess.
 */

const resourceName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** A project may be blank: matching without a deployment target. */
const project = z.string().max(63).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)?$/);

/** The releases a reader may ask to see beyond the cluster's own. */
export const recipeVersionSchema = z.enum(['older', 'newer']);
const include = z.array(recipeVersionSchema).max(2).optional();

/**
 * A model, approved hardware and project, pinned to the revision the page read.
 * The service refuses a revision that is no longer the one it serves, so a page
 * cannot act on hardware or recipes that changed after it looked.
 */
export const recipeSelectionSchema = z.object({
  model: z.string().min(1).max(200),
  project,
  nodeType: z.string().min(1).max(63),
  placement: z.string().max(16384),
  revision: digest,
}).strict();

/** The only fields a reviewer may change. */
export const deploymentFieldsSchema = z.object({
  name: z.string().max(63),
  uri: z.string().max(2048),
  displayName: z.string().max(128),
  description: z.string().max(1024),
}).strict();

export type RecipeSelection = z.infer<typeof recipeSelectionSchema>;
export type DeploymentFields = z.infer<typeof deploymentFieldsSchema>;

/**
 * One request the site may send. As with deployment operations, every action is
 * explicit and bounded; none carries a manifest, a catalog or a hardware
 * description, so the page can only select what the service already holds.
 */
export const recipesOperationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('options'), include }).strict(),
  z.object({ action: z.literal('match'), selection: recipeSelectionSchema, include }).strict(),
  z.object({
    action: z.literal('review'),
    selection: recipeSelectionSchema,
    entryId: z.string().min(1).max(512),
    edits: deploymentFieldsSchema.optional(),
    /** The digest the reviewer saw; the service refuses with `review_changed` if it moved. */
    expectedReviewDigest: digest.optional(),
  }).strict(),
]);

export type RecipesOperation = z.infer<typeof recipesOperationSchema>;

export const recipesRequestSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('recipes:request'),
  requestId: z.string().uuid(),
  operation: recipesOperationSchema,
}).strict();

/**
 * Codes a client acts on. The first group is the service's own, passed through;
 * the second is what the relay itself says when it never reached a usable answer.
 */
export const recipesErrorCodeSchema = z.enum([
  'invalid_request',
  'invalid_deployment_fields',
  'snapshot_changed',
  'review_changed',
  'project_mismatch',
  'not_deployable',
  'blocked',
  'live_review_unavailable',
  'manifest_unavailable',
  // The relay's own:
  'recipes_unavailable', // no service is configured, or it did not answer
  'denied', // the signed-in user may not call the service
  'invalid_response', // the service answered with something that failed validation
  'too_many_requests',
]);

export type RecipesErrorCode = z.infer<typeof recipesErrorCodeSchema>;

export const recipesErrorSchema = z.object({
  code: recipesErrorCodeSchema,
  message: z.string().max(4096),
  /** For `blocked`: the reasons the live review gave. */
  reasons: z.array(z.string().max(2048)).max(32).optional(),
}).strict();

export type RecipesError = z.infer<typeof recipesErrorSchema>;

export const recipesResponseSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('recipes:response'),
  requestId: z.string().uuid(),
  result: z.unknown().optional(),
  error: recipesErrorSchema.optional(),
}).strict();

/**
 * One capability of the service: available, or unavailable with a reason.
 *
 * Strict where the console is the author, in the offer it sends. What the service
 * says is read by `serviceAvailabilitySchema`, which ignores a field it does not
 * know, so a newer service can say more without making this bundle refuse it.
 */
export const recipesAvailabilitySchema = z.object({
  available: z.boolean(),
  reason: z.string().max(1024).nullable(),
}).strict();

const serviceAvailabilitySchema = z.object({
  available: z.boolean(),
  reason: z.string().max(1024).nullable(),
});

/**
 * What the console tells the site about the recipes service.
 *
 * Sent after the capability reply, never inside it: the reply is validated
 * strictly by sites that are already deployed. It is sent only when the service
 * answered the signed-in user's request and can match, so a site that receives
 * none shows no recipes controls at all, and never a disabled placeholder.
 */
export const recipesCapabilitiesSchema = z.object({
  match: recipesAvailabilitySchema,
  liveReview: recipesAvailabilitySchema,
  deployableTargets: z.array(z.object({
    platform: z.string().max(64), version: z.string().max(64),
  }).strict()).max(16),
}).strict();

export type RecipesCapabilities = z.infer<typeof recipesCapabilitiesSchema>;

/**
 * What the console tells the site about the recipes service, or that it no longer
 * offers it.
 *
 * `capabilities: null` withdraws an earlier offer. Silence cannot do that, because
 * a page keeps the last thing it was told; a console that stops being able to
 * offer says so once, and then says nothing, as before.
 */
export const recipesOfferSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('recipes:offer'),
  capabilities: recipesCapabilitiesSchema.nullable(),
}).strict();

// ── What the service returns ──────────────────────────────────────────────

/** `GET /capabilities`, as far as the relay needs it. */
export const serviceCapabilitiesSchema = z.object({
  catalog: serviceAvailabilitySchema,
  match: serviceAvailabilitySchema,
  liveReview: serviceAvailabilitySchema,
  deployableTargets: z.array(z.object({ platform: z.string(), version: z.string() })),
});

const nullableNumber = z.number().nullable();

/** The editable fields as the service reports its defaults: tolerant, unlike an edit we send. */
const serviceDefaultsSchema = z.object({
  name: z.string(), uri: z.string(), displayName: z.string(), description: z.string(),
});

export const recipeCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  family: z.string(),
  hub: z.string().nullable(),
  recipes: z.number().int(),
  runs: z.number().int(),
  precision: z.array(z.string()),
  hardware: z.array(z.string()),
});

export const recipeOptionsSchema = z.object({
  cards: z.array(recipeCardSchema),
  revision: digest,
  capturedAt: z.string(),
  platform: z.string().nullable(),
  liveReview: z.boolean(),
  project: z.string().nullable(),
  projects: z.array(z.string()),
  labels: z.array(z.string()),
  models: z.array(z.string()),
  classes: z.array(z.object({
    name: z.string(), product: z.string(), gpus: z.number().int(), nodes: z.number().int(),
  })),
});

export const sweepPointSchema = z.object({
  concurrency: z.number().int(),
  throughput: nullableNumber,
  ttft: nullableNumber,
  itl: nullableNumber,
  failed: nullableNumber,
});

export const benchmarkSchema = z.object({
  profile: z.string().nullable(),
  harness: z.string(),
  completeness: z.string(),
  tested: z.string(),
  path: z.string().nullable(),
  sweep: z.array(sweepPointSchema),
  run: z.string(),
  hardware: z.string(),
  attribution: z.string(),
  throughput: nullableNumber,
  ttft: nullableNumber,
  itl: nullableNumber,
  concurrency: nullableNumber,
});

export const recipeDecisionSchema = z.enum([
  'compatible', 'compatible_with_warnings', 'unsupported', 'incompatible', 'indeterminate',
]);

export const recipeSchema = z.object({
  entryId: z.string(),
  newer: z.boolean(),
  sourceSha: z.string().nullable(),
  path: z.string().nullable(),
  precision: z.string().nullable(),
  model: z.string(),
  recipe: z.string(),
  checkpoint: z.string(),
  platform: z.string(),
  maturity: z.string(),
  scope: z.string(),
  decision: recipeDecisionSchema,
  suggested: z.boolean(),
  deployable: z.boolean(),
  reasons: z.array(z.object({ role: z.string(), code: z.string(), message: z.string() })),
  configuration: z.string(),
  servingArgs: z.string(),
  sourceManifest: z.string().nullable(),
  defaults: serviceDefaultsSchema.nullable(),
  notes: z.string(),
  benchmarks: z.array(benchmarkSchema),
});

export const recipeMatchSchema = z.array(recipeSchema);

export const reviewFactSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  severity: z.enum(['info', 'attention']),
  explanation: z.string().nullable(),
});

export const reviewCheckSchema = z.object({
  id: z.string(),
  status: z.enum(['passed', 'skipped']),
  detail: z.string(),
});

/**
 * The review of one recipe: the manifest to apply and what a reviewer must see.
 * The manifest is checked only for what the dashboard needs to address it, as
 * for every other deployment; the dry run proves the rest.
 */
export const recipeReviewSchema = z.object({
  source: z.literal('recipe'),
  manifest: z.object({
    apiVersion: z.literal('serving.kserve.io/v1alpha2'),
    kind: z.literal('LLMInferenceService'),
    metadata: z.object({ name: resourceName, namespace: resourceName }).passthrough(),
    spec: z.object({}).passthrough(),
  }).passthrough(),
  yaml: z.string().min(1),
  digest,
  reviewDigest: digest,
  facts: z.array(reviewFactSchema),
  checks: z.array(reviewCheckSchema),
  warnings: z.array(z.string()),
  changes: z.string(),
  provenance: z.object({
    catalog: z.object({ revision: z.string().nullable(), digest: z.string() }),
    snapshot: z.object({ revision: z.string(), capturedAt: z.string() }),
    adapter: z.string(),
    evaluatedRevision: z.string(),
    revision: z.string(),
  }),
});

export type RecipeOptions = z.infer<typeof recipeOptionsSchema>;
export type Recipe = z.infer<typeof recipeSchema>;
export type RecipeReview = z.infer<typeof recipeReviewSchema>;
