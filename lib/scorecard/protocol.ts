import type { DatasetConfiguration, DatasetRow } from '../validation/benchmark-types';
import type { ScorecardProtocol, ScorecardProtocolSubstitution, ScorecardSource } from './types';

/**
 * The measuring client's protocol, asked of BLIS as a workload preset.
 *
 * The sweep used to simulate "ten requests per concurrency slot, all starting
 * together". The measured runs follow a client's rules instead: GuideLLM ramps
 * its users up and ends the run by time; InferenceX sends a fixed number of
 * prompts. BLIS ships each client's rules as a preset, so the sweep names the
 * preset and fills the open fields from the run's own record. It never sets a
 * field the preset fixes.
 *
 * The record states neither a ramp-up, a warm-up nor a run length. Every value
 * filled in without a record is a named substitution on the point, and a value
 * that can be neither read nor inferred (the run window) sends the point with the
 * previous fixed request count, and says so.
 */

/** What `/predict` takes as `workload_protocol`. */
export interface WorkloadProtocolBody {
  name: 'guidellm-concurrent' | 'inferencex-serving';
  ramp_up_seconds?: number;
  duration_seconds?: number;
  warmup_seconds?: number;
  num_requests?: number;
}

export interface ProtocolPlan {
  /** The protocol to send, or null when the point is predicted with the fixed request count. */
  body: WorkloadProtocolBody | null;
  protocol: ScorecardProtocol;
}

/** The GuideLLM release the `guidellm-concurrent` preset reads its rules from. */
export const GUIDELLM_PRESET_RELEASE = '0.8.1';
/**
 * forge, the harness that produced the Red Hat runs, sets `rampup: 35` in its
 * standard workload profiles from 2026-09-22 (commit 3d8b5373, "standardize workload
 * timing") and still does at the head read on 2026-11-21:
 * https://github.com/openshift-psap/forge/blob/3d8b5373de12e7378b4c8283d7fefb2bd5491ea4/projects/rhaiis/orchestration/config.d/workloads.yaml
 * The record carries no date, so the GuideLLM release stands in for it: the runs of
 * 0.7.4 and 0.8.1 are the ones from that date on (issue #345's audit of the dataset).
 * Older releases ran with no ramp-up.
 */
export const RAMP_UP_FROM_GUIDELLM = '0.7.4';
export const FORGE_RAMP_UP_SECONDS = 35;
export const FORGE_RAMP_UP_SOURCE = 'openshift-psap/forge@3d8b5373 projects/rhaiis/orchestration/config.d/workloads.yaml';
/** InferenceX's client sends this many prompts per concurrency slot (benchmark-tmpl `num_prompts`). */
export const INFERENCEX_PROMPTS_PER_SLOT = 10;

function numeric(row: DatasetRow, key: string): number | null {
  const value = row[key];
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function releaseParts(version: string | null): number[] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Whether `version` is at least `floor`; false when the record names no release. */
function atLeast(version: string | null, floor: string): boolean {
  const have = releaseParts(version);
  const want = releaseParts(floor);
  if (!have || !want) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== want[index]) return have[index] > want[index];
  }
  return true;
}

/**
 * The measured window of a run, seconds: successful requests over the measured
 * request rate (GuideLLM's rate is over its window). Read per row and taken as
 * the median over the rows of one level; null when no row states both.
 */
