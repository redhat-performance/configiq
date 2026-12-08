import { describe, expect, it } from 'vitest'
import {
  comparisonRequestsPerLoadUnit,
  measuredPoolTopology,
  gemmQuantMode,
  kvcacheQuantMode,
  perPoolBatch,
  predictionFabric,
  quantLabel,
  recordedSettings,
} from '../benchmark-predictions'
import type { DatasetConfiguration } from '../benchmark-types'

function configuration(overrides: Partial<DatasetConfiguration> = {}): DatasetConfiguration {
  return {
    measurement_source: null,
    benchmark_version: null,
    max_num_batched_tokens: null,
    pp: null,
    dp: null,
    ep: null,
    cp: null,
    moe_tp_size: null,
    moe_ep_size: null,
    moe_num_experts: null,
    moe_top_k: null,
    enable_expert_parallel: null,
    runtime_args: null,
    env_vars: null,
    guidellm_version: null,
    vllm_rocm_use_aiter: null,
    vllm_rocm_use_aiter_moe: null,
    vllm_rocm_use_aiter_moe_situv2: null,
    backend: 'vllm',
    backend_version: 'v0.31.0',
    precision: null,
    weight_quantization: null,
    kv_quantization: null,
    prefix_caching: null,
    prefix_tokens: null,
    prefix_count: null,
    max_seq_len: null,
    max_num_seqs: null,
    gpu_memory_utilization: null,
    chunked_prefill_enabled: null,
    spec_decoding: null,
    request_type: null,
    turns: null,
    tp_prefill: null,
    tp_decode: null,
    inferencex_topology: null,
    inferencex_curve: null,
    inferencex_offload: null,
    ...overrides,
  }
}

describe('measuredPoolTopology', () => {
  it('uses the decode width for both pools when the run is aggregated', () => {
    const topology = measuredPoolTopology(configuration(), 8)

    expect(topology).toEqual({
      prefillTp: 8,
      decodeTp: 8,
      prefillWorkers: 1,
      decodeWorkers: 1,
      known: false,
    })
  })

  it('reads per-pool widths and worker counts from a disaggregated run', () => {
    const topology = measuredPoolTopology(configuration({
      tp_prefill: '4',
      tp_decode: '8',
      inferencex_topology: 'disaggregated · multi-node · P TP4/EP2 · D TP8 · 12 GPUs · workers P2/D3',
    }), 8)

    expect(topology).toEqual({
      prefillTp: 4,
      decodeTp: 8,
      prefillWorkers: 2,
      decodeWorkers: 3,
      known: true,
    })
  })

  it('withholds comparability when a disaggregated run does not name workers', () => {
    const topology = measuredPoolTopology(configuration({
      tp_prefill: '4',
      tp_decode: '8',
      inferencex_topology: 'disaggregated · multi-node · P TP4 · D TP8',
    }), 8)

    expect(topology.known).toBe(false)
  })
})

describe('predictionFabric', () => {
  it('forwards a fabric only to a disaggregated simulator that consumes one', () => {
    expect(predictionFabric('disagg', true, 'roce-200g')).toBe('roce-200g')
    expect(predictionFabric('disagg', false, 'roce-200g')).toBeUndefined()
    expect(predictionFabric('agg', true, 'roce-200g')).toBeUndefined()
  })
})

describe('perPoolBatch', () => {
  it('divides measured concurrency across pool workers', () => {
    expect(perPoolBatch(25, 2)).toBe(13)
    expect(perPoolBatch(1, 4)).toBe(1)
  })
})

describe('comparisonRequestsPerLoadUnit', () => {
  it('keeps the full multiplier at ordinary concurrency', () => {
    expect(comparisonRequestsPerLoadUnit(8)).toBe(10)
    expect(comparisonRequestsPerLoadUnit(128)).toBe(10)
  })

  it('bounds simulated requests for a high-concurrency level', () => {
    expect(comparisonRequestsPerLoadUnit(512)).toBe(8)
    expect(comparisonRequestsPerLoadUnit(2048)).toBe(2)
    expect(Math.round(512 * comparisonRequestsPerLoadUnit(512))).toBe(4096)
    expect(Math.round(2048 * comparisonRequestsPerLoadUnit(2048))).toBe(4096)
  })

  it('never asks for fewer requests than the labeled concurrency slots', () => {
    expect(comparisonRequestsPerLoadUnit(8192)).toBe(1)
    expect(comparisonRequestsPerLoadUnit(1_000_000)).toBe(1)
    expect(comparisonRequestsPerLoadUnit(0)).toBe(10)
    expect(comparisonRequestsPerLoadUnit(Number.NaN)).toBe(10)
  })
})

