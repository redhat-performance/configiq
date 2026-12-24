import { describe, expect, it } from 'vitest';
import { parseCandidate, parseDecisionFront, parseSweep } from './parse';

function frontBody(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    reason: null,
    epsilon: 0.05,
    points: [
      {
        name: 'candidate-000001',
        basis: 'simulated',
        estimated_because: null,
        excluded: null,
        fronts: {
          XI: { answered: true, estimated: false, on_front: true, front_score: 1 },
        },
      },
    ],
    certification: {
      available: true,
      alpha: 0.1,
      fronts: {
        XI: {
          bound: 0.9,
          training_pairs: 195,
          pairs: 2,
          certified: 1,
          coverage: 0.5,
          dominance_pairs: 1,
          certified_dominance: 1,
        },
      },
    },
    artifact: {
      dir: 'the shipped artifact',
      training_data_hash: 'sha256:abc',
      writer_commit: '519a9d96',
      role_counts: { fit: 10 },
      features: 28,
    },
    ...overrides,
  };
}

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

  it('keeps what a planned sweep reported it left out', () => {
    expect(
      parseSweep({
        max_trials: 728,
        evaluated: 252,
        skipped_exact: 165,
        skipped_screened: 311,
        skipped_unrun: 0,
        anchor_concurrency: [4, 32, 'x'],
      }),
    ).toMatchObject({
      maxTrials: 728,
      evaluated: 252,
      skippedExact: 165,
      skippedScreened: 311,
      skippedUnrun: 0,
      anchorConcurrency: [4, 32],
    });
  });

  it('reports no plan facts as null for a sampled sweep', () => {
    const sweep = parseSweep({ algorithm: 'random', evaluated: 20 });

    expect(sweep?.skippedExact).toBeNull();
    expect(sweep?.skippedScreened).toBeNull();
    expect(sweep?.skippedUnrun).toBeNull();
    expect(sweep?.anchorConcurrency).toBeNull();
  });

  it('reads the camelCase sweep the same-origin proxy forwards', () => {
    expect(
      parseSweep({
        maxTrials: 728,
        evaluated: 252,
        budgetExhausted: true,
        strictSla: true,
        algorithm: 'screened_enumeration',
        seed: 7,
        windowMinGpus: 1,
        windowMaxGpus: 8,
        modesSearched: ['agg', 'disagg', 'pd'],
        skippedExact: 165,
        skippedScreened: 311,
        skippedUnrun: 0,
        anchorConcurrency: [4, 32, 'x'],
      }),
    ).toEqual({
      maxTrials: 728,
      evaluated: 252,
      budgetExhausted: true,
      strictSla: true,
      algorithm: 'screened_enumeration',
      seed: 7,
      windowMinGpus: 1,
      windowMaxGpus: 8,
      modesSearched: ['agg', 'disagg'],
      skippedExact: 165,
      skippedScreened: 311,
      skippedUnrun: 0,
      anchorConcurrency: [4, 32],
    });
  });

  it('returns no sweep facts when the service sent none', () => {
    expect(parseSweep(null)).toBeNull();
  });
});

