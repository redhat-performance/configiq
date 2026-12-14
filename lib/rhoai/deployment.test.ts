import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '@/lib/api/model-info';
import {
  buildAggregatedService, deploymentIntentSchema, modelFactsFromInfo, needsModelFacts,
  type DeploymentIntent,
} from './deployment';
import { createDeploymentOperations } from './operations';

const resolved = (value: number | string | boolean) => ({ value, source: 'evaluated' as const });
const intent = () => ({
  namespace: 'models', name: 'qwen', modelUri: 'hf://Qwen/Qwen3-8B',
  image: `registry.example.com/vllm@sha256:${'a'.repeat(64)}`,
  gpuResource: 'nvidia.com/gpu', nodeSelector: { 'nvidia.com/gpu.product': 'NVIDIA-H200' },
  cpu: 8, memoryGi: 32,
  engine: {
    model: 'Qwen/Qwen3-8B', backend: 'vllm', backend_version: '0.16.0', mode: 'agg',
    agg: {
      replicas: resolved(2), tensor_parallel_size: resolved(4),
      pipeline_parallel_size: resolved(1), max_model_len: resolved(8192),
      enable_prefix_caching: resolved(true), extra_args: [], env: {},
    },
    prefill: null, decode: null, router: null,
  },
});
const denseFacts = {
  model: 'Qwen/Qwen3-32B',
  isMoe: false,
  architecture: 'Qwen3ForCausalLM',
  source: 'resolved' as const,
};

/** The live failure: a dense model evaluated with TP=2 and ETP=EP=1. */
function qwen32bIntent(): DeploymentIntent {
  const input = deploymentIntentSchema.parse(intent());
  input.engine.model = 'Qwen/Qwen3-32B';
  input.modelUri = 'hf://Qwen/Qwen3-32B';
  const agg = input.engine.agg!;
  agg.tensor_parallel_size = resolved(2);
  agg.moe_tensor_parallel_size = resolved(1);
  agg.moe_expert_parallel_size = resolved(1);
  return input;
}

afterEach(() => vi.useRealTimers());

describe('aggregated LLMInferenceService mapping', () => {
  it.each([
    'vllm/vllm-openai:latest',
    'docker.io/vllm/vllm-openai:v0.32.0',
    'registry.example.com:5000/team/vllm:test_1',
    `registry.example.com/vllm@sha256:${'a'.repeat(64)}`,
    `registry.example.com/vllm:v0.32.0@sha256:${'a'.repeat(64)}`,
  ])('preserves an explicit image reference: %s', image => {
    expect(buildAggregatedService({ ...intent(), image }).spec.template.containers[0].image).toBe(image);
  });
  it.each(['', 'vllm/vllm-openai', 'https://docker.io/vllm/vllm-openai:latest',
    'vllm/vllm-openai@sha256:1234', 'vllm/vllm-openai:bad tag', 'vllm/vllm-openai:$(id)'])(
    'rejects malformed image references with readable guidance: %s', image => {
      expect(() => buildAggregatedService({ ...intent(), image })).toThrow('Enter an image with a tag');
    },
  );
  it('copies evaluated replicas/TP and explicit deployment assumptions without a prefill pool', () => {
    const service = buildAggregatedService(intent());
    expect(service.apiVersion).toBe('serving.kserve.io/v1alpha2');
    expect(service.spec.replicas).toBe(2);
    expect(service.spec.parallelism.tensor).toBe(4);
    expect(service.spec).not.toHaveProperty('prefill');
    expect(service.spec.template.containers[0].resources.limits).toEqual({
      cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '4',
    });
    expect(service.spec.template.containers[0].env[0].value).toBe('--max-model-len 8192 --enable-prefix-caching');
  });
  it('rejects disaggregation without falling back to aggregated', () => {
    const input = intent(); input.engine.mode = 'disagg';
    expect(() => buildAggregatedService(input)).toThrow('Disaggregated');
  });
  it('rejects unsupported mappings and unsafe template arguments', () => {
    const input = intent();
    input.engine.agg.pipeline_parallel_size = resolved(2);
    expect(() => buildAggregatedService(input)).toThrow('pipeline_parallel_size');
    input.engine.agg.pipeline_parallel_size = resolved(1);
    input.engine.agg.max_model_len = resolved('$(id)');
    expect(() => buildAggregatedService(input)).toThrow('Unsupported value');
    input.engine.agg.max_model_len = resolved(8192);
    input.engine.agg.tensor_parallel_size = resolved(0);
    expect(() => buildAggregatedService(input)).toThrow('resolved positive');
  });
});

