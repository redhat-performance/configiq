import type { DatasetConfiguration } from './benchmark-types'

export type ServingMode = 'agg' | 'disagg'

export interface MeasuredPoolTopology {
  prefillTp: number
  decodeTp: number
  prefillWorkers: number
  decodeWorkers: number
  /** True when the measured run named both pools' tensor and worker widths. */
  known: boolean
}

function positiveInteger(value: string | null | undefined): number | null {
  const parsed = Number(value)
  return value && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Prefill/decode shape recorded by the measured run.
 *
 * InferenceX disaggregated rows record prefill and decode TP plus worker
 * counts; aggregated and Red Hat rows do not. Predictions use the recorded
 * pool widths so a disaggregated comparison does not silently run a different
 * topology, and `known` gates deltas when the measured shape is unavailable.
 */
export function measuredPoolTopology(
  configuration: DatasetConfiguration | null | undefined,
  decodeTpFallback: number,
): MeasuredPoolTopology {
  const fallback = Number.isFinite(decodeTpFallback) && decodeTpFallback > 0 ? decodeTpFallback : 1
  const decodeTp = positiveInteger(configuration?.tp_decode) ?? fallback
  const prefillTp = positiveInteger(configuration?.tp_prefill) ?? decodeTp
  const workers = /workers\s+P(\d+)\s*\/\s*D(\d+)/i.exec(configuration?.inferencex_topology ?? '')
  return {
    prefillTp,
    decodeTp,
    prefillWorkers: workers ? Math.max(1, Number(workers[1])) : 1,
    decodeWorkers: workers ? Math.max(1, Number(workers[2])) : 1,
    known: Boolean(workers) && decodeTp > 0 && prefillTp > 0,
  }
}

/**
 * Fabric to send with a prediction.
 *
 * A fabric is a disaggregated-serving input, and only simulators whose catalog
 * entry declares fabric support consume it. Forwarding one to a simulator that
 * rejects it would drop the whole prediction.
 */
export function predictionFabric(
  mode: ServingMode,
  requiresFabric: boolean,
  fabric: string,
): string | undefined {
  return mode === 'disagg' && requiresFabric && fabric ? fabric : undefined
}

/** Concurrency each pool worker receives for a measured total concurrency. */
export function perPoolBatch(concurrency: number, workers: number): number {
  return Math.max(1, Math.ceil(concurrency / Math.max(1, workers)))
}

/** Load multiplier the comparison page applies at ordinary concurrency. */
const COMPARISON_REQUESTS_PER_LOAD_UNIT = 10

/**
 * Ceiling on the simulated requests one comparison point may ask for.
 *
 * A fixed multiplier makes a high-concurrency level request thousands of
 * simulated requests at once, which risks a simulator's request cap dropping
 * the point. Bounding the product keeps every measured level plottable and
 * gives each point a comparable run size.
 */
const MAX_COMPARISON_REQUESTS_PER_POINT = 4096

/**
 * Requests-per-load-unit to send for one measured concurrency level.
 *
 * Scales the multiplier down as concurrency rises, but never below one request
 * per labeled concurrency slot. Above `MAX_COMPARISON_REQUESTS_PER_POINT` the
 * request count therefore equals concurrency; if that exceeds a simulator's own
 * limit, its explicit rejection is reported instead of plotting metrics for a
 * smaller run against the higher concurrency label.
 */
export function comparisonRequestsPerLoadUnit(concurrency: number): number {
  const level = Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1
  return Math.max(1, Math.min(COMPARISON_REQUESTS_PER_LOAD_UNIT, MAX_COMPARISON_REQUESTS_PER_POINT / level))
}

/**
 * Canonical weight or KV precision label of a recorded setting, or '' when it
 * names none. `fp4` is read as NVFP4, the only FP4 the simulators price.
 */
export function quantLabel(value: string | null | undefined): string {
  if (!value) return ''
  const token = value.toLocaleLowerCase().replace(/[\s_-]/g, '')
  if (token.includes('nvfp4')) return 'NVFP4'
  if (token.includes('mxfp4')) return 'MXFP4'
  if (token.includes('fp8')) return 'FP8'
  if (token.includes('int8')) return 'INT8'
  if (token.includes('int4')) return 'INT4'
  if (token.includes('fp4')) return 'NVFP4'
  if (token.includes('fp16') || token.includes('bf16')) return 'FP16'
  return ''
}

/** The `gemm_quant_mode` a weight precision label is sent as; none for the default format. */
export function gemmQuantMode(label: string): string | undefined {
  switch (label) {
    case 'FP8': return 'fp8'
    case 'INT8': return 'int8_wo'
    case 'INT4': return 'int4_wo'
    case 'MXFP4': return 'mxfp4'
    case 'NVFP4': return 'nvfp4'
    default: return undefined
  }
}

/** The `kvcache_quant_mode` a KV precision label is sent as; none for the default format. */
export function kvcacheQuantMode(label: string): string | undefined {
  switch (label) {
    case 'FP8': return 'fp8'
    case 'NVFP4': return 'nvfp4'
    default: return undefined
  }
}

/** The serving settings of a measured run that a prediction request can carry. */
export interface RecordedSettings {
  gemm_quant_mode?: string
  kvcache_quant_mode?: string
  moe_ep_size?: number
}

/**
 * Settings the measured run recorded, in the form `/predict` takes them.
 *
 * Weight precision follows the Benchmark comparison page, which reads the
 * recorded weight quantisation, else the run's precision. KV precision is the
 * recorded `kv_quantization`, sent under `kvcache_quant_mode` when it names a
 * format the API takes; an unrecorded or unnamed format is left to the
 * simulator's default rather than guessed. The expert-parallel width is the
 * recorded `moe_ep_size`, else the decode pool's `EP` in an InferenceX topology
 * ("D TP8/EP8"); an aggregated run has one pool, so that is the run's width. A
 * width of one is the default and is not sent. A disaggregated run is not given
 * a width: its pools have their own, and the request has no per-pool field for
 * it here.
 *
 * An expert-parallel width is sent only when it divides the tensor width. The
 * request fixes attention DP at 1, so a service that requires
 * `tp * attention_dp` to be a whole number of expert replicas refuses a width
 * that does not divide `tp`. Sending it would turn a measured run into an
 * unsupported point for a topology the dataset cannot reproduce with the
 * fields this request carries; omitting it lets the service resolve its own
 * default, which is the shape an aggregated run of that width can be run in.
 *
 * Only what the run recorded is sent. A setting left out is the simulator's
 * default, and a simulator that cannot honour one sent answers 422, which the
 * scorecard reports as unsupported.
 */
export function recordedSettings(
  configuration: DatasetConfiguration | null | undefined,
  servingMode: ServingMode,
  tp: number,
): RecordedSettings {
  const settings: RecordedSettings = {}
  const weights = gemmQuantMode(quantLabel(configuration?.weight_quantization ?? configuration?.precision))
  if (weights) settings.gemm_quant_mode = weights
  const kvCache = kvcacheQuantMode(quantLabel(configuration?.kv_quantization))
  if (kvCache) settings.kvcache_quant_mode = kvCache
  if (servingMode === 'agg') {
    const recorded = positiveInteger(configuration?.moe_ep_size)
    const decodeEp = /D\s*TP\d+\/EP(\d+)/i.exec(configuration?.inferencex_topology ?? '')
    const width = recorded ?? positiveInteger(decodeEp?.[1])
    if (width !== null && width > 1 && tp % width === 0) settings.moe_ep_size = width
  }
  return settings
}
