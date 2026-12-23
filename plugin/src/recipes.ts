import { z } from 'zod';
import {
  recipeMatchSchema, recipeOptionsSchema, recipeReviewSchema, recipesErrorCodeSchema,
  recipesOperationSchema, serviceCapabilitiesSchema,
  type RecipesCapabilities, type RecipesError, type RecipesErrorCode, type RecipesOperation,
} from '../../shared/embed-protocol/recipes';

/** Where the recipes service runs, as the chart wrote it into `site.json`. */
export interface RecipesService {
  namespace: string;
  service: string;
}

const resourceName = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

/**
 * The `recipes` block of `site.json`, or null when there is none or it is
 * malformed. A block the page cannot trust means no recipes, not a broken page.
 */
export function recipesServiceFrom(value: unknown): RecipesService | null {
  const parsed = z.object({ namespace: resourceName, service: resourceName }).safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The bounds of `recipesErrorSchema`, which both sides validate with. */
const MAX_MESSAGE_LENGTH = 4096;
const MAX_REASONS = 32;
const MAX_REASON_LENGTH = 2048;

/** A failure the relay reports to the framed page, with a code it can act on. */
export class RecipesFailure extends Error {
  readonly reasons?: string[];

  constructor(readonly code: RecipesErrorCode, message: string, reasons?: string[]) {
    super(message);
    // What the page is told must fit what the protocol allows, whatever the
    // service sent, or the console would emit a message its own schema refuses.
    this.reasons = reasons?.slice(0, MAX_REASONS).map(reason => reason.slice(0, MAX_REASON_LENGTH));
  }

  toJSON(): RecipesError {
    return {
      code: this.code,
      message: this.message.slice(0, MAX_MESSAGE_LENGTH),
      ...(this.reasons ? { reasons: this.reasons } : {}),
    };
  }
}

/** The service's port; the chart fixes it, and the proxy path names it. */
const PORT = 8080;
const TIMEOUT_MS = 60_000;
const MAX_IN_FLIGHT = 4;
const OFFER_TTL_MS = 30_000;

const serviceError = z.object({
  code: recipesErrorCodeSchema,
  message: z.string(),
  details: z.object({ reasons: z.array(z.string()) }).partial().nullish(),
});

/** A Kubernetes `Status`, which is how the API server reports that it refused. */
const kubernetesStatus = z.object({
  kind: z.literal('Status'),
  status: z.string().optional(),
  code: z.number().optional(),
  reason: z.string().optional(),
});

/**
 * A refusal in an answer's body, or null when the body is not one.
 *
 * The status line is not trusted to say so. Through the Dashboard's proxy a
 * non-success answer from the service arrives with status 200 and the service's
 * own body, so a client that read only the status would take a coded refusal for
 * data. The bodies are unambiguous: the service's errors carry a known `code`,
 * its answers never have a top-level one, and a Kubernetes refusal is a `Status`.
 */
function refusalIn(payload: unknown, status: number): RecipesFailure | null {
  const coded = serviceError.safeParse(payload);
  if (coded.success) return new RecipesFailure(coded.data.code, coded.data.message, coded.data.details?.reasons);
  const cluster = kubernetesStatus.safeParse(payload);
  if (cluster.success && (cluster.data.status !== 'Success')) {
    const denied = status === 401 || status === 403 || cluster.data.code === 401 || cluster.data.code === 403
      || cluster.data.reason === 'Forbidden' || cluster.data.reason === 'Unauthorized';
    return denied
      ? new RecipesFailure('denied', 'You do not have access to the recipes service.')
      : new RecipesFailure('recipes_unavailable', 'The recipes service is unavailable.');
  }
  // A framework's own error (an unknown route, say) is a service that does not
  // speak this protocol.
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload) && 'detail' in payload) {
    return new RecipesFailure('recipes_unavailable', 'The recipes service did not understand the request.');
  }
  return null;
}

/**
 * The dashboard's half of the recipes flow. It runs only in dashboard context,
 * calling the service through the dashboard's own proxy as the signed-in user,
 * so the user's authorization is what lets a request through.
 *
 * It selects and relays; it does not decide. What it adds is a check on what
 * comes back: every result must match the shared schema, and a review's manifest
 * must be for the project that was asked about, and must carry the name and
 * model location the reviewer set. The dashboard is the authority that creates
 * the object, so it does not rely on the service getting that right.
 */