describe('model facts travelling with the result', () => {
  const info = (overrides: Partial<ModelInfo> = {}): ModelInfo => ({
    model: 'Qwen/Qwen3-32B',
    available: true,
    isMoe: false,
    architecture: 'Qwen3ForCausalLM',
    source: 'resolved' as const,
    reason: null,
    ...overrides,
  });

  it('maps an available snapshot to the intent field without a second lookup', () => {
    expect(modelFactsFromInfo(info())).toEqual(denseFacts);
  });

  it('maps a supplied-config snapshot and keeps its provenance', () => {
    expect(modelFactsFromInfo(info({ source: 'supplied-config' }))?.source)
      .toBe('supplied-config');
  });

  it('never turns an unavailable answer into a dense model', () => {
    expect(modelFactsFromInfo(info({
      available: false, isMoe: null, architecture: null, source: null,
      reason: 'config.json could not be downloaded',
    }))).toBeNull();
    expect(modelFactsFromInfo(null)).toBeNull();
  });

  it('requires every fact the mapper consumes', () => {
    expect(modelFactsFromInfo(info({ architecture: null }))).toBeNull();
    expect(modelFactsFromInfo(info({ isMoe: null }))).toBeNull();
  });
});

describe('expert-parallel applicability', () => {
  it('accepts a dense model whose expert fields are inapplicable without changing TP', () => {
    const input = qwen32bIntent();
    input.modelFacts = denseFacts;
    const service = buildAggregatedService(input);
    expect(service.spec.parallelism.tensor).toBe(2);
    expect(service.spec.template.containers[0].resources.limits['nvidia.com/gpu']).toBe('2');
    expect(service.spec.template.containers[0].env[0].value).not.toMatch(/moe|expert/);
  });

  it('rejects expert parallelism on a dense model as an unproven translation', () => {
    const input = qwen32bIntent();
    input.modelFacts = denseFacts;
    input.engine.agg!.moe_expert_parallel_size = resolved(2);
    expect(() => buildAggregatedService(input)).toThrow(/no proven translation/);
  });

  it('rejects a non-neutral expert tensor width on a dense model', () => {
    const input = qwen32bIntent();
    input.modelFacts = denseFacts;
    input.engine.agg!.moe_tensor_parallel_size = resolved(3);
    expect(() => buildAggregatedService(input)).toThrow(/no proven translation/);
  });

  it('keeps rejecting an unsupported expert tensor layout for a MoE model', () => {
    const input = qwen32bIntent();
    input.modelFacts = { ...denseFacts, isMoe: true, architecture: 'Qwen3MoeForCausalLM' };
    expect(() => buildAggregatedService(input)).toThrow(/Expert tensor parallelism/);
  });

  it('keeps rejecting expert parallelism beyond one for a MoE model', () => {
    const input = qwen32bIntent();
    input.modelFacts = { ...denseFacts, isMoe: true, architecture: 'Qwen3MoeForCausalLM' };
    input.engine.agg!.moe_tensor_parallel_size = resolved(2);
    input.engine.agg!.moe_expert_parallel_size = resolved(2);
    expect(() => buildAggregatedService(input)).toThrow(/Expert parallelism \(2\) beyond 1/);
  });

  it('keeps the supported MoE layout without requiring facts', () => {
    const input = qwen32bIntent();
    input.engine.agg!.moe_tensor_parallel_size = resolved(2);
    expect(needsModelFacts(input)).toBe(false);
    expect(() => buildAggregatedService(input)).not.toThrow();
  });

  it('refuses to infer dense when facts are unavailable', () => {
    const input = qwen32bIntent();
    expect(needsModelFacts(input)).toBe(true);
    expect(() => buildAggregatedService(input)).toThrow(/no model architecture facts/);
  });

  it('refuses facts that describe a different model', () => {
    const input = qwen32bIntent();
    input.modelFacts = { ...denseFacts, model: 'Other/Model' };
    expect(() => buildAggregatedService(input)).toThrow(/facts are for Other\/Model/);
  });
});