describe('precision labels', () => {
  it('reads the labels the Benchmark comparison page reads', () => {
    expect(quantLabel('FP8-dynamic')).toBe('FP8')
    expect(quantLabel('nvfp4')).toBe('NVFP4')
    expect(quantLabel('fp4')).toBe('NVFP4')
    expect(quantLabel('mxfp4')).toBe('MXFP4')
    expect(quantLabel('bf16')).toBe('FP16')
    expect(quantLabel('unknown')).toBe('')
    expect(quantLabel(null)).toBe('')
  })

  it('sends a mode only where the label names one', () => {
    expect(gemmQuantMode('FP8')).toBe('fp8')
    expect(gemmQuantMode('FP16')).toBeUndefined()
    expect(kvcacheQuantMode('FP8')).toBe('fp8')
    expect(kvcacheQuantMode('INT8')).toBeUndefined()
  })
})

describe('recordedSettings', () => {
  it('sends the precision an InferenceX row records', () => {
    expect(recordedSettings(configuration({ precision: 'fp4' }), 'agg', 8)).toEqual({ gemm_quant_mode: 'nvfp4' })
  })

  it('prefers the recorded weight quantisation to the precision', () => {
    const settings = recordedSettings(configuration({ weight_quantization: 'fp8', precision: 'fp4' }), 'agg', 8)
    expect(settings.gemm_quant_mode).toBe('fp8')
  })

  it('sends nothing for a weight format the dataset marks unknown', () => {
    expect(recordedSettings(configuration({ weight_quantization: 'unknown', precision: 'auto' }), 'agg', 8)).toEqual({})
  })

  it('sends the KV precision the run recorded when it names a mode', () => {
    expect(recordedSettings(configuration({ kv_quantization: 'fp8' }), 'agg', 8)).toEqual({ kvcache_quant_mode: 'fp8' })
    expect(recordedSettings(configuration({ kv_quantization: 'nvfp4' }), 'agg', 8)).toEqual({ kvcache_quant_mode: 'nvfp4' })
  })

  it('leaves a KV precision the dataset does not name to the simulator default', () => {
    expect(recordedSettings(configuration({ kv_quantization: 'unknown' }), 'agg', 8)).toEqual({})
    expect(recordedSettings(configuration({ kv_quantization: 'auto' }), 'agg', 8)).toEqual({})
  })

  it('reads the expert-parallel width from the decode pool of an InferenceX topology', () => {
    const topology = 'aggregated · single-node · P TP8/EP8 · D TP8/EP8 · 8 GPUs'
    expect(recordedSettings(configuration({ inferencex_topology: topology }), 'agg', 8)).toEqual({ moe_ep_size: 8 })
  })

  it('prefers a recorded width to the topology and does not send a width of one', () => {
    expect(recordedSettings(configuration({ moe_ep_size: '4', inferencex_topology: 'D TP8/EP8' }), 'agg', 8)).toEqual({ moe_ep_size: 4 })
    expect(recordedSettings(configuration({ inferencex_topology: 'aggregated · P TP8/EP1 · D TP8/EP1' }), 'agg', 8)).toEqual({})
  })

  it('does not send a width that does not divide the tensor width', () => {
    // The request fixes attention DP at 1, so an expert width must divide tp.
    expect(recordedSettings(configuration({ moe_ep_size: '8' }), 'agg', 4)).toEqual({})
    expect(recordedSettings(configuration({ moe_ep_size: '6' }), 'agg', 8)).toEqual({})
  })

  it('does not give a disaggregated run one width for two pools', () => {
    const topology = 'disaggregated · P TP8/EP8 · D TP8/EP16 · workers P1/D1'
    expect(recordedSettings(configuration({ inferencex_topology: topology }), 'disagg', 8)).toEqual({})
  })

  it('sends nothing when the run recorded nothing', () => {
    expect(recordedSettings(configuration(), 'agg', 8)).toEqual({})
    expect(recordedSettings(null, 'agg', 8)).toEqual({})
  })
})
