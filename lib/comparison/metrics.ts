import { backendDisplayLabel } from '../backend-labels'
import { normalizeSimulatorLabel } from '../simulator-ids'
import type { ComparisonEntry } from './types'

export type ComparisonSection = 'deployment' | 'performance' | 'memory' | 'cost'

export interface ComparisonMetric {
  id: string
  section: ComparisonSection
  label: string
  /** Numeric metrics can show a delta against the chosen baseline. */
  kind: 'number' | 'text'
  value: (entry: ComparisonEntry) => number | string | null
  /** Decimal places for a numeric value. */
  digits?: number
  /** Replaces the default number formatting, such as a compact currency. */
  formatter?: (value: number) => string
}

function phaseLabel(phase: { tp: number; pp: number; workers: number }): string {
  const parallel = phase.pp > 1 ? `tp${phase.tp}·pp${phase.pp}` : `tp${phase.tp}`;
  return `${phase.workers}× ${parallel}`;
}

export function topologyLabel(entry: ComparisonEntry): string {
  const { topology } = entry
  if (entry.mode === 'disagg' && topology.prefill && topology.decode) {
    return `${phaseLabel(topology.prefill)} prefill + ${phaseLabel(topology.decode)} decode`;
  }
  if (topology.tp == null) return 'not reported'
  const replicas = topology.replicas ?? 1
  const parallel = (topology.pp ?? 1) > 1 ? `tp${topology.tp}·pp${topology.pp}` : `tp${topology.tp}`
  return `${parallel} · ${replicas} replica${replicas === 1 ? '' : 's'}`
}

export function workloadLabel(entry: ComparisonEntry): string {
  const { isl, osl, concurrency } = entry.workload
  const tokens = `ISL ${isl} · OSL ${osl}`
  if (entry.kind === 'candidate') return `${tokens} · load chosen by the sweep`
  if (entry.goal?.kind === 'throughput') {
    const replay = entry.demandReplay
    if (replay == null) return tokens
    const mean = formatNumber(replay.meanInFlight, 1)
    const basis = replay.basis === 'engine_in_flight' ? 'measured' : 'estimated'
    return `${tokens} · ${mean} mean in flight (${basis})`
  }
  return concurrency == null ? tokens : `${tokens} · ${concurrency} users`
}

/** Which page produced a saved snapshot. */
export function sourceLabel(entry: ComparisonEntry): string {
  if (entry.kind === 'candidate') return 'Pareto sweep candidate'
  return entry.goal == null ? 'Performance prediction' : 'Sizing recommendation'
}

/** A target keeps fractional input visible; an integer keeps grouped digits. */
function goalNumber(value: number): string {
  return Number.isInteger(value) ? formatNumber(value, 0) : String(value)
}

/** The target a sizing run was asked to meet; other entry kinds have none. */
export function sizingGoalLabel(entry: ComparisonEntry): string {
  if (entry.kind === 'candidate') return 'none — measured by the sweep'
  const goal = entry.goal
  if (goal == null) return '—'
  if (goal.kind === 'throughput') {
    return goal.targetRequestRate == null
      ? 'throughput target'
      : `${formatNumber(goal.targetRequestRate, 1)} req/s`
  }
  if (goal.kind === 'concurrency') {
    return goal.targetConcurrency == null
      ? 'concurrency target'
      : `${formatNumber(goal.targetConcurrency, 0)} concurrent sequences`
  }
  if (goal.targetRequestLatencyMs != null) {
    return `Request latency ≤ ${goalNumber(goal.targetRequestLatencyMs)} ms`
  }
  const bounds = [
    goal.targetTtftMs == null ? null : `TTFT ≤ ${goalNumber(goal.targetTtftMs)} ms`,
    goal.targetTpotMs == null ? null : `TPOT ≤ ${goalNumber(goal.targetTpotMs)} ms`,
  ].filter((value): value is string => value != null)
  return bounds.length > 0 ? bounds.join(' · ') : 'latency target'
}

export function precisionLabel(entry: ComparisonEntry): string {
  return `${entry.workload.weightPrecision} weights · ${entry.workload.kvPrecision} KV`
}