describe('parseDecisionFront', () => {
  it('keeps the points, scores, certification, and artifact the service reported', () => {
    const front = parseDecisionFront(frontBody());

    expect(front).not.toBeNull();
    expect(front!.available).toBe(true);
    expect(front!.epsilon).toBe(0.05);
    expect(front!.points[0].name).toBe('candidate-000001');
    expect(front!.points[0].basis).toBe('simulated');
    expect(front!.points[0].fronts.XI).toEqual({
      answered: true,
      estimated: false,
      on_front: true,
      front_score: 1,
    });
    expect(front!.certification?.fronts.XI).toMatchObject({
      pairs: 2,
      certified: 1,
      coverage: 0.5,
      certified_dominance: 1,
    });
    expect(front!.artifact?.writer_commit).toBe('519a9d96');
  });

  it('keeps an unavailable report, its code and its reason instead of inventing a prediction', () => {
    const front = parseDecisionFront({
      available: false,
      reason_code: 'case_not_covered',
      reason: 'The predicted frontier does not cover this model on this GPU.',
    });

    expect(front).toEqual({
      available: false,
      reason_code: 'case_not_covered',
      reason: 'The predicted frontier does not cover this model on this GPU.',
      epsilon: null,
      points: [],
      certification: null,
      artifact: null,
      extrapolated: false,
      dimensions: [],
      front_basis: null,
    });
  });

  it.each(['no_candidates', 'out_of_budget', 'timeout', 'failed'])(
    'reads the %s reason code',
    code => {
      expect(parseDecisionFront({ available: false, reason_code: code, reason: 'x' })?.reason_code)
        .toBe(code);
    },
  );

  it('tolerates a service that predates the reason code', () => {
    const front = parseDecisionFront({ available: false, reason: 'No prediction.' });

    expect(front).toMatchObject({ available: false, reason_code: 'failed', reason: 'No prediction.' });
  });

  it('reads a reason code it does not know as a generic failure', () => {
    expect(parseDecisionFront({ available: false, reason_code: 'quota_exceeded', reason: 'x' })?.reason_code)
      .toBe('failed');
    expect(parseDecisionFront({ available: false, reason_code: 7, reason: 'x' })?.reason_code)
      .toBe('failed');
  });

  it('carries no reason code on an available report', () => {
    const front = parseDecisionFront({
      available: true,
      reason_code: 'failed',
      epsilon: 0.05,
      points: [],
    });

    expect(front?.available).toBe(true);
    expect(front?.reason_code).toBeNull();
  });

  it('keeps the training-support caveat and dimension classes the service reported', () => {
    const front = parseDecisionFront(frontBody({
      extrapolated: true,
      dimensions: [
        { name: 'instances', class: 'c', note: 'not varied in training', values: { a: '1' } },
        { name: 'router', class: 'b' },
      ],
      front_basis: 'simulator',
    }));

    expect(front!.extrapolated).toBe(true);
    expect(front!.dimensions).toEqual([
      { name: 'instances', class: 'c', note: 'not varied in training' },
      { name: 'router', class: 'b', note: null },
    ]);
    expect(front!.front_basis).toBe('simulator');
  });

  it('reports no caveat when the report states none', () => {
    const front = parseDecisionFront(frontBody());

    expect(front!.extrapolated).toBe(false);
    expect(front!.dimensions).toEqual([]);
    expect(front!.front_basis).toBeNull();
  });

  it('refuses a dimension class it cannot explain', () => {
    expect(parseDecisionFront(frontBody({
      dimensions: [{ name: 'instances', class: 'd' }],
    }))).toBeNull();
    expect(parseDecisionFront(frontBody({ extrapolated: 'yes' }))).toBeNull();
  });

  it('returns null when the service sent no decision-stage report', () => {
    expect(parseDecisionFront(null)).toBeNull();
    expect(parseDecisionFront(undefined)).toBeNull();
  });

  it('refuses a report outside the contract instead of repairing it', () => {
    expect(parseDecisionFront({ available: true })).toBeNull();
    expect(parseDecisionFront(frontBody({ epsilon: '0.05' }))).toBeNull();
    expect(parseDecisionFront(frontBody({ points: 'many' }))).toBeNull();
    expect(parseDecisionFront(frontBody({
      points: [{
        name: '',
        basis: 'simulated',
        fronts: {},
      }],
    }))).toBeNull();
    expect(parseDecisionFront(frontBody({
      points: [{
        name: 'candidate-000001',
        basis: 'guessed',
        fronts: {},
      }],
    }))).toBeNull();
  });

  it('drops a membership that does not state a score rather than scoring it', () => {
    const front = parseDecisionFront(frontBody({
      points: [{
        name: 'candidate-000001',
        basis: 'simulated',
        fronts: { XI: { answered: true, on_front: true } },
      }],
    }));

    expect(front!.points[0].fronts).toEqual({});
  });
});