function harness() {
  let permitted = true;
  const request = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
    const path = String(url);
    let value: unknown = {};
    if (path.endsWith('selfsubjectaccessreviews')) value = { status: { allowed: permitted } };
    else if (path.endsWith('/v1alpha2')) value = { resources: [{ name: 'llminferenceservices' }] };
    else if (path.endsWith('/projects')) value = { items: [{ metadata: { name: 'models' } }] };
    else if (options?.method === 'POST') value = {
      metadata: { name: 'qwen', namespace: 'models', uid: 'created-uid' },
    };
    else value = { metadata: { uid: 'created-uid' }, status: { conditions: [{ type: 'Ready', status: 'False' }] } };
    return Response.json(value);
  });
  const operations = createDeploymentOperations(request);
  return { request, operations, revoke: () => { permitted = false; } };
}

describe('dashboard deployment operations', () => {
  it('reviews with dry-run, creates only on submit, and consumes the review once', async () => {
    const { operations, request } = harness();
    expect(await operations.capabilities()).toEqual({ deploy: true });
    const review = await operations.execute({ action: 'review', intent: intent() }) as { reviewId: string };
    const writes = () => request.mock.calls.filter(([url]) => String(url).includes('/llminferenceservices'));
    expect(writes()).toHaveLength(1);
    expect(String(writes()[0][0])).toContain('dryRun=All');
    const receipt = await operations.execute({ action: 'submit', reviewId: review.reviewId });
    expect(receipt).toMatchObject({ uid: 'created-uid', state: 'Created' });
    expect(writes()).toHaveLength(2);
    expect(writes()[1][1]?.body).toBe(writes()[0][1]?.body);
    await expect(operations.execute({ action: 'submit', reviewId: review.reviewId })).rejects.toThrow('already submitted');
    expect(writes()).toHaveLength(2);
  });
  it('records why a dense model did not map its expert fields', async () => {
    const { operations } = harness();
    const input = qwen32bIntent();
    input.modelFacts = denseFacts;
    const review = await operations.execute({ action: 'review', intent: input }) as { warnings: string[] };
    expect(review.warnings[0]).toContain('Qwen3ForCausalLM is dense');
    expect(review.warnings[0]).toContain('were not mapped');
  });
  it('rechecks permission at submit and rejects expired reviews', async () => {
    const { operations, revoke } = harness();
    const review = await operations.execute({ action: 'review', intent: intent() }) as { reviewId: string };
    revoke();
    await expect(operations.execute({ action: 'submit', reviewId: review.reviewId })).rejects.toThrow('permission');
    const second = harness();
    vi.useFakeTimers();
    const stale = await second.operations.execute({ action: 'review', intent: intent() }) as { reviewId: string };
    vi.advanceTimersByTime(300_001);
    await expect(second.operations.execute({ action: 'submit', reviewId: stale.reviewId })).rejects.toThrow('expired');
  });
  it('surfaces status without treating creation as readiness and rejects replacement UIDs', async () => {
    const { operations } = harness();
    expect(await operations.execute({ action: 'status', namespace: 'models', name: 'qwen', uid: 'created-uid' }))
      .toMatchObject({ conditions: [{ type: 'Ready', status: 'False' }] });
    await expect(operations.execute({ action: 'status', namespace: 'models', name: 'qwen', uid: 'old' }))
      .rejects.toThrow('replaced');
  });
  it('does not write a disaggregated request or return capabilities on discovery failure', async () => {
    const { operations, request } = harness();
    const input = intent(); input.engine.mode = 'disagg';
    await expect(operations.execute({ action: 'review', intent: input })).rejects.toThrow('Disaggregated');
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValue(new Error('Unavailable'));
    expect(await operations.capabilities()).toEqual({ deploy: false });
  });
});