/**
 * The runtime that produced a result: simulator, serving backend, and the
 * engine release it reported.
 *
 * These three answer one question, so they share a row instead of repeating a
 * column header three times. The reported release wins over the version the
 * request pinned; when the two differ, the pinned version is named so the
 * snapshot does not hide the discrepancy.
 */
export function runtimeLabel(entry: ComparisonEntry): string {
  const simulator = simulatorLabel(entry)
  const reported = entry.engineVersion
  const requested = entry.backendVersion
  const engine = reported ?? requested
  const parts = [simulator]

  if (entry.backend == null) {
    parts.push('backend not reported')
    if (engine != null) parts.push(`engine ${engine}`)
  } else {
    const backend = backendDisplayLabel(entry.backend)
    parts.push(engine == null ? backend : `${backend} ${engine}`)
  }

  const runtime = parts.join(' · ')
  return reported != null && requested != null && reported !== requested
    ? `${runtime} (requested ${requested})`
    : runtime
}

export function modeLabel(entry: ComparisonEntry): string {
  if (entry.mode == null) return 'not reported'
  if (entry.mode === 'disagg') return 'disaggregated'
  if (entry.mode === 'agg') return 'aggregated'
  // A sweep may report a mode this build does not translate; show it verbatim
  // rather than calling it aggregated.
  return entry.mode
}

/**
 * How a saved cost figure was priced, in a few words. An entry with figures but
 * no record is the older per-GPU estimate, and says so; an entry with no figure
 * says why its path had no price when it recorded one.
 */
export function costBasisLabel(entry: ComparisonEntry, path: 'rented' | 'owned'): string | null {
  const basis = entry.costBasis
  if (basis == null) {
    const hasFigure = path === 'rented' ? entry.figures.cloudMonthlyUsd != null : entry.figures.selfHostedMonthlyUsd != null
    return hasFigure ? 'Legacy per-GPU estimate' : null
  }
  const priced = path === 'rented' ? basis.rented : basis.owned
  if (priced.status === 'unavailable') return `Unavailable: ${priced.detail}`
  if ('instances' in priced) {
    const instances = `${priced.instances} × ${priced.instanceName}`
    return `${instances} · ${priced.provider.toUpperCase()} · ${priced.billedGpus} GPUs billed${priced.source.stale ? ' · stale price' : ''}`
  }
  return `${priced.servers} × ${priced.gpusPerServer}-GPU server · ${priced.billedGpus} GPUs installed${priced.indicative ? ' · indicative price' : ''}${priced.source.stale ? ' · stale price' : ''}`
}

export function simulatorLabel(entry: ComparisonEntry): string {
  return normalizeSimulatorLabel(entry.simulator, entry.simulator)
}

export function formatNumber(value: number, digits = 1): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

/** Compact currency, matching the result tiles: $12.3K, $1.2M. */
export function formatUsd(value: number): string {
  const sign = value < 0 ? '-' : ''
  const absolute = Math.abs(value)
  if (absolute >= 1_000_000) return `${sign}$${formatNumber(absolute / 1_000_000, 1)}M`
  if (absolute >= 1_000) return `${sign}$${formatNumber(absolute / 1_000, 1)}K`
  return `${sign}$${formatNumber(absolute, 0)}`
}

export function formatMetric(metric: ComparisonMetric, value: number | string | null): string {
  if (value == null) return '—'
  if (typeof value === 'string') return value
  return metric.formatter ? metric.formatter(value) : formatNumber(value, metric.digits ?? 1)
}

/**
 * The table's rows, in reading order.
 *
 * Text rows describe the deployment; numeric rows carry the measurements the
 * comparison exists for. Each numeric row is also a CSV row, so the table and
 * the export cannot disagree about units or labels.
 */
