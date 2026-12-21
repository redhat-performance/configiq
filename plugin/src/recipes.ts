import { z } from 'zod';
import { renderedManifestSchema } from '../../shared/embed-protocol/protocol';
import { createDeploymentOperations } from './operations';
import { recipeSchema, type DeploymentFields } from './recipe-types';
import { bundlePublicPath, siteConfigUrl } from './site-url';
import { versionQuery } from './recipe-preferences';

const name = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const options = z.object({
  revision, capturedAt: z.string(), platform: z.string().nullable(), liveReview: z.boolean(),
  project: name.nullable(),
  projects: z.array(name).default([]),
  labels: z.array(z.string()), models: z.array(z.string()),
  cards: z.array(z.object({
    id: z.string(), name: z.string(), family: z.string(), hub: z.string().nullish(),
    recipes: z.number(), runs: z.number(), precision: z.array(z.string()), hardware: z.array(z.string()),
  })).default([]),
  classes: z.array(z.object({ name, product: z.string(), nodes: z.number(), gpus: z.number() })),
});
const rendered = z.object({
  manifest: renderedManifestSchema.extend({
    apiVersion: z.literal('serving.kserve.io/v1alpha2'), kind: z.literal('LLMInferenceService'),
  }),
  warnings: z.array(z.string()), changes: z.string(), yaml: z.string().min(1), revision,
});
export type Options = z.infer<typeof options>;
export type Selection = {
  model: string; nodeType: string; project: string; placement: string; revision: string;
};
export type Review = z.infer<typeof rendered> & { reviewId: string; entryId: string; edits?: DeploymentFields };

async function read(url: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(url, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const error = z.object({ message: z.string().max(1024) }).safeParse(await response.json().catch(() => null));
    throw new Error(error.success ? error.data.message : `Recipe service unavailable (${response.status}).`);
  }
  return response.json() as Promise<unknown>;
}

export async function connectRecipes(signal: AbortSignal) {
  const config = z.object({ recipes: z.object({ namespace: name, service: name }).optional() })
    .parse(await read(siteConfigUrl(bundlePublicPath()), undefined, signal));
  if (!config.recipes) throw new Error('Recipes are not configured. Ask the plugin administrator to connect a capability snapshot and Playbooks catalog.');
  const { namespace, service } = config.recipes;
  const base = `/api/k8s/api/v1/namespaces/${namespace}/services/${service}:8081/proxy`;
  const versions = versionQuery();
  return {
    options: options.parse(await read(`${base}/options${versions}`, undefined, signal)),
    ...recipeClient(base, versions),
  };
}

export function recipeClient(base: string, versions = '') {
  const operations = createDeploymentOperations();
  async function revalidate(input: Selection, entryId: string, edits?: DeploymentFields) {
    const data = await read(`${base}/review`, { ...input, entryId, edits });
    const blocked = z.object({ blocked: z.array(z.string()) }).safeParse(data);
    if (blocked.success) throw new Error(blocked.data.blocked.join(' ') || 'Live review blocked.');
    const result = rendered.parse(data);
    if (result.manifest.metadata.namespace !== input.project) throw new Error('Project changed during review.');
    if (edits && (result.manifest.metadata.name !== edits.name ||
      z.object({ model: z.object({ uri: z.string() }) }).parse(result.manifest.spec).model.uri !== edits.uri)) {
      throw new Error('The deployment name or model URI changed during review.');
    }
    return result;
  }
  return {
    async match(input: Selection, signal: AbortSignal) {
      return z.array(recipeSchema).parse(await read(`${base}/match${versions}`, input, signal));
    },
    async review(input: Selection, entryId: string, edits?: DeploymentFields): Promise<Review> {
      const result = await revalidate(input, entryId, edits);
      const dryRun = z.object({ reviewId: z.string(), warnings: z.array(z.string()) })
        .parse(await operations.execute({ action: 'review', manifest: result.manifest }));
      return { ...result, entryId, edits, reviewId: dryRun.reviewId, warnings: [...result.warnings, ...dryRun.warnings] };
    },
    async submit(input: Selection, review: Review) {
      const current = await revalidate(input, review.entryId, review.edits);
      if (current.revision !== review.revision || current.yaml !== review.yaml) {
        throw new Error('Hardware or manifest changed. Review the recipe again.');
      }
      return z.object({ name, namespace: name, uid: z.string() })
        .parse(await operations.execute({ action: 'submit', reviewId: review.reviewId }));
    },
    dispose: operations.dispose,
  };
}
export type RecipeClient = Awaited<ReturnType<typeof connectRecipes>>;
