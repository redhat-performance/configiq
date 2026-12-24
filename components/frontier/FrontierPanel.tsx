'use client';

import * as React from 'react';
import {
  Button,
  Card,
  CardBody,
  CardTitle,
  EmptyState,
  EmptyStateBody,
  Label,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
} from '@patternfly/react-core';
import {
  Chart,
  ChartAxis,
  ChartLine,
  ChartScatter,
  ChartVoronoiContainer,
} from '@patternfly/react-charts/victory';
import CheckCircleIcon from '@patternfly/react-icons/dist/esm/icons/check-circle-icon';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import InfoCircleIcon from '@patternfly/react-icons/dist/esm/icons/info-circle-icon';
import { FieldHelp } from '@/components/ui/FieldHelp';
import { SaveToComparisonButton } from '@/components/comparison/SaveToComparisonButton';
import type { ComparisonEntry } from '@/lib/comparison/types';
import { isFeasibleCandidate } from '@/lib/pareto/candidate';
import { candidateDeployBlock } from '@/lib/pareto/deploy-target';
import { displayedFrontier } from '@/lib/pareto/frontier';
import { defaultTableRows } from '@/lib/pareto/table-rows';
import { describeCandidateId, displayCandidateName } from '@/lib/pareto/format';
import { candidateSaveBlock } from '@/lib/pareto/save-target';
import { RECOMMENDED_CANDIDATE_ID, isSizingProjection, resolveSelection, sweepCandidates } from '@/lib/pareto/recommendation';
import { describeFrontierDeployments, describeSweepCoverage } from '@/lib/pareto/sweep-caption';
import { topologySummary, xpydLabel } from '@/lib/pareto/recipe';
import type {
  Candidate,
  DecisionFrontMembership,
  DecisionFrontPoint,
  DecisionFrontReport,
  FrontierState,
} from '@/lib/types/pareto';

import styles from './FrontierPanel.module.css';

interface FrontierPanelProps {
  state: FrontierState;
  /** Display label of the GPU system the sweep was submitted for. */
  gpuLabel: string;
  /** Re-run only the Pareto sweep. */
  onRetry: () => void;
  retryDisabledReason?: string | null;
  /** Seconds elapsed since the sweep started, while it is loading. */
  elapsed?: number;
  /** Gateway timeout the sweep must finish inside, when known. */
  timeoutSeconds?: number | null;
  /**
   * Show the per-row action. The page decides: framed by a dashboard whose
   * capability reply allows a deployment, or standalone where the deployment can
   * render a manifest. False means no column at all.
   */
  deployEnabled?: boolean;
  /**
   * What the row action does. `deploy` creates the serving resource in a
   * dashboard; `download` offers the rendered manifest where there is no cluster
   * to create into. The page passes the same choice its header control follows,
   * so a row and the header never name different actions.
   */
  deployAction?: DeployAction;
  /** Open the row's action for a candidate. */
  onDeploy?: (candidate: Candidate) => void;
  /**
   * Build the comparison snapshot for a row. The save control lives here so a
   * row's save and the page-level save go through the same builder.
   */
  buildEntryFor?: (candidate: Candidate) => ComparisonEntry | null;
  /**
   * Why no action can be taken yet because the page is loading or the form
   * moved after the sweep. The page supplies it so its header action and these
   * row controls cannot disagree.
   */
  deployBlockedReason?: string | null;
  saveBlockedReason?: string | null;
  /**
   * Report the row the panel selects, so page-level actions act on the same
   * configuration the table shows. Null while the sweep has no rows yet.
   */
  onSelectionChange?: (candidateId: string | null) => void;
}

type AxisMode = 'throughput_per_user' | 'ttft';

// Categorical palette shared with the former /design reference. Frontier and
// feasible pass the dataviz contrast checks on a light surface.
const C_FRONTIER = 'var(--gc-link)';
const C_FEASIBLE = '#009596';
const C_SELECTED = 'var(--gc-warn)';
const C_RECOMMENDED = '#5752d1';

