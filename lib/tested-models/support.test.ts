import { describe, expect, it } from 'vitest'
import type { CanonicalClassifierInput } from './types'
import type { RegistryCoverage } from './registry-types'
import { assessSupport, supportNote } from './support'

const effective: CanonicalClassifierInput['effective'] = {
  model_id: 'org/model',
  system_id: 'h200_sxm',
  backend: 'vllm',
  backend_version: '0.24.0',
  isl: 1000,
  osl: 1000,
  max_seq_len: null,
  prefill_max_seq_len: null,
  decode_max_seq_len: null,
  concurrency: 8,
  tp_size: 2,
  pp_size: 1,
  dp_size: 1,
  cp_size: 1,
  moe_tp_size: null,
  moe_ep_size: null,
  shared_prefix_tokens: 0,
  prefix_caching_enabled: false,
  weight_precision: 'FP16',
  kv_cache_precision: 'FP16',
  moe_quant_mode: null,
  gpu_memory_utilization: null,
  max_num_seqs: null,
  chunked_prefill_enabled: null,
  serving_mode: 'agg',
  replicas: 1,
  prefill: null,
  decode: null,
  encode: null,
}

const coverage: RegistryCoverage = {
  records: 600,
  concurrencyLevels: [4, 8, 16, 32],
  concurrencyLevelCount: 4,
  backendVersions: ['vLLM-0.24.0'],
  backends: ['vllm'],
  workloads: [
    { isl: 1000, osl: 1000, turns: 1 },
    { isl: 8000, osl: 1000, turns: 1 },
  ],
  tensorParallelSizes: [1, 2, 4],
}

function request(overrides: Partial<CanonicalClassifierInput['effective']> = {}) {
  return { effective: { ...effective, ...overrides } }
}

describe('assessSupport', () => {
  it('reports measured when every recorded dimension contains the request', () => {
    const support = assessSupport(request(), coverage)

    expect(support).toEqual({
      level: 'measured',
      distance: 0,
      drivers: [],
      ranges: {
        concurrency: { min: 4, max: 32 },
        sequence_length: { min: 2000, max: 9000 },
        tensor_parallel: { min: 1, max: 4 },
      },
      exact_workload_measured: true,
    })
  })

  it('calls twice the measured maximum concurrency far extrapolation', () => {
    const support = assessSupport(request({ concurrency: 64 }), coverage)

    expect(support.level).toBe('far_extrapolation')
    expect(support.distance).toBe(1)
    expect(support.drivers).toEqual([
      {
        dimension: 'concurrency',
        requested: 64,
        measuredMin: 4,
        measuredMax: 32,
        ratio: 2,
      },
    ])
    expect(support.exact_workload_measured).toBe(true)
  })

  it('keeps a modest overshoot near the boundary', () => {
    const support = assessSupport(request({ concurrency: 40 }), coverage)

    expect(support.level).toBe('near_extrapolation')
    expect(support.distance).toBe(0.25)
    expect(support.drivers[0]).toMatchObject({ dimension: 'concurrency', ratio: 1.25 })
  })

  it('treats a request below the measured minimum as near, however large the gap', () => {
    const support = assessSupport(request({ concurrency: 1 }), coverage)

    expect(support.level).toBe('near_extrapolation')
    // The gap is quantified on the driver; `distance` is above-maximum only.
    expect(support.distance).toBeNull()
    expect(support.drivers[0]).toMatchObject({
      dimension: 'concurrency',
      requested: 1,
      measuredMin: 4,
      ratio: 4,
    })
  })

  it('measures distance from above-maximum overshoots only', () => {
    // Concurrency 1 is 128× below the minimum while sequence length is only
    // 2× the maximum. Distance reports the overshoot (1), not 127, because
    // below-minimum ratios grow without bound as the request shrinks.
    const wideConcurrency: RegistryCoverage = {
      ...coverage,
      concurrencyLevels: [128, 256],
      concurrencyLevelCount: 2,
    }
    const support = assessSupport(
      request({ concurrency: 1, isl: 17000, osl: 1000 }),
      wideConcurrency,
    )

    expect(support.level).toBe('far_extrapolation')
    expect(support.distance).toBe(1)
    expect(support.drivers.find(driver => driver.dimension === 'concurrency')?.ratio).toBe(128)
  })

  it('leaves a zero-length request unquantified instead of non-finite', () => {
    const support = assessSupport(request({ isl: 0, osl: 0 }), coverage)

    expect(support.level).toBe('near_extrapolation')
    expect(support.distance).toBeNull()
    expect(support.drivers).toEqual([
      {
        dimension: 'sequence_length',
        requested: 0,
        measuredMin: 2000,
        measuredMax: 9000,
        ratio: null,
      },
    ])
    // JSON.stringify turns Infinity into null, so a finite check is the only
    // way to prove the response never carried a hidden non-finite distance.
    expect(JSON.stringify(support)).not.toContain('Infinity')
  })

  it('treats a tensor-parallel width beyond the measured maximum as far', () => {
    const support = assessSupport(request({ tp_size: 8 }), coverage)

    expect(support.level).toBe('far_extrapolation')
    expect(support.distance).toBe(1)
    expect(support.drivers).toEqual([
      {
        dimension: 'tensor_parallel',
        requested: 8,
        measuredMin: 1,
        measuredMax: 4,
        ratio: 2,
        measuredValues: [1, 2, 4],
      },
    ])
  })

  it('flags a tensor-parallel width that falls between measured widths', () => {
    const support = assessSupport(request({ tp_size: 3 }), coverage)

    expect(support.level).toBe('near_extrapolation')
    expect(support.drivers).toEqual([
      {
        dimension: 'tensor_parallel',
        requested: 3,
        measuredMin: 1,
        measuredMax: 4,
        ratio: 1,
        measuredValues: [1, 2, 4],
      },
    ])
    expect(supportNote(support)).toContain('Tensor parallel 3 was not measured (measured: 1, 2, 4).')
  })

  it('flags an unmeasured backend version family without inventing a distance', () => {
    const support = assessSupport(request({ backend_version: '0.33.0' }), coverage)

    expect(support.level).toBe('near_extrapolation')
    expect(support.distance).toBeNull()
    expect(support.drivers).toEqual([
      {
        dimension: 'backend_version',
        requested: 'vLLM-0.33',
        measuredMin: null,
        measuredMax: null,
        ratio: null,
        measuredValues: ['vLLM-0.24'],
      },
    ])
  })

  it('assesses only the dimensions a bundle records', () => {
    const liveBundle: RegistryCoverage = {
      records: 600,
      concurrencyLevels: [1, 2, 4, 8, 16],
      concurrencyLevelCount: 5,
      backendVersions: ['vLLM-0.24.0'],
      backends: ['vllm'],
    }
    const support = assessSupport(request({ concurrency: 8 }), liveBundle)

    expect(support.level).toBe('measured')
    expect(support.ranges).toEqual({ concurrency: { min: 1, max: 16 } })
    // Absence is not evidence that the exact shape was measured.
    expect(support.exact_workload_measured).toBeNull()
  })

  it('returns unknown without coverage or a pair envelope', () => {
    expect(assessSupport(request(), null).level).toBe('unknown')
    expect(assessSupport(null, coverage).level).toBe('unknown')
  })
})

