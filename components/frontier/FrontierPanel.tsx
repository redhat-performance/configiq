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
import CheckIcon from '@patternfly/react-icons/dist/esm/icons/check-icon';
import CopyIcon from '@patternfly/react-icons/dist/esm/icons/copy-icon';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import { invocationsBundle, rowReplay, type RowReplay } from '@/lib/debug/replay';
import type { DebugInvocation, DebugRecord } from '@/lib/debug/types';
import { isFeasibleCandidate } from '@/lib/pareto/candidate';
import { candidateDeployBlock } from '@/lib/pareto/deploy-target';
import { displayedFrontier } from '@/lib/pareto/frontier';
import { displayCandidateName } from '@/lib/pareto/format';
import { RECOMMENDED_CANDIDATE_ID, isSizingProjection, resolveSelection, sweepCandidates } from '@/lib/pareto/recommendation';
import { describeFrontierDeployments, describeSweepCoverage } from '@/lib/pareto/sweep-caption';
import { topologySummary, xpydLabel } from '@/lib/pareto/recipe';
import type { Candidate, FrontierState } from '@/lib/types/pareto';

import styles from './FrontierPanel.module.css';

interface FrontierPanelProps {
  state: FrontierState;
  /** Display label of the GPU system the sweep was submitted for. */
  gpuLabel: string;
  /** Re-run only the Pareto sweep. */
  onRetry: () => void;
  /** Seconds elapsed since the sweep started, while it is loading. */
  elapsed?: number;
  /** Gateway timeout the sweep must finish inside, when known. */
  timeoutSeconds?: number | null;
  /**
   * Show the per-row deploy action. Comes only from the experimental
   * deployment toggle in Settings; false means no column at all.
   */
  deploymentEnabled?: boolean;
  /** Open the artifact dialog for a row. */
  onDeploy?: (candidate: Candidate) => void;
  /**
   * Report the row the panel selects, so page-level actions act on the same
   * configuration the table shows. Null while the sweep has no rows yet.
   */
  onSelectionChange?: (candidateId: string | null) => void;
}

type AxisMode = 'throughput_per_user' | 'ttft';

// Categorical palette shared with the former /design reference. Frontier and
// feasible pass the dataviz contrast checks on a light surface.
const C_FRONTIER = '#0066cc';
const C_FEASIBLE = '#009596';
const C_SELECTED = '#f0ab00';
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

const COPY_FEEDBACK_MS = 2000;
/** A failure stays on screen longer than a success tick. */
const COPY_FAILURE_MS = 6000;

interface ReplayControlProps {
  candidate: Candidate;
  replay: RowReplay | null;
  copied: boolean;
  failed: boolean;
  onCopy: (candidate: Candidate, invocations: DebugInvocation[]) => void;
}

/**
 * Copy the command that reproduced one frontier row.
 *
 * The service records an invocation per evaluated candidate, tagged with the
 * candidate's identifier. A projected row has no such command, because the
 * sizing search covers a range rather than one candidate; the sizing
 * response's own record is offered instead, named for what it is. A row that
 * neither record can reproduce keeps the control disabled and says why, rather
 * than copying a different candidate's command.
 */