function throughputPerUser(candidate: Candidate): number | null {
  const value = candidate.objectives?.throughput_per_user;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function throughputPerGpu(candidate: Candidate): number | null {
  const value = candidate.objectives?.throughput_per_gpu;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function ttftOf(candidate: Candidate): number | null {
  const value = candidate.metrics.mean_ttft_ms ?? candidate.metrics.ttft_ms;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function tpotOf(candidate: Candidate): number | null {
  const value = candidate.metrics.mean_tpot_ms ?? candidate.metrics.tpot_ms;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function requestLatencyOf(candidate: Candidate): number | null {
  const value = candidate.metrics.mean_e2e_latency_ms ?? candidate.metrics.request_latency_ms;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * TTFT is minimized while throughput per GPU is maximized, which is the
 * opposite orientation from the server's (throughput per user, throughput per
 * GPU) Pareto view. The server view stays authoritative for its own axes; this
 * recomputation is only used when the user flips the x-axis to TTFT.
 */
function computeTtftFrontier(candidates: Candidate[]): Set<string> {
  const ids = new Set<string>();
  for (const a of candidates) {
    const ax = ttftOf(a);
    const ay = throughputPerGpu(a);
    if (ax == null || ay == null) continue;
    const dominated = candidates.some(b => {
      if (b === a) return false;
      const bx = ttftOf(b);
      const by = throughputPerGpu(b);
      if (bx == null || by == null) return false;
      return bx <= ax && by >= ay && (bx < ax || by > ay);
    });
    if (!dominated) ids.add(a.candidate_id);
  }
  return ids;
}

function fmt(n: number | null, digits = 1): string {
  if (n == null) return '—';
  return n.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtThousands(n: number | null): string {
  if (n == null) return '—';
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n)}`;
}

function candidateLabel(candidate: Candidate): string {
  const role = xpydLabel(candidate) ?? (candidate.mode === 'disagg' ? 'disagg' : 'agg');
  const label = `${role} · ${candidate.used_gpus ?? '?'} GPU`;
  return candidate.recommended ? `${label} · recommended` : label;
}

function useContainerWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = React.useRef<HTMLDivElement>(null);
  const [width, setWidth] = React.useState(640);
  React.useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width;
      if (next && next > 0) setWidth(Math.floor(next));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className={styles.legendItem}>
      <span className={styles.legendDot} style={{ background: color }} />
      <span>{label}</span>
    </span>
  );
}

interface FrontierChartProps {
  candidates: Candidate[];
  frontierIds: Set<string>;
  axisMode: AxisMode;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

interface ChartPoint {
  x: number;
  y: number;
  candidate: Candidate;
  name: string;
}

// The connector line plots the same points as the frontier scatter. Excluding it
// from voronoi resolution keeps each hover to one point, so the tooltip lists
// the point label once instead of once per data component at that coordinate.
const FRONTIER_LINE_NAME = 'frontier-line';

function FrontierChart({ candidates, frontierIds, axisMode, selectedId, onSelect }: FrontierChartProps) {
  const [wrapRef, width] = useContainerWidth();

  // The chart shows only candidates that actually produced a measurement.
  // Failed and timed-out attempts stay in the table behind a disclosure.
  const withObjectives = candidates.filter(c => c.objectives !== null && isFeasibleCandidate(c));

  const xOf = (candidate: Candidate): number | null =>
    axisMode === 'ttft' ? ttftOf(candidate) : throughputPerUser(candidate);

  const toPoint = (candidate: Candidate): ChartPoint | null => {
    const x = xOf(candidate);
    const y = throughputPerGpu(candidate);
    if (x == null || y == null) return null;
    const xLabel = axisMode === 'ttft' ? `${fmt(x, 0)} ms TTFT` : `${fmt(x, 0)} tok/s/user`;
    return {
      x,
      y,
      candidate,
      name: `${candidateLabel(candidate)} · ${xLabel} · ${fmtThousands(y)} tok/s/GPU`,
    };
  };

  const feasiblePoints = withObjectives.map(toPoint).filter((p): p is ChartPoint => p !== null);
  const frontierPoints = feasiblePoints
    .filter(point => frontierIds.has(point.candidate.candidate_id))
    .sort((a, b) => a.x - b.x);
  const feasibleOff = feasiblePoints.filter(point => !frontierIds.has(point.candidate.candidate_id));

  const xs = feasiblePoints.map(point => point.x);
  const ys = feasiblePoints.map(point => point.y);
  const xMin = xs.length ? Math.min(...xs) : 0;
  const xMax = xs.length ? Math.max(...xs) : 1;
  const yMin = ys.length ? Math.min(...ys) : 0;
  const yMax = ys.length ? Math.max(...ys) : 1;
  const xPad = Math.max((xMax - xMin) * 0.08, axisMode === 'ttft' ? 10 : 1);
  const yPad = Math.max((yMax - yMin) * 0.1, 1);
  const domain = {
    x: [Math.max(0, xMin - xPad), xMax + xPad] as [number, number],
    y: [Math.max(0, yMin - yPad), yMax + yPad] as [number, number],
  };

  const handlePointClick = (_: unknown, props: { datum?: ChartPoint }): string[] => {
    if (props.datum) onSelect(props.datum.candidate.candidate_id);
    return [];
  };

  return (
    <div ref={wrapRef} className={styles.chartWrap}>
      <Chart
        containerComponent={
          <ChartVoronoiContainer
            labels={({ datum }) => (datum as ChartPoint).name ?? ''}
            voronoiBlacklist={[FRONTIER_LINE_NAME]}
            constrainToVisibleArea
          />
        }
        domain={domain}
        height={340}
        padding={{ top: 20, bottom: 56, left: 76, right: 24 }}
        width={width}
      >
        <ChartAxis
          label={axisMode === 'ttft' ? 'TTFT (ms, lower is better)' : 'Throughput per user (tok/s/user)'}
          style={{
            axisLabel: { fontSize: 12, padding: 38, fill: 'var(--gc-text-2)' },
            tickLabels: { fontSize: 11.5, fill: 'var(--gc-text-2)' },
            grid: { stroke: 'var(--gc-bg-2)' },
          }}
        />
        <ChartAxis
          dependentAxis
          label="Throughput per GPU (tok/s/GPU)"
          tickFormat={(t: number) => fmtThousands(t)}
          style={{
            axisLabel: { fontSize: 12, padding: 56, fill: 'var(--gc-text-2)' },
            tickLabels: { fontSize: 11.5, fill: 'var(--gc-text-2)' },
            grid: { stroke: 'var(--gc-bg-2)' },
          }}
        />

        {frontierPoints.length > 1 && (
          <ChartLine
            name={FRONTIER_LINE_NAME}
            data={frontierPoints}
            interpolation="stepAfter"
            style={{ data: { stroke: C_FRONTIER, strokeWidth: 2, opacity: 0.35 } }}
          />
        )}

        {feasibleOff.length > 0 && (
          <ChartScatter
            data={feasibleOff}
            size={(args: { datum?: ChartPoint }) => {
              const candidate = args.datum?.candidate;
              if (candidate == null) return 6;
              if (candidate.candidate_id === selectedId) return 10;
              return candidate.recommended ? 9 : 6;
            }}
            style={{
              data: {
                fill: (args: { datum?: ChartPoint }) => {
                  const candidate = args.datum?.candidate;
                  if (candidate == null) return C_FEASIBLE;
                  if (candidate.candidate_id === selectedId) return C_SELECTED;
                  return candidate.recommended ? C_RECOMMENDED : C_FEASIBLE;
                },
                stroke: 'var(--gc-bg)',
                strokeWidth: 1,
              },
            }}
            events={[{ target: 'data', eventHandlers: { onClick: handlePointClick } }]}
          />
        )}

        {frontierPoints.length > 0 && (
          <ChartScatter
            data={frontierPoints}
            size={(args: { datum?: ChartPoint }) => {
              const candidate = args.datum?.candidate;
              if (candidate == null) return 8;
              if (candidate.candidate_id === selectedId) return 10;
              return candidate.recommended ? 9 : 8;
            }}
            style={{
              data: {
                fill: (args: { datum?: ChartPoint }) => {
                  const candidate = args.datum?.candidate;
                  if (candidate == null) return C_FRONTIER;
                  if (candidate.candidate_id === selectedId) return C_SELECTED;
                  return candidate.recommended ? C_RECOMMENDED : C_FRONTIER;
                },
                stroke: 'var(--gc-bg)',
                strokeWidth: 2,
              },
            }}
            events={[{ target: 'data', eventHandlers: { onClick: handlePointClick } }]}
          />
        )}
      </Chart>

      <div className={styles.legend}>
        <LegendDot color={C_FRONTIER} label="Pareto frontier" />
        <LegendDot color={C_FEASIBLE} label="Feasible" />
        {feasiblePoints.some(point => point.candidate.recommended) && (
          <LegendDot color={C_RECOMMENDED} label="Recommended configuration" />
        )}
        <span className={styles.legendItem}>
          <span className={styles.legendSelected} style={{ background: C_SELECTED }} />
          <span>Selected</span>
        </span>
      </div>
    </div>
  );
}

export type DeployAction = 'deploy' | 'download';

const ROW_ACTION = {
  deploy: {
    column: 'Deploy',
    icon: <CubesIcon />,
    label: (name: string) => `Deploy ${name}`,
    unavailable: (name: string, reason: string) => `Deploy unavailable for ${name}. ${reason}`,
    tooltip: "Deploy from this candidate's evaluated limits.",
    noHandler: 'Deployment is unavailable here.',
  },
  download: {
    column: 'Download',
    icon: <DownloadIcon />,
    // The header control's accessible name, so one action has one name.
    label: (name: string) => `Download manifest for ${name}`,
    unavailable: (name: string, reason: string) => `Download manifest unavailable for ${name}. ${reason}`,
    tooltip: "Download this candidate's manifest, rendered from its evaluated limits.",
    noHandler: 'Download is unavailable here.',
  },
} as const;

interface CandidateTableProps {
  candidates: Candidate[];
  frontierIds: Set<string>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  caption: string;
  /** Show the action column when the page offers a deployment action here. */
  deployEnabled?: boolean;
  deployAction?: DeployAction;
  onDeploy?: (candidate: Candidate) => void;
  /** Build a comparison snapshot for a row; the control decides when it saves. */
  buildEntryFor?: (candidate: Candidate) => ComparisonEntry | null;
  /**
   * Why no action can be taken yet because the page is loading or the form
   * moved after the sweep. Combined with each row's own reason below.
   */
  deployBlockedReason?: string | null;
  saveBlockedReason?: string | null;
  /** Expand a collapsed table before a sort applies to every row. */
  onSortExpand?: () => void;
}

function DeployControl({
  candidate,
  action,
  onDeploy,
  blockedReason,
}: {
  candidate: Candidate;
  action: DeployAction;
  onDeploy?: (candidate: Candidate) => void;
  blockedReason?: string | null;
}) {
  const name = displayCandidateName(candidate);
  const words = ROW_ACTION[action];
  const reason = blockedReason
    ?? candidateDeployBlock(candidate)
    ?? (onDeploy == null ? words.noHandler : null);

  if (reason != null) {
    return (
      <Tooltip content={reason}>
        <span
          className={styles.actionUnavailable}
          tabIndex={0}
          aria-label={words.unavailable(name, reason)}
        >
          <Button variant="plain" size="sm" isDisabled aria-hidden="true" icon={words.icon} />
        </span>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={words.tooltip}>
      <Button
        variant="plain"
        size="sm"
        aria-label={words.label(name)}
        icon={words.icon}
        onClick={event => {
          event.stopPropagation();
          onDeploy?.(candidate);
        }}
      />
    </Tooltip>
  );
}

/**
 * Save one frontier row to the browser-local comparison set.
 *
 * This is the same control as the header's save, in its dense variant: same
 * bookmark, same saved/error icons, and the row's name in the accessible
 * label. The row and the header share the page's gate, so they enable and
 * disable together.
 */
function SaveControl({
  candidate,
  buildEntryFor,
  blockedReason,
}: {
  candidate: Candidate;
  buildEntryFor?: (candidate: Candidate) => ComparisonEntry | null;
  blockedReason?: string | null;
}) {
  const name = displayCandidateName(candidate);
  const reason = blockedReason
    ?? candidateSaveBlock(candidate)
    ?? (buildEntryFor == null ? 'Saving is unavailable here.' : null);

  return (
    <SaveToComparisonButton
      iconOnly
      accessibleName={name}
      disabledReason={reason}
      buildEntry={() => buildEntryFor?.(candidate) ?? null}
    />
  );
}

type SortKey = 'candidate' | 'status' | 'gpus' | 'user' | 'gpu' | 'ttft' | 'tpot' | 'topology'
type SortDir = 'asc' | 'desc'

/** The value one sort key compares rows by; null sorts after every value. */
function sortValue(candidate: Candidate, key: SortKey): number | string | null {
  switch (key) {
    case 'candidate': return candidate.candidate_id
    case 'status': return isFeasibleCandidate(candidate) ? 'feasible' : candidate.status
    case 'gpus': return candidate.used_gpus
    case 'user': return throughputPerUser(candidate)
    case 'gpu': return throughputPerGpu(candidate)
    case 'ttft': return ttftOf(candidate)
    case 'tpot': return tpotOf(candidate)
    case 'topology': return topologySummary(candidate)
  }
}

function CandidateTable({
  candidates,
  frontierIds,
  selectedId,
  onSelect,
  caption,
  deployEnabled = false,
  deployAction = 'deploy',
  onDeploy,
  buildEntryFor,
  deployBlockedReason,
  saveBlockedReason,
  onSortExpand,
}: CandidateTableProps) {
  // The default order — feasible rows first, then by GPUs — is what a reader
  // scans before asking for a specific column, so sorting only takes over once
  // a header is clicked. Sorting a collapsed table would rank a subset, so the
  // first sort expands it; the parent remounts the table when it re-collapses,
  // which restores this default order.
  const [sort, setSort] = React.useState<{ key: SortKey; dir: SortDir } | null>(null)

  const applySort = (key: SortKey) => {
    onSortExpand?.()
    setSort(current =>
      current?.key === key
        ? current.dir === 'asc' ? { key, dir: 'desc' } : null
        : { key, dir: 'asc' },
    )
  }

  const sorted = React.useMemo(() => {
    const ordered = [...candidates].sort((a, b) => {
      const feasibleDiff = Number(!isFeasibleCandidate(a)) - Number(!isFeasibleCandidate(b));
      if (feasibleDiff !== 0) return feasibleDiff;
      const gpuDiff = (a.used_gpus ?? Number.MAX_SAFE_INTEGER) - (b.used_gpus ?? Number.MAX_SAFE_INTEGER);
      if (gpuDiff !== 0) return gpuDiff;
      // Shape-named ids carry unpadded numbers (c16, r10), so compare them
      // numerically or c16 sorts before c4.
      return a.candidate_id.localeCompare(b.candidate_id, undefined, { numeric: true });
    })
    if (sort == null) return ordered
    const { key, dir } = sort
    const flip = dir === 'asc' ? 1 : -1
    ordered.sort((a, b) => {
      const av = sortValue(a, key)
      const bv = sortValue(b, key)
      if (av == null && bv == null) return a.candidate_id.localeCompare(b.candidate_id, undefined, { numeric: true })
      if (av == null) return 1
      if (bv == null) return -1
      if (typeof av === 'string' || typeof bv === 'string') {
        return flip * String(av).localeCompare(String(bv), undefined, { numeric: true })
      }
      return flip * (av - bv)
    })
    return ordered
  }, [candidates, sort])

  if (sorted.length === 0) return null

  const sortHeader = (key: SortKey, label: string, numeric = false) => {
    const active = sort?.key === key
    const dir = active ? sort.dir : null
    return (
      <th
        scope="col"
        className={numeric ? styles.numeric : undefined}
        aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          className={styles.sortButton}
          onClick={() => applySort(key)}
        >
          {label}
          <span aria-hidden="true" className={styles.sortArrow}>
            {active ? (dir === 'asc' ? '\u2191' : '\u2193') : '\u2195'}
          </span>
        </button>
      </th>
    )
  }

  return (
    <div className={styles.tableScroll}>
      <table className={styles.table}>
        <caption className={styles.tableCaption}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col" aria-sort={sort?.key === 'candidate' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
              <button
                type="button"
                className={styles.sortButton}
                onClick={() => applySort('candidate')}
              >
                Candidate
                <span aria-hidden="true" className={styles.sortArrow}>
                  {sort?.key === 'candidate' ? (sort.dir === 'asc' ? '\u2191' : '\u2193') : '\u2195'}
                </span>
              </button>
              <FieldHelp
                label="Candidate"
                title="Candidate ids"
                body={
                  <>
                    <p>
                      A row is named by what it measured: the deployment shape, then the
                      load it ran at. An aggregate id reads{' '}
                      <code>agg-tp2-r8-sstep-c268</code> — tensor shards, the widths that
                      differ from their default, replicas, strategy, concurrent requests.
                      A prefill/decode id reads <code>pd-p2x1-d4x1-c16</code>: each
                      pool&apos;s shards and replicas, then the load.
                    </p>
                    <p>
                      A row that never ran far enough to record a load omits the load
                      segment, and a repeated shape carries a numeric copy suffix. The
                      load is what the simulator was asked to hold in flight, not a
                      measured maximum.
                    </p>
                  </>
                }
              />
            </th>
            {sortHeader('status', 'Status')}
            {sortHeader('gpus', 'GPUs', true)}
            {sortHeader('user', 'tok/s/user', true)}
            {sortHeader('gpu', 'tok/s/GPU', true)}
            {sortHeader('ttft', 'TTFT', true)}
            {sortHeader('tpot', 'TPOT', true)}
            {sortHeader('topology', 'Topology')}
            {buildEntryFor != null && <th scope="col">Save</th>}
            {deployEnabled && <th scope="col">{ROW_ACTION[deployAction].column}</th>}
          </tr>
        </thead>
        <tbody>
          {sorted.map(candidate => {
            const selected = candidate.candidate_id === selectedId;
            const onFrontier = frontierIds.has(candidate.candidate_id);
            return (
              <tr
                key={candidate.candidate_id}
                className={selected ? styles.rowSelected : undefined}
                onClick={() => onSelect(candidate.candidate_id)}
              >
                <td>
                  {(() => {
                    const nameButton = (
                      <button
                        type="button"
                        className={styles.rowButton}
                        aria-pressed={selected}
                        onClick={event => {
                          event.stopPropagation();
                          onSelect(candidate.candidate_id);
                        }}
                      >
                        {displayCandidateName(candidate)}
                        {onFrontier && <Label isCompact color="blue" className={styles.frontierLabel}>frontier</Label>}
                        {candidate.recommended && candidate.candidate_id !== RECOMMENDED_CANDIDATE_ID && (
                          <Label isCompact color="purple" className={styles.frontierLabel}>recommended</Label>
                        )}
                      </button>
                    )
                    const description = describeCandidateId(candidate.candidate_id)
                    return description
                      ? <Tooltip content={description} position="top">{nameButton}</Tooltip>
                      : nameButton
                  })()}
                </td>
                <td>
                  {isFeasibleCandidate(candidate) ? (
                    <Label isCompact color="green" icon={<CheckCircleIcon />}>feasible</Label>
                  ) : (
                    <Label isCompact color="grey" icon={<ExclamationTriangleIcon />}>{candidate.status}</Label>
                  )}
                </td>
                <td className={styles.numeric}>{candidate.used_gpus ?? '—'}</td>
                <td className={styles.numeric}>{fmt(throughputPerUser(candidate), 1)}</td>
                <td className={styles.numeric}>{fmtThousands(throughputPerGpu(candidate))}</td>
                <td className={styles.numeric}>{fmt(ttftOf(candidate), 1)}</td>
                <td className={styles.numeric}>{fmt(tpotOf(candidate), 2)}</td>
                <td>{topologySummary(candidate)}</td>
                {buildEntryFor != null && (
                  <td className={styles.actionCell}>
                    <SaveControl
                      candidate={candidate}
                      buildEntryFor={buildEntryFor}
                      blockedReason={saveBlockedReason}
                    />
                  </td>
                )}
                {deployEnabled && (
                  <td className={styles.actionCell}>
                    <DeployControl
                      candidate={candidate}
                      action={deployAction}
                      onDeploy={onDeploy}
                      blockedReason={deployBlockedReason}
                    />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CandidateDetail({ candidate }: { candidate: Candidate | null }) {
  if (!candidate) {
    return (
      <p className={styles.detailEmpty}>
        Select a candidate in the chart or table to see its measured metrics and topology.
      </p>
    );
  }
  return (
    <dl className={styles.detail}>
      <div>
        <dt>Candidate</dt>
        <dd>
          {displayCandidateName(candidate)}
          {candidate.recommended && candidate.candidate_id !== RECOMMENDED_CANDIDATE_ID && (
            <Label isCompact color="purple" className={styles.frontierLabel}>recommended</Label>
          )}
        </dd>
      </div>
      <div>
        <dt>Topology</dt>
        <dd>{topologySummary(candidate)}</dd>
      </div>
      <div>
        <dt>GPUs</dt>
        <dd>{candidate.used_gpus ?? '—'}</dd>
      </div>
      <div>
        <dt>Throughput / user</dt>
        <dd>{fmt(throughputPerUser(candidate), 2)} tok/s</dd>
      </div>
      <div>
        <dt>Throughput / GPU</dt>
        <dd>{fmt(throughputPerGpu(candidate), 1)} tok/s</dd>
      </div>
      <div>
        <dt>TTFT</dt>
        <dd>{fmt(ttftOf(candidate), 1)} ms</dd>
      </div>
      <div>
        <dt>TPOT</dt>
        <dd>{fmt(tpotOf(candidate), 2)} ms</dd>
      </div>
      <div>
        <dt>Request latency</dt>
        <dd>{fmt(requestLatencyOf(candidate), 1)} ms</dd>
      </div>
      <div>
        <dt>P/D transfer</dt>
        <dd>
          {candidate.transfer_delay_modeled
            ? 'modeled'
            : isSizingProjection(candidate)
              ? 'not reported'
              : 'not modeled'}
        </dd>
      </div>
    </dl>
  );
}

const DECISION_FRONTS = ['XI', 'XT', 'IT', 'XIT'] as const

const FRONT_MEANINGS: Record<(typeof DECISION_FRONTS)[number], string> = {
  XI: 'Throughput per GPU × interactivity',
  XT: 'Throughput per GPU × P90 TTFT',
  IT: 'Interactivity × P90 TTFT',
  XIT: 'Throughput per GPU × interactivity × P90 TTFT',
}

function basisLabel(basis: DecisionFrontPoint['basis']): {
  text: string
  color: 'green' | 'orange' | 'grey'
} {
  if (basis === 'simulated') return { text: 'simulated', color: 'green' }
  if (basis === 'estimated') return { text: 'estimated', color: 'orange' }
  return { text: 'not simulated', color: 'grey' }
}

function DecisionFrontCell({ membership }: { membership: DecisionFrontMembership | undefined }) {
  if (membership == null) return <span className={styles.decisionMuted}>—</span>
  if (!membership.answered && !membership.estimated) {
    return (
      <span className={styles.decisionMuted} title="The simulator reported no value for an objective of this front.">
        n/a
      </span>
    )
  }
  if (!membership.on_front) return <span className={styles.decisionMuted}>off</span>
  return (
    <span
      className={styles.decisionOnFront}
      title={membership.estimated
        ? 'The artifact’s fallback placed this point because the simulator gave no value for an objective of this front.'
        : 'Predicted to be on this front. The score ranks points within this report only.'}
    >
      {membership.estimated && <span className={styles.decisionEstimated}>est.</span>}
      {membership.front_score.toFixed(2)}
    </span>
  )
}

const DEFAULT_NOT_COVERED_NOTE = 'The predicted frontier does not cover this model on this GPU.';

/**
 * A prediction that is unavailable is a quiet line under the measured frontier,
 * not a card: the measured frontier is the answer and nothing here changes it.
 * A case the stage does not cover is neutral and explained in a popover; any
 * other reason keeps a warning tone because something could have been shown.
 */
function DecisionFrontUnavailable({ front }: { front: DecisionFrontReport }) {
  if (front.reason_code === 'case_not_covered') {
    return (
      <p className={styles.decisionUnavailable} data-reason-code="case_not_covered">
        <InfoCircleIcon className={styles.decisionUnavailableIcon} aria-hidden="true" />
        <span>{front.reason ?? DEFAULT_NOT_COVERED_NOTE}</span>
        <FieldHelp
          label="predicted frontier coverage"
          title="Predicted frontier coverage"
          body={(
            <>
              <p>
                The predicted frontier comes from a stage that was fitted on a fixed set of models and GPUs. This
                model or GPU is outside that set, and the stage does not estimate figures for cases it was not
                fitted on.
              </p>
              <p>
                The measured frontier above is not affected: it comes from the simulated sweep of this
                configuration.
              </p>
            </>
          )}
        />
      </p>
    );
  }
  return (
    <p
      className={`${styles.decisionUnavailable} ${styles.decisionUnavailableWarn}`}
      data-reason-code={front.reason_code ?? 'failed'}
    >
      <ExclamationTriangleIcon className={styles.decisionUnavailableWarnIcon} aria-hidden="true" />
      <span>
        <strong>Predicted frontier unavailable.</strong>{' '}
        {front.reason ?? 'The service reported no reason for the missing prediction.'}
      </span>
    </p>
  );
}

function DecisionFrontSection({
  front,
  candidates,
  gpuLabel,
}: {
  front: DecisionFrontReport
  candidates: Candidate[]
  gpuLabel: string
}) {
  if (!front.available) return <DecisionFrontUnavailable front={front} />
  const nameFor = (point: DecisionFrontPoint): string => {
    const candidate = candidates.find(row => row.candidate_id === point.name)
    return candidate == null ? point.name : displayCandidateName(candidate)
  }
  const untrained = front.dimensions.filter(dimension => dimension.class === 'c')
  const certification = front.certification
  const certifiedFronts = DECISION_FRONTS.flatMap(frontName => {
    const coverage = certification?.fronts[frontName]
    if (coverage == null || coverage.pairs === 0) return []
    const percent = (coverage.coverage * 100).toFixed(1)
    const dominance = coverage.dominance_pairs > 0
      ? ` ${coverage.certified_dominance} of ${coverage.dominance_pairs} dominance decisions certified.`
      : ''
    return [`${frontName}: ${coverage.certified} of ${coverage.pairs} pairs certified (${percent}%).${dominance}`]
  })

  return (
    <Card className={styles.decisionCard}>
      <CardTitle>
        <div className={styles.titleRow}>
          <h3 id="decision-front-heading" className={styles.title}>Predicted frontier</h3>
          <span className={styles.subtitle}>Decision stage</span>
        </div>
      </CardTitle>
      <CardBody>
        <p className={styles.decisionNote}>
          The decision stage predicts these placements from its fitted artifact, separately from the measured
          frontier above. Front scores rank the points of this report only and are not probabilities. An estimated
          point is placed by the artifact&apos;s fallback because the simulator gave no value for an objective; it is
          never certified.
        </p>

        {front.front_basis === 'simulator' && (
          <p className={styles.decisionNote}>
            These fronts are the simulator’s own prediction from the objectives it models, because the points
            differ only along dimensions its upstream code carries.
          </p>
        )}

        {front.extrapolated && (
          <p className={styles.decisionNote}>
            <strong>Extrapolated placement.</strong>{' '}
            {untrained.length > 0
              ? `This case differs along ${untrained.map(dimension => dimension.name).join(', ')}, which training did not vary and the simulator does not model with upstream code.`
              : 'This case differs along a dimension training did not vary and the simulator does not model with upstream code.'}{' '}
            The verdicts that rest on it are extrapolated, not trained.
          </p>
        )}

        {front.points.length === 0 ? (
          <EmptyState>
            <EmptyStateBody>The decision stage reported no points for this sweep.</EmptyStateBody>
          </EmptyState>
        ) : (
          <>
            <div className={styles.tableScroll}>
              <table className={`${styles.table} ${styles.decisionTable}`}>
                <caption className={styles.tableCaption}>
                  Predicted placement for {gpuLabel}. A score is shown only for a point the stage places on that
                  front.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Candidate</th>
                    <th scope="col">Basis</th>
                    {DECISION_FRONTS.map(frontName => (
                      <th
                        key={frontName}
                        scope="col"
                        className={styles.numeric}
                        title={FRONT_MEANINGS[frontName]}
                      >
                        {frontName}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {front.points.map(point => {
                    const basis = basisLabel(point.basis)
                    const detail = point.estimated_because ?? point.excluded
                    return (
                      <tr key={point.name}>
                        <td>{nameFor(point)}</td>
                        <td>
                          <span title={detail ?? undefined}>
                            <Label isCompact color={basis.color}>{basis.text}</Label>
                          </span>
                        </td>
                        {DECISION_FRONTS.map(frontName => (
                          <td key={frontName} className={styles.numeric}>
                            <DecisionFrontCell membership={point.fronts[frontName]} />
                          </td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className={styles.decisionCertification}>
              {certification == null || !certification.available ? (
                <span>The artifact reports no certification bound for this prediction.</span>
              ) : certifiedFronts.length === 0 ? (
                <span>The artifact reported no pairs to certify in this prediction.</span>
              ) : (
                <>
                  <span className={styles.decisionCertificationTitle}>Certification</span>
                  {certifiedFronts.map(line => (
                    <span key={line}>{line}</span>
                  ))}
                </>
              )}
            </div>
          </>
        )}
      </CardBody>
    </Card>
  )
}

export function FrontierPanel({
  state,
  gpuLabel,
  onRetry,
  retryDisabledReason = null,
  elapsed = 0,
  timeoutSeconds = null,
  deployEnabled = false,
  deployAction = 'deploy',
  onDeploy,
  buildEntryFor,
  deployBlockedReason = null,
  saveBlockedReason = null,
  onSelectionChange,
}: FrontierPanelProps) {
  const [axisMode, setAxisMode] = React.useState<AxisMode>('throughput_per_user');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [selectionExplicit, setSelectionExplicit] = React.useState(false);
  const [showFailures, setShowFailures] = React.useState(false);
  const [showAllRows, setShowAllRows] = React.useState(false);
  // Bumped only when the table is re-collapsed: the table remounts on it, which
  // restores the default row order. Expanding keeps the instance, so a sort
  // chosen on a collapsed table survives into the full list.
  const [collapseEpoch, setCollapseEpoch] = React.useState(0);

  const selectCandidate = React.useCallback((id: string) => {
    setSelectionExplicit(true);
    setSelectedId(id);
  }, []);

  const candidates = React.useMemo(
    () => (state.status === 'ready' ? state.candidates : []),
    [state],
  );
  const views = state.status === 'ready' ? state.views : null;
  const sweep = state.status === 'ready' ? state.sweep : null;
  // `sweep` is null until the run reports one, and the helper describes the
  // workload rather than promising deployments it cannot confirm.
  const subtitle = describeFrontierDeployments(sweep);

  const feasible = React.useMemo(() => candidates.filter(isFeasibleCandidate), [candidates]);
  const failed = React.useMemo(() => candidates.filter(candidate => !isFeasibleCandidate(candidate)), [candidates]);

  const hasTtft = React.useMemo(
    () => feasible.some(candidate => ttftOf(candidate) != null),
    [feasible],
  );

  // The server's Pareto view describes the sweep's own measurements. It is used
  // unchanged unless a row displays objectives the sweep never measured (a
  // sizing projection), and on the TTFT axis, where the dominance direction
  // differs.
  const frontierIds = React.useMemo(() => {
    if (axisMode === 'ttft') return computeTtftFrontier(feasible);
    return displayedFrontier(feasible, views?.pareto_front ?? null);
  }, [axisMode, feasible, views]);

  React.useEffect(() => {
    const next = resolveSelection(
      selectedId,
      candidates,
      feasible,
      frontierIds,
      selectionExplicit,
    );
    if (next === selectedId) return;
    setSelectedId(next);
    // The panel picked this row; only a later user click makes it explicit.
    setSelectionExplicit(false);
  }, [candidates, feasible, frontierIds, selectedId, selectionExplicit]);

  // Page-level actions act on the row this panel selects, so report it after
  // the resolver has picked one. A state that has no rows reports no selection.
  React.useEffect(() => {
    onSelectionChange?.(state.status === 'ready' ? selectedId : null);
  }, [onSelectionChange, selectedId, state.status]);

  const selected = candidates.find(candidate => candidate.candidate_id === selectedId) ?? null;

  // A sweep returns every point it measured and most are dominated, so the table
  // opens on the frontier, the best-N, the recommendation, and the selected row.
  // The chart still plots every feasible point and the rest are one click away.
  const tableRows = React.useMemo(
    () => defaultTableRows(feasible, {
      frontierIds,
      topIds: views?.top_n ?? null,
      selectedId,
    }),
    [feasible, frontierIds, views, selectedId],
  );
  const collapsed = tableRows.hidden > 0 && !showAllRows;

  const statusSummary = React.useMemo(
    // `sweep.evaluated` counts tries, so the added sizing row must not inflate
    // the feasible count; a matched row is an evaluated try and stays.
    () => describeSweepCoverage(sweep, sweepCandidates(candidates)),
    [candidates, sweep],
  );

  if (state.status === 'idle') return null;

  const retry = (
    <>
      <Button
        variant="secondary"
        size="sm"
        className={styles.retryButton}
        onClick={onRetry}
        isDisabled={retryDisabledReason != null}
      >
        Retry Pareto sweep
      </Button>
      {retryDisabledReason && <div className={styles.noticeBody}>{retryDisabledReason}</div>}
    </>
  );

  const failuresDisclosure = failed.length > 0 && (
    <div className={styles.failuresBlock}>
      <Button
        variant="link"
        isInline
        onClick={() => setShowFailures(visible => !visible)}
        aria-expanded={showFailures}
      >
        {showFailures ? 'Hide failed attempts' : `Show failed attempts (${failed.length})`}
      </Button>
      {showFailures && (
        <CandidateTable
          candidates={failed}
          frontierIds={frontierIds}
          selectedId={selectedId}
          onSelect={selectCandidate}
          caption={`Failed attempts for ${gpuLabel}. Kept for transparency; they are not plotted.`}
          deployEnabled={deployEnabled}
          deployAction={deployAction}
          onDeploy={onDeploy}
          buildEntryFor={buildEntryFor}
          deployBlockedReason={deployBlockedReason}
          saveBlockedReason={saveBlockedReason}
        />
      )}
    </div>
  );

  return (
    <section className={styles.section} aria-labelledby="frontier-heading">
      <Card>
        <CardTitle>
          <div className={styles.titleRow}>
            <h2 id="frontier-heading" className={styles.title}>Pareto frontier</h2>
            <span className={styles.subtitle}>{subtitle}</span>
          </div>
        </CardTitle>
        <CardBody>
          {state.status === 'loading' && (
            <div className={styles.loading}>
              <Spinner size="md" aria-label="Running Pareto sweep" />
              <div>
                <div className={styles.loadingTitle}>Evaluating the efficiency frontier…</div>
                <div className={styles.loadingHint}>
                  Testing a range of GPU counts for this workload.
                  {elapsed > 0 && <> <span className={styles.elapsed}>{elapsed}s elapsed.</span></>}
                  {timeoutSeconds != null && <> The gateway limit is {timeoutSeconds}s.</>}
                </div>
              </div>
            </div>
          )}

          {state.status === 'unavailable' && (
            <div className={styles.notice}>
              <ExclamationTriangleIcon className={styles.noticeIcon} />
              <div>
                <div className={styles.noticeTitle}>Frontier unavailable</div>
                <div className={styles.noticeBody}>{state.reason}</div>
              </div>
            </div>
          )}

          {state.status === 'error' && (
            <div className={styles.notice}>
              <ExclamationTriangleIcon className={styles.noticeIcon} />
              <div>
                <div className={styles.noticeTitle}>The Pareto sweep did not complete</div>
                <div className={styles.noticeBody}>{state.message}</div>
                {retry}
              </div>
            </div>
          )}

          {state.status === 'ready' && candidates.length === 0 && (
            <EmptyState>
              <EmptyStateBody>
                No candidate configurations were evaluated for this workload and GPU window.
              </EmptyStateBody>
            </EmptyState>
          )}

          {state.status === 'ready' && candidates.length > 0 && feasible.length === 0 && (
            <EmptyState>
              <EmptyStateBody>
                <div>{statusSummary}</div>
                <div style={{ marginTop: 8 }}>
                  No candidate configuration met the workload constraints. Try a different model, GPU system, or
                  workload context.
                </div>
                {retry}
              </EmptyStateBody>
            </EmptyState>
          )}

          {state.status === 'ready' && feasible.length > 0 && (
            <>
              <div className={styles.toolbar}>
                <div className={styles.axisControl}>
                  <span className={styles.axisLabel}>X-axis</span>
                  <ToggleGroup aria-label="Frontier x-axis">
                    <ToggleGroupItem
                      text="Tok/s per user"
                      isSelected={axisMode === 'throughput_per_user'}
                      onChange={() => setAxisMode('throughput_per_user')}
                    />
                    <ToggleGroupItem
                      text="TTFT"
                      isSelected={axisMode === 'ttft'}
                      isDisabled={!hasTtft}
                      onChange={() => setAxisMode('ttft')}
                    />
                  </ToggleGroup>
                </div>
                <div className={styles.sweepMeta}>
                  {statusSummary}
                  {sweep?.windowMinGpus != null && sweep?.windowMaxGpus != null && (
                    <> Window: {sweep.windowMinGpus}–{sweep.windowMaxGpus} GPUs.</>
                  )}
                  {sweep?.strictSla === false && (
                    <> No latency SLO was enforced, so candidates may exceed a target you would otherwise set.</>
                  )}
                </div>
              </div>

              {axisMode === 'ttft' && (
                <p className={styles.axisNote}>
                  TTFT is minimized, so this view recomputes the non-dominated set client-side. The simulator&apos;s
                  own Pareto view remains authoritative for throughput-per-user vs throughput-per-GPU.
                </p>
              )}

              <div className={styles.bodyGrid}>
                <div className={styles.chartColumn}>
                  <FrontierChart
                    candidates={feasible}
                    frontierIds={frontierIds}
                    axisMode={axisMode}
                    selectedId={selectedId}
                    onSelect={selectCandidate}
                  />
                </div>
                <div className={styles.detailColumn}>
                  <h3 className={styles.detailHeading}>Selected candidate</h3>
                  <CandidateDetail candidate={selected} />
                </div>
              </div>

              <CandidateTable
                key={collapseEpoch}
                candidates={collapsed ? tableRows.shown : feasible}
                frontierIds={frontierIds}
                selectedId={selectedId}
                onSelect={selectCandidate}
                caption={
                  collapsed
                    ? `Frontier, best and recommended candidates for ${gpuLabel}: ${tableRows.shown.length} of ${feasible.length} feasible. Select a row to inspect it on the chart.`
                    : `Feasible candidates for ${gpuLabel}. Select a row to inspect it on the chart.`
                }
                deployEnabled={deployEnabled}
                deployAction={deployAction}
                onDeploy={onDeploy}
                buildEntryFor={buildEntryFor}
                deployBlockedReason={deployBlockedReason}
                saveBlockedReason={saveBlockedReason}
                onSortExpand={() => setShowAllRows(true)}
              />
              {tableRows.hidden > 0 && (
                <div className={styles.failuresBlock}>
                  <Button
                    variant="link"
                    isInline
                    onClick={() => {
                      if (showAllRows) setCollapseEpoch(epoch => epoch + 1);
                      setShowAllRows(!showAllRows);
                    }}
                    aria-expanded={showAllRows}
                  >
                    {showAllRows
                      ? 'Show only the frontier, best and recommended candidates'
                      : `Show ${tableRows.hidden} other evaluated ${tableRows.hidden === 1 ? 'candidate' : 'candidates'}`}
                  </Button>
                </div>
              )}

              {failuresDisclosure}
            </>
          )}

          {state.status === 'ready' && candidates.length > 0 && feasible.length === 0 && failuresDisclosure}
        </CardBody>
      </Card>

      {state.status === 'ready' && state.front != null && (
        <DecisionFrontSection
          front={state.front}
          candidates={state.candidates}
          gpuLabel={gpuLabel}
        />
      )}
    </section>
  );
}