describe('supportNote', () => {
  it('summarizes the ranges and the exact workload match', () => {
    expect(supportNote(assessSupport(request(), coverage))).toBe(
      'Measured concurrency 4–32, sequence length 2k–9k, tensor parallel 1–4. '
      + 'This request is inside every recorded range. This exact input/output shape was measured.',
    )
  })

  it('names the dimension and the overshoot that moved the request out', () => {
    const note = supportNote(assessSupport(request({ concurrency: 64 }), coverage))

    expect(note).toContain('Measured concurrency 4–32, sequence length 2k–9k, tensor parallel 1–4.')
    expect(note).toContain('Your concurrency (64) is 2× the measured maximum (32).')
  })

  it('describes an overshoot rather than a larger below-minimum ratio', () => {
    // Concurrency 1 is 4× below the minimum, a bigger raw ratio than the
    // sequence length overshoot. A below-minimum request asks for less load, so
    // the overshoot is the better explanation of why the request left coverage.
    const note = supportNote(assessSupport(
      request({ concurrency: 1, isl: 30000, osl: 1000 }),
      coverage,
    ))

    expect(note).toContain('Your sequence length (31k) is 3.4× the measured maximum (9k).')
    expect(note).not.toContain('below the measured minimum')
    expect(note).toContain('1 other dimension is also outside measured coverage.')
  })

  it('keeps an overshoot ahead of a larger below-minimum ratio across categories', () => {
    // Concurrency 1 is 128× below the minimum while sequence length is only
    // 2× the maximum. Category, not the raw ratio, must decide the sentence.
    const wideConcurrency: RegistryCoverage = {
      ...coverage,
      concurrencyLevels: [128, 256],
      concurrencyLevelCount: 2,
    }
    const note = supportNote(assessSupport(
      request({ concurrency: 1, isl: 17000, osl: 1000 }),
      wideConcurrency,
    ))

    expect(note).toContain('Your sequence length (18k) is 2× the measured maximum (9k).')
    expect(note).not.toContain('below the measured minimum')
  })

  it('does not claim an exact workload when only the sequence length is covered', () => {
    const note = supportNote(assessSupport(request({ isl: 2000, osl: 1000 }), coverage))

    expect(note).toContain('This exact input/output shape was not measured, only its sequence length.')
  })

  it('says nothing for unknown support', () => {
    expect(supportNote(assessSupport(request(), null))).toBeNull()
    expect(supportNote(null)).toBeNull()
  })
})