export function inferredWindow(rows: readonly DatasetRow[]): { seconds: number; rows: number } | null {
  const windows: number[] = [];
  for (const row of rows) {
    const successful = numeric(row, 'successful_requests');
    const rate = numeric(row, 'measured rps');
    if (successful !== null && successful > 0 && rate !== null && rate > 0) windows.push(successful / rate);
  }
  return windows.length > 0 ? { seconds: median(windows), rows: windows.length } : null;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function guidellmPlan(
  levelRows: readonly DatasetRow[],
  values: DatasetConfiguration,
  shape: { isl: number; osl: number },
): ProtocolPlan {
  const substitutions: ScorecardProtocolSubstitution[] = [{
    field: 'lengths',
    recorded: null,
    simulated: `constant at the nominal values (${shape.isl} input, ${shape.osl} output tokens)`,
    basis: "the run's length distribution is not recorded; some forge profiles draw lengths from a distribution",
  }];
  const release = values.guidellm_version?.trim() || null;
  const releaseNumber = releaseParts(release)?.join('.') ?? null;
  if (releaseNumber !== GUIDELLM_PRESET_RELEASE) {
    substitutions.push({
      field: 'client',
      recorded: release ? `GuideLLM ${release}` : 'GuideLLM release not recorded',
      simulated: `GuideLLM ${GUIDELLM_PRESET_RELEASE} (the preset's client)`,
      basis: 'the preset models one GuideLLM release; other releases follow other client rules',
    });
  }

  const body: WorkloadProtocolBody = { name: 'guidellm-concurrent' };

  const window = inferredWindow(levelRows);
  if (!window) {
    // No run window can be read or inferred, so the preset has no run length and BLIS
    // would refuse it. The point keeps the previous protocol instead of being lost, and
    // says so.
    return {
      body: null,
      protocol: {
        preset: null,
        rampUpSeconds: null,
        durationSeconds: null,
        warmupSeconds: null,
        numRequests: null,
        substitutions: [...substitutions, {
          field: 'duration_seconds',
          recorded: null,
          simulated: 'ten requests per concurrency slot, all starting together',
          basis: 'no request rate recorded (successful_requests and measured rps state no window), so no window can be inferred; '
            + `the guidellm-concurrent preset is not asked for, and the point keeps the previous fixed request count`,
        }],
        reported: null,
      },
    };
  }
  body.duration_seconds = round3(window.seconds);
  substitutions.push({
    field: 'duration_seconds',
    recorded: null,
    simulated: body.duration_seconds,
    basis: `run length not recorded; the measured window, successful_requests / measured rps (median of ${window.rows} row${window.rows === 1 ? '' : 's'})`,
  });

  const ramps = atLeast(release, RAMP_UP_FROM_GUIDELLM);
  body.ramp_up_seconds = ramps ? FORGE_RAMP_UP_SECONDS : 0;
  substitutions.push({
    field: 'ramp_up_seconds',
    recorded: null,
    simulated: body.ramp_up_seconds,
    basis: ramps
      ? `ramp-up not recorded; ${FORGE_RAMP_UP_SECONDS} s, forge's setting from 2026-09-22 (${FORGE_RAMP_UP_SOURCE}), read from the GuideLLM release (${RAMP_UP_FROM_GUIDELLM} and later)`
      : release
        ? `ramp-up not recorded; none, forge set none before 2026-09-22 (GuideLLM before ${RAMP_UP_FROM_GUIDELLM})`
        : 'ramp-up not recorded and no client release to infer it from; none applied',
  });

  body.warmup_seconds = 0;
  substitutions.push({
    field: 'warmup_seconds',
    recorded: null,
    simulated: 0,
    basis: 'warm-up not recorded; none assumed, so the whole inferred window is measured (record requirements: configiq#345)',
  });

  const turns = numeric({ turns: values.turns }, 'turns');
  if (turns !== null && turns > 1) {
    substitutions.push({
      field: 'turns',
      recorded: turns,
      simulated: 1,
      basis: 'the preset starts independent requests, not sessions; each request carries the recorded lengths',
    });
  }

  return {
    body,
    protocol: {
      preset: body.name,
      rampUpSeconds: body.ramp_up_seconds ?? null,
      durationSeconds: body.duration_seconds ?? null,
      warmupSeconds: body.warmup_seconds ?? null,
      numRequests: null,
      substitutions,
      reported: null,
    },
  };
}

function inferencexPlan(concurrency: number): ProtocolPlan {
  const numRequests = INFERENCEX_PROMPTS_PER_SLOT * concurrency;
  return {
    body: { name: 'inferencex-serving', num_requests: numRequests },
    protocol: {
      preset: 'inferencex-serving',
      rampUpSeconds: null,
      durationSeconds: null,
      warmupSeconds: null,
      numRequests,
      substitutions: [{
        field: 'num_requests',
        recorded: null,
        simulated: numRequests,
        basis: `prompt count not recorded; ${INFERENCEX_PROMPTS_PER_SLOT} x concurrency, InferenceX's num_prompts`,
      }],
      reported: null,
    },
  };
}

/**
 * The protocol of one measured level.
 *
 * `levelRows` are the rows measured at this concurrency. A disaggregated run is
 * predicted with the fixed request count, because BLIS's presets describe one
 * closed-loop client against one pool; the point says so.
 */
export function planProtocol(input: {
  source: ScorecardSource;
  servingMode: 'agg' | 'disagg';
  concurrency: number;
  isl: number;
  osl: number;
  values: DatasetConfiguration;
  levelRows: readonly DatasetRow[];
}): ProtocolPlan {
  const preset = input.source === 'inferencex' ? 'inferencex-serving' : 'guidellm-concurrent';
  if (input.servingMode === 'disagg') {
    return {
      body: null,
      protocol: {
        preset: null,
        rampUpSeconds: null,
        durationSeconds: null,
        warmupSeconds: null,
        numRequests: null,
        substitutions: [{
          field: 'protocol',
          recorded: preset,
          simulated: 'ten requests per concurrency slot, all starting together',
          basis: 'BLIS takes no workload preset for a disaggregated prediction',
        }],
        reported: null,
      },
    };
  }
  return input.source === 'inferencex'
    ? inferencexPlan(input.concurrency)
    : guidellmPlan(input.levelRows, input.values, { isl: input.isl, osl: input.osl });
}
