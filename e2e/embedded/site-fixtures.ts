/**
 * The site's API answers for the embedded suite.
 *
 * These are fixtures at the HTTP boundary, not stand-ins for the code under
 * test: the page, the dialog, the bridge and the adapter are all real. The
 * catalog and predict responses are shaped like the service's, and
 * `deploy-artifact.json` is a captured `/deploy` response (see README.md).
 *
 * Values here are synthetic. Nothing in this file is a claim about a live
 * simulator or cluster.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const evaluated = (value: number | string | boolean) => ({ value, source: 'evaluated' as const })
const notModeled = () => ({ value: null, source: 'not-modeled' as const })

/** The engine section the captured artifact was rendered from. */
const engine = {
  model: 'Qwen/Qwen3-0.6B',
  backend: 'vllm',
  backend_version: '0.31.0',
  mode: 'agg',
  agg: {
    replicas: evaluated(1),
    tensor_parallel_size: evaluated(1),
    pipeline_parallel_size: evaluated(1),
    data_parallel_size: evaluated(1),
    context_parallel_size: notModeled(),
    decode_context_parallel_size: notModeled(),
    moe_tensor_parallel_size: evaluated(1),
    moe_expert_parallel_size: evaluated(1),
    max_model_len: evaluated(40960),
    max_num_seqs: evaluated(256),
    max_num_batched_tokens: evaluated(8192),
    block_size: evaluated(16),
    gpu_memory_utilization: evaluated(0.9),
    enable_prefix_caching: evaluated(true),
    enable_chunked_prefill: evaluated(false),
    kv_cache_dtype: evaluated('auto'),
    quantization: notModeled(),
    extra_args: [],
    env: {},
  },
  prefill: null,
  decode: null,
  router: null,
}

export const siteCatalog = {
  timeoutSeconds: 1,
  simulators: [{
    id: 'aisim',
    label: 'AISim',
    default: true,
    available: true,
    models: ['smoke/model'],
    systems: [{
      id: 'smoke-gpu',
      name: 'Smoke GPU',
      vendor: 'nvidia',
      architecture: 'Hopper',
      memory_bytes: 85_899_345_920,
      memory_bandwidth_bytes: 3_000_000_000_000,
      bf16_tflops: 1_000,
      gpus_per_node: 8,
    }],
    backends: [{
      id: 'vllm',
      aisimulate_id: 'vllm',
      versions: ['0.31.0'],
      default_version: '0.31.0',
      systems: { 'smoke-gpu': ['0.31.0'] },
      system_defaults: { 'smoke-gpu': { version: '0.31.0', memory_fraction: 0.9 } },
    }],
    networks: [],
    objectives: ['min_gpus', 'pareto'],
  }],
}

export const predictResponse = {
  status: 'success',
  simulator: 'aisim',
  backend_version: '0.31.0',
  memory_breakdown: {
    weights_bytes: 1_610_612_736,
    kv_cache_bytes: 2 * 1_073_741_824,
  },
  memory_pools: [{ role: 'colocated', budget_bytes: 77_309_411_328 }],
  ttft: 640,
  tpot: 24,
  tokens_per_second: 37.8,
  serving_config: {
    tensor_parallel_size: 1,
    max_model_len: 40960,
    max_num_seqs: 256,
    gpu_memory_utilization: 0.9,
    enable_chunked_prefill: false,
    enable_prefix_caching: true,
    quantization: 'auto',
  },
  engine,
}

/**
 * Two targets on purpose: the one this catalog marks as default is unavailable.
 *
 * That is what a deployment looks like when the service marks a target it
 * cannot reach here, and it is the case where a client must fall back to an
 * available target instead of offering the default's button. Which target a
 * real service marks as default is its own choice; this catalog is a fixture
 * for the fallback and says nothing about it.
 */
export const deployTargets = {
  targets: [
    {
      id: 'llm-d',
      name: 'llm-d kustomize overlays',
      description: 'Kustomize overlays for a llm-d deployment, rendered as files.',
      kind: 'kustomize',
      modes: ['agg', 'disagg'],
      backends: ['vllm'],
      engine_versions: ['0.31.0'],
      pins: { deployment_target: 'llm-d' },
      available: false,
      unavailable_reason: 'The llm-d generator is not installed in this deployment.',
      artifact_schema_version: '1',
      experimental: true,
      requires: [],
      model_sources: [],
      is_default: true,
    },
    {
      id: 'llminferenceservice',
      name: 'LLMInferenceService',
      description: 'One serving.kserve.io/v1alpha2 LLMInferenceService, ready for the platform controller.',
      kind: 'llminferenceservice',
      modes: ['agg', 'disagg'],
      backends: ['vllm'],
      engine_versions: [],
      pins: {
        deployment_target: 'llminferenceservice',
        api: 'serving.kserve.io/v1alpha2',
        engine: 'platform default (not pinned by this target)',
        accelerator_resource: 'nvidia.com/gpu',
      },
      available: true,
      unavailable_reason: null,
      artifact_schema_version: '1',
      experimental: true,
      requires: [{
        group: 'serving.kserve.io',
        version: 'v1alpha2',
        resource: 'llminferenceservices',
        purpose: 'creates the serving resource the platform reconciles',
      }],
      model_sources: [
        {
          id: 'pvc',
          acquisition: 'mount',
          verifiable: true,
          description: 'A persistent volume claim, mounted and read in place.',
        },
        {
          id: 'hf',
          acquisition: 'copy',
          verifiable: false,
          description: 'A Hugging Face repository, copied into the pod at startup.',
        },
      ],
      is_default: false,
    },
  ],
}

/** The captured `POST /deploy` response for the request this suite sends. */
export function deployArtifact(namespace?: unknown): Record<string, unknown> {
  const artifact = JSON.parse(readFileSync(join(process.cwd(), 'e2e/embedded/deploy-artifact.json'), 'utf8')) as Record<string, unknown>
  // The renderer names the namespace the request asked for; the capture recorded
  // the one it happened to be captured with. Replaying that verbatim would make
  // the live run depend on a cluster having a namespace of that exact name, so
  // the answer follows the request the way the real service does.
  if (typeof namespace === 'string' && namespace.length > 0) {
    const manifest = artifact.manifest as Record<string, unknown> | null
    if (manifest !== null && typeof manifest === 'object') {
      const metadata = manifest.metadata as Record<string, unknown>
      metadata.namespace = namespace
    }
  }
  return artifact
}

/** The manifest the captured response carries, for comparing against what is posted. */
export function deployedManifest(): Record<string, unknown> {
  const manifest = deployArtifact().manifest
  if (manifest === null || typeof manifest !== 'object') throw new Error('The captured artifact has no manifest.')
  return manifest as Record<string, unknown>
}