export const COMPARISON_METRICS: readonly ComparisonMetric[] = [
  { id: 'source', section: 'deployment', label: 'Source', kind: 'text', value: sourceLabel },
  { id: 'model', section: 'deployment', label: 'Model', kind: 'text', value: entry => entry.model },
  { id: 'gpu', section: 'deployment', label: 'GPU system', kind: 'text', value: entry => entry.systemLabel },
  { id: 'runtime', section: 'deployment', label: 'Simulator / backend / engine', kind: 'text', value: runtimeLabel },
  { id: 'mode', section: 'deployment', label: 'Serving mode', kind: 'text', value: modeLabel },
  { id: 'workload', section: 'deployment', label: 'Workload', kind: 'text', value: workloadLabel },
  { id: 'goal', section: 'deployment', label: 'Sizing goal', kind: 'text', value: sizingGoalLabel },
  { id: 'precision', section: 'deployment', label: 'Precision', kind: 'text', value: precisionLabel },
  { id: 'topology', section: 'deployment', label: 'Topology', kind: 'text', value: topologyLabel },
  { id: 'gpus', section: 'performance', label: 'GPUs', kind: 'number', digits: 0, value: entry => entry.figures.gpus },
  { id: 'ttft', section: 'performance', label: 'TTFT (ms)', kind: 'number', digits: 1, value: entry => entry.figures.ttftMs },
  { id: 'tpot', section: 'performance', label: 'TPOT (ms)', kind: 'number', digits: 2, value: entry => entry.figures.tpotMs },
  { id: 'latency', section: 'performance', label: 'Request latency (ms)', kind: 'number', digits: 1, value: entry => entry.figures.requestLatencyMs },
  { id: 'throughput', section: 'performance', label: 'Throughput (tok/s)', kind: 'number', digits: 0, value: entry => entry.figures.tokensPerSecond },
  { id: 'per-gpu', section: 'performance', label: 'Throughput / GPU (tok/s)', kind: 'number', digits: 1, value: entry => entry.figures.tokensPerSecondPerGpu },
  { id: 'per-user', section: 'performance', label: 'Throughput / user (tok/s)', kind: 'number', digits: 1, value: entry => entry.figures.tokensPerSecondPerUser },
  { id: 'weights', section: 'memory', label: 'Weight memory (GB)', kind: 'number', digits: 1, value: entry => entry.figures.weightMemoryGb },
  { id: 'kv-request', section: 'memory', label: 'KV cache / request (MB)', kind: 'number', digits: 1, value: entry => entry.figures.kvCachePerRequestMb },
  { id: 'kv-used', section: 'memory', label: 'KV cache used (GB)', kind: 'number', digits: 1, value: entry => entry.figures.kvCacheUsedGb },
  { id: 'vram', section: 'memory', label: 'Total VRAM (GB)', kind: 'number', digits: 1, value: entry => entry.figures.totalVramGb },
  { id: 'rented-monthly', section: 'cost', label: 'Rented GPU cost / month', kind: 'number', formatter: formatUsd, value: entry => entry.figures.cloudMonthlyUsd },
  { id: 'rented-five-year', section: 'cost', label: 'Rented GPU cost / 5 years', kind: 'number', formatter: formatUsd, value: entry => entry.figures.cloudFiveYearUsd },
  { id: 'owned-monthly', section: 'cost', label: 'Purchased hardware cost / month', kind: 'number', formatter: formatUsd, value: entry => entry.figures.selfHostedMonthlyUsd },
  { id: 'owned-five-year', section: 'cost', label: 'Purchased hardware cost / 5 years', kind: 'number', formatter: formatUsd, value: entry => entry.figures.selfHostedFiveYearUsd },
  { id: 'rented-basis', section: 'cost', label: 'Rented basis', kind: 'text', value: entry => costBasisLabel(entry, 'rented') },
  { id: 'owned-basis', section: 'cost', label: 'Purchased basis', kind: 'text', value: entry => costBasisLabel(entry, 'owned') },
]

export const COMPARISON_SECTIONS: readonly { id: ComparisonSection; label: string }[] = [
  { id: 'deployment', label: 'Deployment' },
  { id: 'performance', label: 'Performance' },
  { id: 'memory', label: 'Memory' },
  { id: 'cost', label: 'Cost' },
]

export function metricsFor(section: ComparisonSection): ComparisonMetric[] {
  return COMPARISON_METRICS.filter(metric => metric.section === section)
}
