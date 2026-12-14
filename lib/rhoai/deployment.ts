import { z } from 'zod';
import type { ModelInfo } from '@/lib/api/model-info';

const name = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const field = z.object({
  value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
  source: z.enum(['evaluated', 'requested', 'backend-default', 'not-modeled']),
}).strict();
const role = z.object({
  extra_args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
}).catchall(field);
const modelFacts = z.object({
  model: z.string().min(1),
  isMoe: z.boolean(),
  architecture: z.string().min(1),
  source: z.enum(['resolved', 'supplied-config']),
}).strict();

export type DeploymentModelFacts = z.infer<typeof modelFacts>;

/**
 * The intent's model-facts field from the snapshot an evaluated run returned.
 *
 * Returns null when the run reported no facts or could not resolve them. That
 * is deliberately not treated as dense: the caller decides whether the facts
 * are required and can then explain the unavailable answer instead of mapping
 * expert limits by assumption.
 */
export function modelFactsFromInfo(
  info: ModelInfo | null | undefined,
): DeploymentModelFacts | null {
  if (info == null || !info.available) return null;
  if (info.isMoe == null || info.architecture == null || info.source == null) return null;
  return {
    model: info.model,
    isMoe: info.isMoe,
    architecture: info.architecture,
    source: info.source,
  };
}

const repositoryPart = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const imageReference = new RegExp(
  `^${repositoryPart}(?::[0-9]+)?(?:/${repositoryPart})*`
  + '(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(?:@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$',
);

