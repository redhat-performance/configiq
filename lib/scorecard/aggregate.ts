import { aggregateObservations, headToHead, signedRelativeError, type Observation } from './metrics';
import type { DatasetRow } from '@/lib/validation/benchmark-types';
import {
  SCORECARD_METRICS,
  SCORECARD_RELEASE_MATCH,
  type ScorecardCell,
  type ScorecardCoverage,
  type ScorecardHeadToHead,
  type ScorecardMetric,
  type ScorecardPoint,
  type ScorecardReleaseMatch,
  type ScorecardSource,
  type ScorecardSourceOverlap,
  type ScorecardTotal,
  type ScorecardTotalPredictedStatistic,
  PREDICTED_MEAN_FALLBACK,
  PREDICTED_MEDIAN,
} from './types';

/**
 * Fold point attempts into the two published views.
 *
 * Coverage is computed for the same slices as the error cells so a reader can
 * always ask "out of how many?" beside a number. Nothing is dropped: a point
 * the catalogue puts outside the comparison contributes to `ineligible`, a run
 * the catalogue says the simulator cannot model contributes to `unsupported`,
 * and one we failed to reach contributes to `inconclusive`.
 */

function included(point: ScorecardPoint, releaseMatch: ScorecardReleaseMatch): boolean {
  return releaseMatch === 'any' || point.releaseMatch;
}

/**
 * The measured series an observation belongs to.
 *
 * `configurationKey` names a runtime configuration, but that says nothing
 * about which model or GPU was measured, and the same configuration is
 * measured at several input/output lengths and parallel sizes. Each of those
 * is its own configuration for "one configuration, one vote": averaging two
 * models or two shapes into one vote would let one runtime configuration
 * dominate the statistic and would take a vote away from a series that was
 * measured on its own.
 */
function seriesKey(
  point: Pick<ScorecardPoint, 'configurationKey' | 'model' | 'accelerator' | 'isl' | 'osl' | 'tp'>,
): string {
  return [
    point.configurationKey,
    point.model,
    point.accelerator,
    point.isl,
    point.osl,
    point.tp,
  ].join('\u0000');
}

export function buildCoverage(points: readonly ScorecardPoint[]): ScorecardCoverage[] {
  const groups = new Map<string, ScorecardCoverage>();

  for (const point of points) {
    for (const releaseMatch of SCORECARD_RELEASE_MATCH) {
      if (!included(point, releaseMatch)) continue;
      const key = [point.simulator, point.source, point.model, point.accelerator, releaseMatch].join('\u0000');
      const group = groups.get(key) ?? {
        simulator: point.simulator,
        source: point.source,
        model: point.model,
        accelerator: point.accelerator,
        releaseMatch,
        supported: 0,
        unsupported: 0,
        inconclusive: 0,
        ineligible: 0,
        total: 0,
      };
      group[point.status] += 1;
      group.total += 1;
      groups.set(key, group);
    }
  }

  return [...groups.values()].sort(compareSlice);
}

/**
 * Count the (model, GPU) and (model, GPU, input, output) shapes that both
 * measured sources contain at least one row for.
 *
 * The scorecard's Venn counts pairs from `coverage`; this is the separate
 * workload question. Keeping it out of the per-simulator aggregate avoids
 * inflating coverage with rows no simulator ever saw, and lets the page say
 * plainly that overlapping pairs are not necessarily overlapping workloads.
 */
export function buildSourceOverlap(rows: readonly DatasetRow[]): ScorecardSourceOverlap {
  const pairs: Record<ScorecardSource, Set<string>> = { redhat: new Set(), inferencex: new Set() };
  const workloads: Record<ScorecardSource, Set<string>> = { redhat: new Set(), inferencex: new Set() };

  for (const row of rows) {
    const source: ScorecardSource = row.benchmark_source === 'inferencex' ? 'inferencex' : 'redhat';
    const model = textValue(row.model);
    const accelerator = textValue(row.accelerator);
    // A pair is shared when both sources measured the same model on the same
    // GPU, whether or not either recorded a usable workload shape.
    if (!model || !accelerator) continue;
    const pair = [model, accelerator].join('\u0000');
    pairs[source].add(pair);

    // A nonpositive length is the dataset's marker for variable-length
    // traffic, not a fixed shape. Two different mixes must not share a
    // workload just because both record the marker.
    const isl = positiveLength(row.isl);
    const osl = positiveLength(row.osl);
    if (isl === null || osl === null) continue;
    workloads[source].add([pair, isl, osl].join('\u0000'));
  }

  return {
    sharedPairs: sharedCount(pairs.redhat, pairs.inferencex),
    sharedWorkloads: sharedCount(workloads.redhat, workloads.inferencex),
  };
}

function textValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value.trim() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'bigint') return value.toString();
  return null;
}

/** A fixed token length, or null for a missing or variable-length marker. */
function positiveLength(value: unknown): string | null {
  const text = textValue(value);
  if (text === null) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed > 0 ? String(parsed) : null;
}

function sharedCount(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let shared = 0;
  for (const value of left) {
    if (right.has(value)) shared += 1;
  }
  return shared;
}

export function buildCells(points: readonly ScorecardPoint[]): ScorecardCell[] {
  const groups = new Map<string, { sample: ScorecardPoint; releaseMatch: ScorecardReleaseMatch; observations: Observation[] }>();

  for (const point of points) {
    if (point.status !== 'supported') continue;
    for (const releaseMatch of SCORECARD_RELEASE_MATCH) {
      if (!included(point, releaseMatch)) continue;
      for (const metric of SCORECARD_METRICS) {
        const key = [
          point.simulator,
          point.source,
          point.model,
          point.accelerator,
          point.workload,
          releaseMatch,
          metric,
        ].join('\u0000');
        const group = groups.get(key) ?? { sample: point, releaseMatch, observations: [] };
        if (point.measured && point.predicted) {
          const measuredMs = metric === 'ttft' ? point.measured.ttftMs : point.measured.tpotMs;
          const predictedMs = metric === 'ttft' ? point.predicted.ttftMs : point.predicted.tpotMs;
          if (measuredMs !== null) {
            group.observations.push({
              configurationKey: seriesKey(point),
              metric,
              measuredMs,
              predictedMs,
            });
          }
        }
        groups.set(key, group);
      }
    }
  }

  const cells: ScorecardCell[] = [];
  for (const group of groups.values()) {
    const stats = aggregateObservations(group.observations);
    if (!stats) continue;
    const sample = group.sample;
    const metric = group.observations[0].metric;
    const values: Record<'mape' | 'mdape' | 'p90' | 'bias', number> = {
      mape: stats.mape,
      mdape: stats.mdape,
      p90: stats.p90,
      bias: stats.bias,
    };
    for (const statistic of ['mape', 'mdape', 'p90', 'bias'] as const) {
      cells.push({
        simulator: sample.simulator,
        source: sample.source,
        model: sample.model,
        accelerator: sample.accelerator,
        workload: sample.workload,
        releaseMatch: group.releaseMatch,
        metric,
        statistic,
        value: values[statistic],
        configurations: stats.configurations,
        points: stats.points,
      });
    }
  }

  return cells.sort(compareSlice);
}

/**
 * Roll every measured configuration up to one number per simulator.
 *
 * A source-agnostic entry is published beside each per-source entry because the
 * page shows both: `all` is the mixed population, and a source entry is what a
 * reader sees after filtering. Neither can be derived from the other by
 * averaging, so both are computed here from the same observations.
 */
