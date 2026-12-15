import { z } from 'zod';

export const CHANNEL = 'configiq.embed/v1';

/**
 * How long a review token stays usable.
 *
 * The dashboard keeps the reviewed object in memory and refuses to create from
 * it after this window, so a dialog left open cannot create something the user
 * reviewed against stale assumptions. Stated here because the dialog tells the
 * user how long their review lasts.
 */
export const REVIEW_TTL_MS = 300_000;

const resourceName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

/**
 * The object the deployment service rendered, checked only for what the
 * dashboard needs to address it.
 *
 * It is not re-validated against the CRD here: the service that rendered it
 * already applied a server-side dry run, and the dashboard applies
 * `fieldValidation=Strict` again on review. Both sides of the channel use this
 * schema, so the site refuses to send something the adapter would reject and
 * the adapter refuses to act on anything else.
 */
export const renderedManifestSchema = z.object({
  apiVersion: z.string().min(1).max(253),
  kind: z.string().min(1).max(253),
  metadata: z.object({ name: resourceName, namespace: resourceName }).passthrough(),
  spec: z.object({}).passthrough(),
}).passthrough();

export type RenderedManifest = z.infer<typeof renderedManifestSchema>;

/**
 * One request the site may send the dashboard.
 *
 * Every action is explicit and bounded: `review` carries the object the user
 * was shown, and `submit` can only name a review the dashboard already
 * validated. There is no action that takes a manifest and creates it.
 */
export const operationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('projects') }).strict(),
  z.object({ action: z.literal('review'), manifest: renderedManifestSchema }).strict(),
  z.object({ action: z.literal('submit'), reviewId: z.string().uuid() }).strict(),
  z.object({
    action: z.literal('status'), namespace: resourceName, name: resourceName, uid: z.string().min(1),
  }).strict(),
]);

export type DeploymentOperation = z.infer<typeof operationSchema>;

export const capabilityRequestSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:request'),
  requestId: z.string().uuid(),
}).strict();

export const capabilityResponseSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:response'),
  requestId: z.string().uuid(),
  capabilities: z.object({ deploy: z.boolean() }).strict(),
}).strict();

export type EmbedCapabilities = z.infer<typeof capabilityResponseSchema>['capabilities'];

export const operationRequestSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:request'),
  requestId: z.string().uuid(), operation: operationSchema,
}).strict();

export const operationResponseSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:response'),
  requestId: z.string().uuid(), result: z.unknown().optional(), error: z.string().optional(),
}).strict();