export function createRecipesRelay(service: RecipesService | null, request: typeof fetch = fetch) {
  const base = service === null
    ? null
    : `/api/k8s/api/v1/namespaces/${service.namespace}/services/${service.service}:${PORT}/proxy`;
  let inFlight = 0;
  let offer: { at: number; value: RecipesCapabilities | null } | null = null;
  let offerInFlight: Promise<RecipesCapabilities | null> | null = null;

  async function call(path: string, body?: unknown): Promise<unknown> {
    if (base === null) throw new RecipesFailure('recipes_unavailable', 'No recipes service is configured.');
    let response: Response;
    try {
      response = await request(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new RecipesFailure('recipes_unavailable', 'The recipes service did not answer.');
    }
    const payload: unknown = await response.json().catch(() => undefined);
    const refusal = refusalIn(payload, response.status);
    if (refusal) throw refusal;
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new RecipesFailure('denied', 'You do not have access to the recipes service.');
      }
      throw new RecipesFailure('recipes_unavailable', `The recipes service is unavailable (${response.status}).`);
    }
    if (payload === undefined) {
      throw new RecipesFailure('invalid_response', 'The recipes service did not return JSON.');
    }
    return payload;
  }

  function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) {
      throw new RecipesFailure('invalid_response', 'The recipes service returned data this console cannot read.');
    }
    return result.data;
  }

  const versions = (include: readonly string[] | undefined) => {
    const query = new URLSearchParams();
    for (const version of include ?? []) query.append('include', version);
    return query.size ? `?${query}` : '';
  };

  async function run(operation: RecipesOperation): Promise<unknown> {
    if (operation.action === 'options') {
      return parse(recipeOptionsSchema, await call(`/recipes/options${versions(operation.include)}`));
    }
    if (operation.action === 'match') {
      return parse(
        recipeMatchSchema,
        await call(`/recipes/match${versions(operation.include)}`, operation.selection),
      );
    }
    const { selection, edits } = operation;
    const review = parse(recipeReviewSchema, await call('/recipes/review', {
      ...selection,
      entryId: operation.entryId,
      ...(edits ? { edits } : {}),
      ...(operation.expectedReviewDigest ? { expectedReviewDigest: operation.expectedReviewDigest } : {}),
    }));
    // The service renders for the project it was asked about. Confirm it, and
    // that the reviewer's own edits are what came back, before the dialog shows
    // an object the dashboard would then dry-run and create.
    const { metadata, spec } = review.manifest;
    if (selection.project === '' || metadata.namespace !== selection.project) {
      throw new RecipesFailure('invalid_response', 'The review is for a different project than the one selected.');
    }
    if (edits) {
      const uri = z.object({ model: z.object({ uri: z.string() }) }).safeParse(spec);
      if (metadata.name !== edits.name || !uri.success || uri.data.model.uri !== edits.uri) {
        throw new RecipesFailure('invalid_response', 'The deployment name or model location changed during review.');
      }
    }
    return review;
  }

  return {
    /** Whether a service is configured at all. */
    configured: service !== null,

    /**
     * What the site may be told, or null.
     *
     * Null covers every case where there is nothing to offer: no service, no
     * access for this user, no answer, or a service that cannot match. The site
     * then shows nothing rather than a control it cannot honour. A failure is not
     * remembered, so the next probe tries again.
     */
    async offer(): Promise<RecipesCapabilities | null> {
      if (service === null) return null;
      if (offer !== null && Date.now() - offer.at < OFFER_TTL_MS) return offer.value;
      offerInFlight ??= (async () => {
        try {
          const capabilities = parse(serviceCapabilitiesSchema, await call('/capabilities'));
          const value = capabilities.match.available
            ? {
              match: capabilities.match,
              liveReview: capabilities.liveReview,
              deployableTargets: capabilities.deployableTargets,
            }
            : null;
          offer = { at: Date.now(), value };
          return value;
        } catch {
          return null;
        }
      })().finally(() => { offerInFlight = null; });
      return offerInFlight;
    },

    async execute(raw: unknown): Promise<unknown> {
      const operation = recipesOperationSchema.parse(raw);
      if (inFlight >= MAX_IN_FLIGHT) {
        throw new RecipesFailure('too_many_requests', 'Too many recipe requests are running. Try again shortly.');
      }
      inFlight += 1;
      try {
        return await run(operation);
      } finally {
        inFlight -= 1;
      }
    },
  };
}

export type RecipesRelay = ReturnType<typeof createRecipesRelay>;