export function buildTotals(points: readonly ScorecardPoint[]): ScorecardTotal[] {
  interface Bucket {
    simulator: string;
    source: ScorecardSource | 'all';
    metric: ScorecardMetric;
    releaseMatch: ScorecardReleaseMatch;
    observations: Observation[];
    /** The statistics of the predictions behind the observations. */
    statistics: Set<string>;
    /** True when a counted point's prediction did not record its statistic. */
    unknownStatistic: boolean;
  }

  const buckets = new Map<string, Bucket>();
  for (const point of points) {
    if (point.status !== 'supported' || !point.measured || !point.predicted) continue;
    for (const releaseMatch of SCORECARD_RELEASE_MATCH) {
      if (!included(point, releaseMatch)) continue;
      for (const metric of SCORECARD_METRICS) {
        const measuredMs = metric === 'ttft' ? point.measured.ttftMs : point.measured.tpotMs;
        const predictedMs = metric === 'ttft' ? point.predicted.ttftMs : point.predicted.tpotMs;
        if (measuredMs === null) continue;
        for (const source of ['all', point.source] as const) {
          const key = [point.simulator, source, metric, releaseMatch].join('\u0000');
          const bucket = buckets.get(key) ?? {
            simulator: point.simulator,
            source,
            metric,
            releaseMatch,
            observations: [],
            statistics: new Set<string>(),
            unknownStatistic: false,
          };
          // Only a point the scoring path accepts says what the total is made of:
          // one whose measurement is below the floor is dropped from the
          // numbers, so its statistic must not label them. A prediction from a
          // snapshot that predates the field did not record which statistic it
          // scored; it takes part in the numbers but leaves the total with no
          // label, because the total then contains a contribution whose
          // statistic is unknown rather than one it can name.
          if (signedRelativeError(predictedMs, measuredMs, metric) !== null) {
            if (point.predicted.statistic) bucket.statistics.add(point.predicted.statistic);
            else bucket.unknownStatistic = true;
          }
          bucket.observations.push({
            configurationKey: seriesKey(point),
            metric,
            measuredMs,
            predictedMs,
          });
          buckets.set(key, bucket);
        }
      }
    }
  }

  const totals: ScorecardTotal[] = [];
  for (const bucket of buckets.values()) {
    const stats = aggregateObservations(bucket.observations);
    if (!stats) continue;
    const values: Record<'mape' | 'mdape' | 'p90' | 'bias', number> = {
      mape: stats.mape,
      mdape: stats.mdape,
      p90: stats.p90,
      bias: stats.bias,
    };
    for (const statistic of ['mape', 'mdape', 'p90', 'bias'] as const) {
      totals.push({
        simulator: bucket.simulator,
        source: bucket.source,
        metric: bucket.metric,
        releaseMatch: bucket.releaseMatch,
        statistic,
        value: values[statistic],
        configurations: stats.configurations,
        points: stats.points,
        predictedStatistic: bucket.unknownStatistic
          ? undefined
          : predictedStatisticOf(bucket.statistics),
      });
    }
  }

  return totals.sort((left, right) =>
    left.simulator.localeCompare(right.simulator)
    || left.source.localeCompare(right.source)
    || left.metric.localeCompare(right.metric)
    || left.releaseMatch.localeCompare(right.releaseMatch)
    || left.statistic.localeCompare(right.statistic));
}

function predictedStatisticOf(statistics: ReadonlySet<string>): ScorecardTotalPredictedStatistic | undefined {
  if (statistics.size === 0) return undefined;
  if (statistics.size === 1 && statistics.has(PREDICTED_MEDIAN)) return PREDICTED_MEDIAN;
  if (statistics.size === 1 && statistics.has(PREDICTED_MEAN_FALLBACK)) return PREDICTED_MEAN_FALLBACK;
  return 'mixed';
}

/** The paired view, in the artifact's own shape rather than the metrics module's. */
export function buildHeadToHead(points: readonly ScorecardPoint[]): ScorecardHeadToHead[] {
  return headToHead(points);
}

function compareSlice(left: ScorecardCell | ScorecardCoverage, right: ScorecardCell | ScorecardCoverage): number {
  return left.source.localeCompare(right.source)
    || left.accelerator.localeCompare(right.accelerator)
    || left.model.localeCompare(right.model)
    || left.simulator.localeCompare(right.simulator)
    || left.releaseMatch.localeCompare(right.releaseMatch)
    || ('workload' in left && 'workload' in right ? left.workload.localeCompare(right.workload) : 0)
    || ('metric' in left && 'metric' in right ? left.metric.localeCompare(right.metric) : 0)
    || ('statistic' in left && 'statistic' in right ? left.statistic.localeCompare(right.statistic) : 0);
}