function ReplayControl({ candidate, replay, copied, failed, onCopy }: ReplayControlProps) {
  const name = displayCandidateName(candidate);
  if (replay == null) {
    const reason = candidate.candidate_id === RECOMMENDED_CANDIDATE_ID
      ? 'This row is projected from the sizing response, and neither response reported a command for it.'
      : 'The sweep did not report a command to save for this candidate.';
    return (
      <Tooltip content={reason}>
        <span
          className={styles.replayUnavailable}
          tabIndex={0}
          aria-label={`Save unavailable for ${name}. ${reason}`}
        >
          <Button variant="plain" size="sm" isDisabled aria-hidden="true" icon={<CopyIcon />} />
        </span>
      </Tooltip>
    );
  }

  // A matched row keeps the sweep's command but shows the sizing response's
  // figures, so the control must not present that command as reproducing them.
  // A projected row's bundle is the sizing run itself, so it is named that way.
  const sweepOnly = replay.kind === 'candidate' && isSizingProjection(candidate);
  const sizingRun = replay.kind === 'run';
  const noun = sizingRun ? 'Sizing run command' : sweepOnly ? 'Sweep command' : 'Command';
  const hint = copied
    ? 'Copied'
    : failed
      ? 'Copy failed — select the button to try again'
      : sizingRun
        ? 'Copies the sizing run that produced this recommendation — its search and input files — so you can save it for later comparisons or export. The sweep did not measure this row itself.'
        : sweepOnly
          ? 'Copies the sweep command that evaluated this deployment, so you can save it for later comparisons or export. The figures shown come from the sizing response.'
          : 'Copy this configuration\'s command and input files so you can save them for later comparisons or export.';
  const label = copied
    ? `${noun} copied for ${name}`
    : failed
      ? `${noun} copy failed for ${name}`
      : sizingRun
        ? `Copy sizing run command for ${name}`
        : sweepOnly
          ? `Copy sweep command for ${name}`
          : `Copy command for ${name}`;

  return (
    <Tooltip content={hint}>
      <Button
        variant="plain"
        size="sm"
        isDanger={failed}
        aria-label={label}
        icon={copied ? <CheckIcon /> : failed ? <ExclamationTriangleIcon /> : <CopyIcon />}
        onClick={event => {
          event.stopPropagation();
          onCopy(candidate, replay.invocations);
        }}
      />
    </Tooltip>
  );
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
            axisLabel: { fontSize: 12, padding: 38, fill: '#3c3f42' },
            tickLabels: { fontSize: 11.5, fill: '#3c3f42' },
            grid: { stroke: '#f0f0f0' },
          }}
        />
        <ChartAxis
          dependentAxis
          label="Throughput per GPU (tok/s/GPU)"
          tickFormat={(t: number) => fmtThousands(t)}
          style={{
            axisLabel: { fontSize: 12, padding: 56, fill: '#3c3f42' },
            tickLabels: { fontSize: 11.5, fill: '#3c3f42' },
            grid: { stroke: '#f0f0f0' },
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
                stroke: '#fff',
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
                stroke: '#fff',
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

interface CandidateTableProps {
  candidates: Candidate[];
  frontierIds: Set<string>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  caption: string;
  /** Replay record for the sweep, when the service returned one. */
  replay: DebugRecord | null;
  /** Replay record for the sizing recommendation that ran beside the sweep. */
  sizingReplay: DebugRecord | null;
  /** Show the deploy column; comes only from the Settings toggle. */
  deploymentEnabled?: boolean;
  onDeploy?: (candidate: Candidate) => void;
}

function DeployControl({
  candidate,
  onDeploy,
}: {
  candidate: Candidate;
  onDeploy?: (candidate: Candidate) => void;
}) {
  const name = displayCandidateName(candidate);
  const reason = candidateDeployBlock(candidate)
    ?? (onDeploy == null ? 'Deployment is unavailable here.' : null);

  if (reason != null) {
    return (
      <Tooltip content={reason}>
        <span
          className={styles.replayUnavailable}
          tabIndex={0}
          aria-label={`Deploy unavailable for ${name}. ${reason}`}
        >
          <Button variant="plain" size="sm" isDisabled aria-hidden="true" icon={<CubesIcon />} />
        </span>
      </Tooltip>
    );
  }

  return (
    <Tooltip content="Render a deployment artifact from this candidate's evaluated limits.">
      <Button
        variant="plain"
        size="sm"
        aria-label={`Deploy ${name}`}
        icon={<CubesIcon />}
        onClick={event => {
          event.stopPropagation();
          onDeploy?.(candidate);
        }}
      />
    </Tooltip>
  );
}

function CandidateTable({
  candidates,
  frontierIds,
  selectedId,
  onSelect,
  caption,
  replay,
  sizingReplay,
  deploymentEnabled = false,
  onDeploy,
}: CandidateTableProps) {
  const [copyState, setCopyState] = React.useState<{ id: string; name: string; ok: boolean } | null>(null);

  React.useEffect(() => {
    if (copyState == null) return;
    const timer = window.setTimeout(
      () => setCopyState(null),
      copyState.ok ? COPY_FEEDBACK_MS : COPY_FAILURE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [copyState]);

  // The column exists when either record can reproduce a row: the sweep's
  // per-candidate commands, or the sizing run behind a projected row.
  const hasReplay = React.useMemo(
    () =>
      (replay != null && replay.invocations.some(invocation => invocation.candidate_id != null))
      || (sizingReplay != null && sizingReplay.invocations.some(invocation => invocation.candidate_id == null)),
    [replay, sizingReplay],
  );

  const copyReplay = React.useCallback(
    async (candidate: Candidate, invocations: DebugInvocation[]) => {
      const name = displayCandidateName(candidate);
      try {
        if (!navigator.clipboard) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(invocationsBundle(invocations));
        setCopyState({ id: candidate.candidate_id, name, ok: true });
      } catch {
        setCopyState({ id: candidate.candidate_id, name, ok: false });
      }
    },
    [],
  );

  const sorted = React.useMemo(
    () =>
      [...candidates].sort((a, b) => {
        const feasibleDiff = Number(!isFeasibleCandidate(a)) - Number(!isFeasibleCandidate(b));
        if (feasibleDiff !== 0) return feasibleDiff;
        const gpuDiff = (a.used_gpus ?? Number.MAX_SAFE_INTEGER) - (b.used_gpus ?? Number.MAX_SAFE_INTEGER);
        if (gpuDiff !== 0) return gpuDiff;
        return a.candidate_id.localeCompare(b.candidate_id);
      }),
    [candidates],
  );

  if (sorted.length === 0) return null;

  return (
    <div className={styles.tableScroll}>
      <table className={styles.table}>
        <caption className={styles.tableCaption}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Candidate</th>
            <th scope="col">Status</th>
            <th scope="col" className={styles.numeric}>GPUs</th>
            <th scope="col" className={styles.numeric}>tok/s/user</th>
            <th scope="col" className={styles.numeric}>tok/s/GPU</th>
            <th scope="col" className={styles.numeric}>TTFT</th>
            <th scope="col" className={styles.numeric}>TPOT</th>
            <th scope="col">Topology</th>
            {deploymentEnabled && <th scope="col">Deploy</th>}
            {hasReplay && <th scope="col">Save</th>}
          </tr>
        </thead>
        <tbody>
          {sorted.map(candidate => {
            const selected = candidate.candidate_id === selectedId;
            const onFrontier = frontierIds.has(candidate.candidate_id);
            const replayForRow = rowReplay(
              replay,
              sizingReplay,
              candidate.candidate_id,
              isSizingProjection(candidate),
            );
            const copied = copyState != null
              && copyState.id === candidate.candidate_id
              && copyState.ok;
            const failed = copyState != null
              && copyState.id === candidate.candidate_id
              && !copyState.ok;
            return (
              <tr
                key={candidate.candidate_id}
                className={selected ? styles.rowSelected : undefined}
                onClick={() => onSelect(candidate.candidate_id)}
              >
                <td>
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
                {deploymentEnabled && (
                  <td className={styles.replayCell}>
                    <DeployControl candidate={candidate} onDeploy={onDeploy} />
                  </td>
                )}
                {hasReplay && (
                  <td className={styles.replayCell}>
                    <ReplayControl
                      candidate={candidate}
                      replay={replayForRow}
                      copied={copied}
                      failed={failed}
                      onCopy={copyReplay}
                    />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <span
        role="status"
        aria-live="polite"
        className={copyState?.ok === false ? styles.replayStatusError : styles.replayStatus}
      >
        {copyState == null
          ? ''
          : copyState.ok
            ? `Command for ${copyState.name} copied with its input files.`
            : `Could not copy the command for ${copyState.name}.`}
      </span>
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

export function FrontierPanel({
  state,
  gpuLabel,
  onRetry,
  elapsed = 0,
  timeoutSeconds = null,
  deploymentEnabled = false,
  onDeploy,
  onSelectionChange,
}: FrontierPanelProps) {
  const [axisMode, setAxisMode] = React.useState<AxisMode>('throughput_per_user');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [selectionExplicit, setSelectionExplicit] = React.useState(false);
  const [showFailures, setShowFailures] = React.useState(false);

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
  const replay = state.status === 'ready' ? state.replay : null;
  const sizingReplay = state.status === 'ready' ? state.sizingReplay : null;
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

  const statusSummary = React.useMemo(
    // `sweep.evaluated` counts tries, so the added sizing row must not inflate
    // the feasible count; a matched row is an evaluated try and stays.
    () => describeSweepCoverage(sweep, sweepCandidates(candidates)),
    [candidates, sweep],
  );

  if (state.status === 'idle') return null;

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
          replay={replay}
          sizingReplay={sizingReplay}
          deploymentEnabled={deploymentEnabled}
          onDeploy={onDeploy}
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
                <Button variant="secondary" size="sm" className={styles.retryButton} onClick={onRetry}>
                  Retry Pareto sweep
                </Button>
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
                <Button variant="secondary" size="sm" className={styles.retryButton} onClick={onRetry}>
                  Retry Pareto sweep
                </Button>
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
                candidates={feasible}
                frontierIds={frontierIds}
                selectedId={selectedId}
                onSelect={selectCandidate}
                caption={`Feasible candidates for ${gpuLabel}. Select a row to inspect it on the chart.`}
                replay={replay}
                sizingReplay={sizingReplay}
                deploymentEnabled={deploymentEnabled}
                onDeploy={onDeploy}
              />

              {failuresDisclosure}
            </>
          )}

          {state.status === 'ready' && candidates.length > 0 && feasible.length === 0 && failuresDisclosure}
        </CardBody>
      </Card>
    </section>
  );
}
