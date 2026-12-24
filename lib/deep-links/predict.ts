import { z } from 'zod';
import {
  INFERENCE_BACKENDS,
  KV_PRECISIONS,
  LINK_VERSION,
  MAX_ID_LENGTH,
  MAX_SEQUENCE_LENGTH,
  SERVING_MODES,
  WEIGHT_PRECISIONS,
  defineLink,
  modelPath,
  nonNegativeInt,
  positiveInt,
  systemId,
  text,
  withProvenance,
  type LinkValues,
  type ParsedLink,
} from './common';

/**
 * Deep-link contract for `/predict`.
 *
 * Parameter names are the API field names, not UI labels, so a link stays
 * readable to anyone who knows the API. Every field is optional: a partial
 * link is valid, and anything absent keeps the recipient's own value.
 */

export {
  INFERENCE_BACKENDS,
  KV_PRECISIONS,
  LINK_VERSION,
  SERVING_MODES,
  WEIGHT_PRECISIONS,
};

/**
 * Weights quantisation schemes a MoE model can be run with, as the vLLM
 * override panel offers them.
 */
const MOE_QUANT_MODES = [
  'w4a16_mxfp4',
  'w4a8_mxfp4_mxfp8',
  'w4a16_mxfp4_cutlass',
  'w4a8_mxfp4_mxfp8_trtllm',
] as const;

/** A MoE weights quantisation scheme the override panel can select. */
export type MoeQuantMode = (typeof MOE_QUANT_MODES)[number];

/**
 * The panel's "model default" choice.
 *
 * Not a scheme the API accepts: it means the request omits `moe_quant_mode`, so
 * the simulator prices the weights quantisation the model itself reports. It is
 * the choice a model starts on, so a link leaves the field out rather than
 * encoding it.
 */
export const MOE_QUANT_AUTO = 'auto';

/** What the panel holds: a pinned scheme, or the model's own. */
export type MoeQuantChoice = MoeQuantMode | typeof MOE_QUANT_AUTO;

/**
 * What an absent `moePrecision` meant before the panel gained Auto.
 *
 * Every link built since states the choice explicitly, so only a link written
 * earlier leaves the field out, and it described the scheme the panel started
 * on then. Applying the current default to it would state a scheme the sender
 * never chose.
 */
export const MOE_QUANT_LEGACY_DEFAULT: MoeQuantMode = 'w4a16_mxfp4';

/** The choice a model starts on; an unlinked page falls back to it. */
export const DEFAULT_MOE_QUANT_MODE: MoeQuantChoice = MOE_QUANT_AUTO;

/** Every value `moePrecision` can carry, so a link states Auto explicitly. */
const MOE_QUANT_LINK_VALUES = [...MOE_QUANT_MODES, MOE_QUANT_AUTO] as const;

/**
 * The largest per-user request count the page accepts and a link carries.
 *
 * One bound for both, so a count the form shows can always be shared: the
 * handler stores anything above it as unset rather than letting a link drop a
 * value the page still displays.
 */
export const MAX_REQUESTS_PER_LOAD_UNIT = 1_000_000;

const FIELDS = {
  model: modelPath,
  system: systemId,
  testedOnly: z.enum(['on', 'off']),
  isl: positiveInt(MAX_SEQUENCE_LENGTH),
  osl: positiveInt(MAX_SEQUENCE_LENGTH),
  concurrency: positiveInt(1_000_000),
  backend: z.enum(INFERENCE_BACKENDS),
  backendVersion: text(MAX_ID_LENGTH),
  simulator: text(MAX_ID_LENGTH),
  servingMode: z.enum(SERVING_MODES),
  fabric: text(MAX_ID_LENGTH),
  tp: positiveInt(1024),
  pp: positiveInt(1024),
  weightPrecision: z.enum(WEIGHT_PRECISIONS),
  kvPrecision: z.enum(KV_PRECISIONS),
  maxModelLen: positiveInt(MAX_SEQUENCE_LENGTH),
  prefillMaxSeqLen: positiveInt(MAX_SEQUENCE_LENGTH),
  decodeMaxSeqLen: positiveInt(MAX_SEQUENCE_LENGTH),
  prefix: nonNegativeInt(MAX_SEQUENCE_LENGTH),
  // How many requests each concurrency slot sends against the same cached
  // prefix. Absent means the simulator runs one total request.
  requestsPerLoadUnit: positiveInt(MAX_REQUESTS_PER_LOAD_UNIT),
  maxNumSeqs: positiveInt(1_000_000),
  // The manual vLLM override panel. A view that pins chunked prefill is a
  // different view from one that leaves the backend to choose, so the choice
  // travels with the link; absent means the backend decides.
  chunkedPrefill: z.enum(['on', 'off']),
  gpuMemUtil: z.coerce.number().min(0.01).max(1),
  moeTp: positiveInt(1024),
  moeEp: positiveInt(1024),
  // MoE weights quantisation. Every link states it, including the model's own
  // scheme: a link written before the panel offered that choice omits it and
  // still means the scheme the panel started on then.
  moePrecision: z.enum(MOE_QUANT_LINK_VALUES),
  // Disaggregated runs configure each pool independently: a prefill pool and a
  // decode pool can differ in tensor/pipeline parallelism, workers, and batch.
  prefillTp: positiveInt(1024),
  prefillPp: positiveInt(1024),
  prefillWorkers: positiveInt(1024),
  prefillBatch: positiveInt(1_000_000),
  decodeTp: positiveInt(1024),
  decodePp: positiveInt(1024),
  decodeWorkers: positiveInt(1024),
  decodeBatch: positiveInt(1_000_000),
} as const;

export const predictLink = withProvenance(defineLink('/predict', FIELDS));

export type PredictLinkField = keyof typeof FIELDS;

export type PredictLinkValues = LinkValues<typeof FIELDS>;

export type ParsedPredictLink = ParsedLink<typeof FIELDS>;

/**
 * Parse a query string into link values.
 *
 * Each parameter is validated independently so one bad value (say `isl=abc`)
 * cannot discard the rest of an otherwise usable link. Unrecognised keys are
 * reported and ignored rather than being forwarded to the page.
 */
export const parsePredictLink = predictLink.parse;

/** Every value currently set, encoded as a shareable query string. */
export const buildPredictLink = predictLink.build;

/**
 * Remove values that equal the page's resolved defaults, so a link describes
 * the view rather than restating every default.
 */
export const omitDefaults = predictLink.omitDefaults;
