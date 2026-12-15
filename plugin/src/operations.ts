import { z } from 'zod';
import {
  operationSchema, REVIEW_TTL_MS, type EmbedCapabilities, type RenderedManifest,
} from '../../shared/embed-protocol/protocol';

const resourceName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const object = z.object({}).catchall(z.unknown());
const api = '/apis/serving.kserve.io/v1alpha2';
const collection = (namespace: string) => `${api}/namespaces/${namespace}/llminferenceservices`;

/**
 * How long a capability answer is reused.
 *
 * The page re-probes every 15 s for as long as it is framed, and each probe
 * otherwise costs a discovery read, a project list and up to two access reviews
 * per project. A short cache keeps that bounded without making a granted
 * permission take longer than a page refresh to appear.
 */
const CAPABILITY_TTL_MS = 30_000;

/**
 * Runs only in dashboard context, using the dashboard's current-user proxy.
 *
 * The adapter renders nothing: the object to create comes from the deployment
 * service, which is the only place that knows how to turn evaluated limits into
 * a serving resource. This module's job is the dashboard's half — permission
 * checks, server-side validation, and a review token that binds submit to the
 * exact object the user was shown.
 */
export function createDeploymentOperations(request: typeof fetch = fetch) {
  const reviews = new Map<string, { manifest: RenderedManifest; expires: number }>();
  let capabilities: { at: number; value: EmbedCapabilities } | null = null;
  let capabilitiesInFlight: Promise<EmbedCapabilities> | null = null;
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
    async capabilities(): Promise<EmbedCapabilities> {
      if (capabilities !== null && Date.now() - capabilities.at < CAPABILITY_TTL_MS) {
        return capabilities.value;
      }
      capabilitiesInFlight ??= (async () => {
        try {
          const value = { deploy: (await projects(true)).length > 0 };
          capabilities = { at: Date.now(), value };
          return value;
        } catch {
          // An unavailable access-review service cannot enable deployment, and
          // a transient failure is not remembered: the next probe retries.
          return { deploy: false };
        }
      })().finally(() => { capabilitiesInFlight = null; });
      return capabilitiesInFlight;
    },
    async execute(raw: unknown): Promise<unknown> {
      const operation = operationSchema.parse(raw);
      for (const [id, review] of reviews) if (review.expires <= Date.now()) reviews.delete(id);
      if (operation.action === 'projects') return { projects: await projects() };
      if (operation.action === 'review') {
        const { manifest } = operation;
        // Refuse before spending a permission check and a dry run on an object
        // there is nowhere left to keep.
        if (reviews.size >= 20) throw new Error('Too many pending reviews. Wait for older reviews to expire.');
        if (!await allowed(manifest.metadata.namespace, 'create')) throw new Error('Deployment permission denied.');
        // Server-side dry run is what proves the object: well-formed under the
        // installed CRD, and permitted for this user. Nothing is created here.
        await call(`${collection(manifest.metadata.namespace)}?dryRun=All&fieldValidation=Strict`, manifest);
        const reviewId = crypto.randomUUID();
        reviews.set(reviewId, { manifest, expires: Date.now() + REVIEW_TTL_MS });
        return {
          reviewId,
          manifest,
          warnings: [
            'The dashboard accepted a copy of this object with server-side dry run and strict field validation. '
            + 'That proves the object is well-formed and permitted, not that it will become ready.',
          ],
        };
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
