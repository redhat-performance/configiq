import { z } from 'zod';
import {
  buildAggregatedService, deploymentIntentSchema, needsModelFacts, type AggregatedService,
} from './deployment';

const resourceName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
export const operationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('projects') }).strict(),
  z.object({ action: z.literal('review'), intent: deploymentIntentSchema }).strict(),
  z.object({ action: z.literal('submit'), reviewId: z.string().uuid() }).strict(),
  z.object({
    action: z.literal('status'), namespace: resourceName, name: resourceName, uid: z.string().min(1),
  }).strict(),
]);
export type DeploymentOperation = z.infer<typeof operationSchema>;
const object = z.object({}).catchall(z.unknown());
const api = '/apis/serving.kserve.io/v1alpha2';
const collection = (namespace: string) => `${api}/namespaces/${namespace}/llminferenceservices`;

/**
 * Runs only in dashboard context, using the dashboard's current-user proxy.
 * Review tokens bind submit to the exact adapter-generated manifest for 5 min.
 */
export function createDeploymentOperations(request: typeof fetch = fetch) {
  const reviews = new Map<string, { manifest: AggregatedService; expires: number }>();
  async function call(path: string, body?: unknown) {
    const response = await request(`/api/k8s${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = z.object({ message: z.string().max(4096) }).safeParse(
        await response.json().catch(() => null),
      );
      throw new Error(detail.success ? detail.data.message : `Dashboard Kubernetes request failed (${response.status}).`);
    }
    return object.parse(await response.json());
  }
  async function allowed(namespace: string, verb: string) {
    const result = await call('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
      apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { namespace, verb, group: 'serving.kserve.io', resource: 'llminferenceservices' } },
    });
    return object.parse(result.status).allowed === true;
  }
  async function projects(firstOnly = false) {
    const discovery = await call(api);
    const resources = z.array(object).parse(discovery.resources);
    if (!resources.some(r => r.name === 'llminferenceservices')) throw new Error('LLMInferenceService v1alpha2 is unavailable.');
    const result = await call('/apis/project.openshift.io/v1/projects');
    const names = z.array(z.object({ metadata: z.object({ name: resourceName }) })).parse(result.items);
    const eligible: string[] = [];
    // Bound concurrency against the dashboard/API server.
    for (let offset = 0; offset < names.length; offset += 4) {
      const batch = await Promise.all(names.slice(offset, offset + 4).map(async ({ metadata }) => {
        const checks = await Promise.all([allowed(metadata.name, 'create'), allowed(metadata.name, 'get')]);
        return checks.every(Boolean) ? metadata.name : null;
      }));
      eligible.push(...batch.filter((name): name is string => name !== null));
      if (firstOnly && eligible.length) break;
    }
    return eligible;
  }
  return {
    async capabilities() {
      try { return { deploy: (await projects(true)).length > 0 }; }
      catch { return { deploy: false }; }
    },
    async execute(raw: unknown): Promise<unknown> {
      const operation = operationSchema.parse(raw);
      for (const [id, review] of reviews) if (review.expires <= Date.now()) reviews.delete(id);
      if (operation.action === 'projects') return { projects: await projects(), modes: ['agg'] };
      if (operation.action === 'review') {
        const manifest = buildAggregatedService(operation.intent);
        if (!await allowed(manifest.metadata.namespace, 'create')) throw new Error('Deployment permission denied.');
        await call(`${collection(manifest.metadata.namespace)}?dryRun=All&fieldValidation=Strict`, manifest);
        if (reviews.size >= 20) throw new Error('Too many pending reviews. Wait for older reviews to expire.');
        const reviewId = crypto.randomUUID();
        reviews.set(reviewId, { manifest, expires: Date.now() + 300_000 });
        const warnings = [
          'Single-node aggregated replicas only. All tensor-parallel GPUs must fit on one selected node.',
          'The selected image must run the evaluated vLLM version; admission does not verify runtime compatibility.',
          'Public Hugging Face models only. No credential or external route is created.',
          'CPU, memory and node selection are deployment assumptions, not simulator estimates.',
        ];
        if (operation.intent.modelFacts?.isMoe === false && needsModelFacts(operation.intent)) {
          warnings.unshift(
            `Model architecture ${operation.intent.modelFacts.architecture} is dense; `
            + 'inactive expert-parallel fields were not mapped.',
          );
        }
        return { reviewId, manifest, warnings };
      }
      if (operation.action === 'submit') {
        const review = reviews.get(operation.reviewId);
        if (!review) throw new Error('Review expired or already submitted. Review again before submitting.');
        // Consume before I/O: lost responses must never trigger an automatic second create.
        reviews.delete(operation.reviewId);
        const { manifest } = review;
        if (!await allowed(manifest.metadata.namespace, 'create')) throw new Error('Deployment permission denied.');
        const result = await call(collection(manifest.metadata.namespace), manifest);
        const metadata = z.object({ name: resourceName, namespace: resourceName, uid: z.string() }).parse(result.metadata);
        return { ...metadata, state: 'Created' };
      }
      if (!await allowed(operation.namespace, 'get')) throw new Error('Status permission denied.');
      const result = await call(`${collection(operation.namespace)}/${operation.name}`);
      if (object.parse(result.metadata).uid !== operation.uid) throw new Error('The deployment was replaced.');
      const status = object.parse(result.status ?? {});
      return { conditions: status.conditions ?? [], url: status.url ?? null };
    },
    dispose() { reviews.clear(); },
  };
}
