import { z } from 'zod';

import type { RecipesCapabilities } from './recipes';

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

/**
 * A path inside the framed site: absolute, same origin, no scheme, host, query,
 * fragment or traversal.
 *
 * The dashboard advertises the paths it has an entry for; the site may only ask
 * it to navigate to one of those. Both sides parse with this schema so neither
 * can be talked into leaving the site.
 */
export const sitePathSchema = z.string().max(512).refine(
  value => value.startsWith('/')
    && !value.startsWith('//')
    && !value.includes('\\')
    && !value.includes('#')
    && !value.includes('?')
    && !value.split('/').includes('..'),
  { message: 'A site path is absolute, with no scheme, host, query, fragment or traversal.' },
);

export const capabilityRequestSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:request'),
  requestId: z.string().uuid(),
}).strict();

export const capabilityResponseSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:response'),
  requestId: z.string().uuid(),
  // Exactly the shape every deployed site already validates. Navigation is
  // reported separately, so a console that learns about it cannot break the
  // handshake of a page that has not.
  capabilities: z.object({ deploy: z.boolean() }).strict(),
}).strict();

/**
 * The site paths the console has a navigation entry for.
 *
 * Sent after the capability reply rather than inside it: the reply is validated
 * strictly by every deployed site, and a new field there would fail the whole
 * handshake — losing deployment controls — until the site was upgraded too. A
 * page that predates this message ignores it, and a console that offers nothing
 * simply never sends one.
 */
export const navigationOfferSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('navigation:offer'),
  paths: z.array(sitePathSchema).max(32),
}).strict();

/**
 * The version of the plugin bundle framing the page.
 *
 * Like the navigation offer, this travels in its own message after the reply, so
 * the capability reply keeps the shape every deployed site validates. A page
 * that predates this message ignores it, and a console that does not know its
 * own version never sends one; the framed page then shows no plugin version
 * rather than a guess.
 */
export const pluginIdentitySchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('plugin:identity'),
  version: z.string().min(1).max(64).regex(/^\S+$/, {
    message: 'A plugin version is a single token.',
  }),
}).strict();

/**
 * A navigation the framed site asks the dashboard to perform.
 *
 * Only a path the dashboard advertised, and only from the pinned origin: the
 * dashboard owns its own routes, so the site cannot supply a URL to render.
 * There is no reply — a refused request simply leaves the user where they are.
 */
export const navigateRequestSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('navigate:request'),
  path: sitePathSchema,
}).strict();

export type EmbedCapabilities = z.infer<typeof capabilityResponseSchema>['capabilities'] & {
  /**
   * Paths the console offered in a separate message, folded into the session by
   * the bridge. Absent means no offer was received: the site keeps its own
   * navigation rather than hiding it behind a console that cannot route.
   */
  paths?: readonly string[];
  /**
   * The plugin bundle's own version, from a separate identity message. Absent
   * means the console did not report one, and the page shows no plugin line
   * instead of assuming the site's version is the bundle's.
   */
  pluginVersion?: string;
  /**
   * What the recipes service can do, from a separate offer message. Absent means
   * the console offered nothing: no service, no access for this user, or a
   * service that cannot match. The site shows no recipes control in that case.
   */
  recipes?: RecipesCapabilities;
};

export const operationRequestSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:request'),
  requestId: z.string().uuid(), operation: operationSchema,
}).strict();

export const operationResponseSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:response'),
  requestId: z.string().uuid(), result: z.unknown().optional(), error: z.string().optional(),
}).strict();