/** The mode is part of the contract even while only aggregated is implemented. */
export const deploymentIntentSchema = z.object({
  namespace: name,
  name,
  modelUri: z.string().regex(/^hf:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  image: z.string().trim().regex(imageReference,
    'Enter an image with a tag (for example vllm/vllm-openai:latest) or a full sha256 digest.'),
  gpuResource: z.string().regex(/^[a-z0-9.-]+\/[a-zA-Z0-9._-]+$/),
  nodeSelector: z.record(z.string(), z.string()),
  cpu: z.number().int().positive().max(1024),
  memoryGi: z.number().int().positive().max(16384),
  /**
   * Architecture facts the review resolved for `engine.model`. Optional so a
   * layout that maps without them keeps working; the mapper requires them only
   * when expert fields would otherwise decide whether the layout is supported.
   */
  modelFacts: modelFacts.optional(),
  engine: z.object({
    model: z.string().min(1),
    backend: z.string().min(1),
    backend_version: z.string().nullable(),
    mode: z.enum(['agg', 'disagg']),
    agg: role.nullable(),
    prefill: role.nullable(),
    decode: role.nullable(),
    router: z.unknown(),
  }).strict(),
}).strict();

export type DeploymentIntent = z.infer<typeof deploymentIntentSchema>;

const flags = new Set([
  'max_model_len', 'max_num_seqs', 'max_num_batched_tokens', 'block_size',
  'gpu_memory_utilization', 'enable_prefix_caching', 'enable_chunked_prefill',
  'kv_cache_dtype', 'quantization',
]);

/** A positive integer limit the mapper can use, or null when it cannot. */
function positiveInteger(entry: unknown): number | null {
  if (entry === null || typeof entry !== 'object' || !('source' in entry)) return null;
  const value = (entry as { value: unknown; source: unknown }).value;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A limit the run actually states, or undefined when it is null/unmodeled. */
function statedValue(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || !('source' in entry)) return undefined;
  const field = entry as { value: unknown; source: unknown };
  if (field.source === 'not-modeled' || field.value === null) return undefined;
  return field.value;
}

/**
 * Whether the evaluated expert fields would decide support without facts.
 *
 * A dense model's expert fields are inapplicable, so a layout that looks like a
 * MoE layout only because those fields are present needs authoritative
 * architecture facts. When the fields already match the only MoE mapping this
 * adapter implements, or are unmodeled, the existing mapping is unchanged.
 */
export function needsModelFacts(input: DeploymentIntent): boolean {
  const { engine } = input;
  if (engine.mode !== 'agg' || !engine.agg) return false;
  const tensor = positiveInteger(engine.agg.tensor_parallel_size);
  if (tensor === null) return false;
  const expertTensor = statedValue(engine.agg.moe_tensor_parallel_size);
  const expert = statedValue(engine.agg.moe_expert_parallel_size);
  return (expertTensor !== undefined && expertTensor !== tensor)
    || (expert !== undefined && expert !== 1);
}

/**
 * RHOAI v1alpha2 resource mapping, owned by the dashboard adapter.
 * No sizing: replicas and TP are copied from the evaluated engine section.
 */
export function buildAggregatedService(raw: unknown) {
  const input = deploymentIntentSchema.parse(raw);
  const { engine } = input;
  if (engine.mode !== 'agg') throw new Error('Disaggregated deployment is not implemented.');
  if (engine.backend !== 'vllm') throw new Error('This deployment adapter supports vLLM only.');
  if (!engine.agg || engine.prefill || engine.decode) throw new Error('Expected one aggregated role.');
  if (engine.router != null) throw new Error('Mapping an evaluated router configuration is not implemented.');
  if (input.modelUri !== `hf://${engine.model}`) throw new Error('Model URI must match the evaluated model.');
  const facts = input.modelFacts;
  if (facts && facts.model !== engine.model) {
    throw new Error(`Model architecture facts are for ${facts.model}, not ${engine.model}.`);
  }
  const limits = engine.agg;
  if (limits.extra_args.length || Object.keys(limits.env).length) {
    throw new Error('Custom engine arguments/environment are not supported by this adapter.');
  }
  function integer(key: string): number {
    const entry = limits[key];
    if (!entry || !('source' in entry) || entry.source === 'not-modeled'
      || typeof entry.value !== 'number' || !Number.isSafeInteger(entry.value) || entry.value < 1) {
      throw new Error(`A resolved positive ${key} is required.`);
    }
    return entry.value;
  }
  const replicas = integer('replicas');
  const tensor = integer('tensor_parallel_size');
  const args: string[] = [];
  for (const [key, entry] of Object.entries(limits)) {
    if (key === 'extra_args' || key === 'env' || key === 'replicas' || key === 'tensor_parallel_size') continue;
    if (!('source' in entry) || entry.value === null || entry.source === 'not-modeled') continue;
    if (key === 'moe_tensor_parallel_size' || key === 'moe_expert_parallel_size') {
      // These fields describe expert layers. A model verified to have no expert
      // layers cannot use a non-neutral value, so only the neutral state is
      // dropped; an active width would not be reproduced by this adapter and is
      // refused as an unproven translation, not as an invalid recommendation.
      // The classification comes from the deployment service's model
      // resolution, never from the model name.
      if (facts?.isMoe === false) {
        const value = statedValue(entry);
        const neutral = key === 'moe_expert_parallel_size'
          ? value === undefined || value === 1
          : value === undefined || value === 1 || value === tensor;
        if (!neutral) {
          throw new Error(
            `Model architecture ${facts.architecture} is dense, but the evaluated `
            + `layout sets ${key}=${String(entry.value)}. This adapter has no proven `
            + 'translation for a non-neutral expert field on a dense model.',
          );
        }
        continue;
      }
      const expected = key === 'moe_tensor_parallel_size' ? tensor : 1;
      if (entry.value !== expected) {
        if (!facts) {
          throw new Error(
            `The evaluated layout sets ${key}=${String(entry.value)} against `
            + `tensor_parallel_size=${tensor}, but the review has no model architecture `
            + `facts for ${engine.model} to show whether expert parallelism applies. `
            + 'Review again with model facts available.',
          );
        }
        throw new Error(key === 'moe_tensor_parallel_size'
          ? `Expert tensor parallelism (${String(entry.value)}) must equal tensor parallelism `
            + `(${tensor}); independent expert tensor parallelism is not implemented.`
          : `Expert parallelism (${String(entry.value)}) beyond 1 is not implemented.`);
      }
      continue;
    }
    if (['pipeline_parallel_size', 'data_parallel_size', 'context_parallel_size',
      'decode_context_parallel_size'].includes(key)) {
      if (entry.value !== 1) throw new Error(`${key} beyond 1 is not implemented.`);
      continue;
    }
    if (!flags.has(key)) throw new Error(`Unsupported resolved engine limit: ${key}`);
    // The installed template evaluates this environment string in a shell.
    // Only single safe tokens can cross that boundary.
    const value = String(entry.value);
    if (!/^[a-zA-Z0-9_.-]+$/.test(value)) throw new Error(`Unsupported value for ${key}`);
    const flag = key.replaceAll('_', '-');
    args.push(typeof entry.value === 'boolean'
      ? `--${entry.value ? '' : 'no-'}${flag}`
      : `--${flag} ${value}`);
  }
  const resources = {
    cpu: String(input.cpu), memory: `${input.memoryGi}Gi`, [input.gpuResource]: String(tensor),
  };
  return {
    apiVersion: 'serving.kserve.io/v1alpha2',
    kind: 'LLMInferenceService',
    metadata: {
      namespace: input.namespace, name: input.name,
      labels: { 'opendatahub.io/dashboard': 'true', 'app.kubernetes.io/managed-by': 'configiq' },
      annotations: { 'opendatahub.io/model-type': 'generative' },
    },
    spec: {
      model: { uri: input.modelUri, name: engine.model },
      replicas,
      parallelism: { tensor },
      template: {
        nodeSelector: input.nodeSelector,
        containers: [{
          name: 'main', image: input.image,
          resources: { requests: resources, limits: resources },
          env: [{ name: 'VLLM_ADDITIONAL_ARGS', value: args.join(' ') }],
        }],
      },
    },
  };
}

export type AggregatedService = ReturnType<typeof buildAggregatedService>;
