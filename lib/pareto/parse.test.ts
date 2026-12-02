import { describe, expect, it } from 'vitest';
import { parseCandidate, parseSweep } from './parse';

const ENGINE = {
  model: 'Qwen/Qwen3-32B',
  backend: 'vllm',
  backend_version: '0.31.0',
  mode: 'agg',
  agg: {
    replicas: { value: 1, source: 'evaluated' },
    tensor_parallel_size: { value: 2, source: 'evaluated' },
    pipeline_parallel_size: { value: 1, source: 'evaluated' },
    data_parallel_size: { value: 1, source: 'evaluated' },
    context_parallel_size: { value: 1, source: 'evaluated' },
    decode_context_parallel_size: { value: 1, source: 'evaluated' },
    moe_tensor_parallel_size: { value: 2, source: 'evaluated' },
    moe_expert_parallel_size: { value: 1, source: 'evaluated' },
    max_model_len: { value: 5000, source: 'evaluated' },
    max_num_seqs: { value: 128, source: 'evaluated' },
    max_num_batched_tokens: { value: 8192, source: 'evaluated' },
    block_size: { value: 64, source: 'evaluated' },
    gpu_memory_utilization: { value: 0.9, source: 'evaluated' },
    enable_prefix_caching: { value: true, source: 'evaluated' },
    enable_chunked_prefill: { value: null, source: 'not-modeled' },
    kv_cache_dtype: { value: null, source: 'not-modeled' },
    quantization: { value: null, source: 'not-modeled' },
    extra_args: [],
    env: {},
  },
  prefill: null,
  decode: null,
  router: null,
};

function candidateBody(overrides: Record<string, unknown> = {}) {
  return {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 2 },
    used_gpus: 2,
    ...overrides,
  };
}

describe('parseCandidate engine limits', () => {
  it('preserves the engine the candidate was evaluated with', () => {
    expect(parseCandidate(candidateBody({ engine: ENGINE }), 'aisim')?.engine).toEqual(ENGINE);
  });

  it('leaves a candidate without engine limits as null rather than inventing one', () => {
    expect(parseCandidate(candidateBody(), 'aisim')?.engine).toBeNull();
    expect(parseCandidate(candidateBody({ engine: { model: '' } }), 'aisim')?.engine).toBeNull();
  });
});

describe('parseSweep', () => {
  it('keeps the deployment modes the service reported', () => {
    expect(parseSweep({ modes_searched: ['agg', 'disagg'] })?.modesSearched).toEqual(['agg', 'disagg']);
    expect(parseSweep({ modes_searched: ['disagg'] })?.modesSearched).toEqual(['disagg']);
  });

  it('drops values outside the contract instead of forwarding them', () => {
    expect(parseSweep({ modes_searched: ['agg', 'pd', 3] })?.modesSearched).toEqual(['agg']);
  });

  it('reports no mode facts as null rather than inferring them', () => {
    expect(parseSweep({})?.modesSearched).toBeNull();
    expect(parseSweep({ modes_searched: null })?.modesSearched).toBeNull();
  });

  it('returns no sweep facts when the service sent none', () => {
    expect(parseSweep(null)).toBeNull();
  });
});
