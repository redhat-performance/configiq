// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const charts = vi.hoisted(() => ({
  /** Name given to every rendered connector line. */
  lines: [] as Array<{ name?: string }>,
  /** Voronoi components ignored when resolving a hover. */
  voronoiBlacklist: undefined as string[] | undefined,
}));

vi.mock('@patternfly/react-charts/victory', async () => {
  const ReactModule = await import('react');
  const Wrapper = ({
    children,
    containerComponent,
  }: {
    children?: React.ReactNode;
    containerComponent?: React.ReactElement<{ voronoiBlacklist?: string[] }>;
  }) => {
    charts.voronoiBlacklist = containerComponent?.props.voronoiBlacklist;
    return ReactModule.createElement('div', null, children);
  };
  const Empty = () => null;
  const ChartLine = ({ name }: { name?: string }) => {
    charts.lines.push({ name });
    return null;
  };
  return {
    Chart: Wrapper,
    ChartAxis: Empty,
    ChartLine,
    ChartScatter: Empty,
    ChartVoronoiContainer: Empty,
  };
});

import { FrontierPanel } from './FrontierPanel';
import type { EngineSection } from '@/lib/api/engine';
import type { ComparisonEntry } from '@/lib/comparison/types';
import type { Candidate, CandidateViews, FrontierState } from '@/lib/types/pareto';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1, pp: 1, attention_dp: 1, replicas: 1 },
    used_gpus: 1,
    metrics: { mean_ttft_ms: 180, mean_tpot_ms: 22 },
    objectives: { throughput_per_user: 22, throughput_per_gpu: 200 },
    transfer_delay_modeled: false,
    provenance_sources: ['sdk'],
    simulator: 'aisimulate',
    ...overrides,
  };
}

function entryFor(row: Candidate): ComparisonEntry {
  return {
    kind: 'candidate',
    id: `entry-${row.candidate_id}`,
    savedAt: '2026-11-21T00:00:00.000Z',
    name: row.candidate_id,
    link: '/recommend?model=org%2Fmodel',
    model: 'org/model',
    system: 'h200',
    systemLabel: 'H200',
    simulator: row.simulator,
    engineVersion: null,
    backend: 'vllm',
    backendVersion: null,
    candidateId: row.candidate_id,
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: null, weightPrecision: 'FP16', kvPrecision: 'FP16' },
    topology: { tp: 1, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      gpus: 1,
      ttftMs: 180,
      tpotMs: 22,
      requestLatencyMs: null,
      tokensPerSecond: null,
      tokensPerSecondPerGpu: 200,
      tokensPerSecondPerUser: 22,
      weightMemoryGb: null,
      kvCachePerRequestMb: null,
      kvCacheUsedGb: null,
      totalVramGb: null,
      cloudMonthlyUsd: null,
      cloudFiveYearUsd: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    },
    deployment: null,
  };
}

function ready(
  candidates: Candidate[],
  views: CandidateViews = {
    pareto_front: ['candidate-000001'],
    top_n: ['candidate-000001'],
  },
): FrontierState {
  return {
    status: 'ready',
    candidates,
    views,
    sweep: null,
  };
}

async function render(
  state: FrontierState,
  props: {
    deploymentEnabled?: boolean;
    onDeploy?: (candidate: Candidate) => void;
    buildEntryFor?: (candidate: Candidate) => ComparisonEntry | null;
    deployBlockedReason?: string | null;
    saveBlockedReason?: string | null;
    onSelectionChange?: (candidateId: string | null) => void;
  } = {},
) {
  await act(async () => {
    root.render(
      <FrontierPanel
        state={state}
        gpuLabel="H200"
        onRetry={() => undefined}
        {...props}
      />,
    );
  });
}

function deployButtons(): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
    .filter(candidate =>
      candidate.getAttribute('aria-label')?.startsWith('Deploy ') === true
      || candidate.closest('[aria-label^="Deploy unavailable"]') != null,
    );
}

function saveButtons(): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
    .filter(candidate =>
      candidate.getAttribute('aria-label')?.startsWith('Save result') === true
      || candidate.closest('[aria-label^="Save result unavailable"]') != null,
    );
}

function button(label: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
    .find(candidate => candidate.getAttribute('aria-label') === label);
}

beforeEach(() => {
  charts.lines.length = 0;
  charts.voronoiBlacklist = undefined;
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  window.localStorage.clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('FrontierPanel chart hover labels', () => {
  it('keeps the connector line out of voronoi resolution so each point labels once', async () => {
    const first = candidate({ candidate_id: 'candidate-000001' });
    const second = candidate({
      candidate_id: 'candidate-000002',
      objectives: { throughput_per_user: 40, throughput_per_gpu: 150 },
    });
    const state = ready([first, second], {
      pareto_front: ['candidate-000001', 'candidate-000002'],
      top_n: ['candidate-000001', 'candidate-000002'],
    });

    await render(state);

    // The line plots the same points as the frontier scatter. Victory's voronoi
    // container activates every dataset at the hovered coordinate, so the line
    // must be excluded or the tooltip repeats the point label.
    const lineNames = new Set(charts.lines.map(line => line.name));
    expect(lineNames.size).toBe(1);
    const [lineName] = [...lineNames];
    expect(lineName).toBeTruthy();
    expect(charts.voronoiBlacklist).toContain(lineName);
  });
});

const ENGINE: EngineSection = {
  model: 'org/model',
  backend: 'vllm',
  backend_version: null,
  mode: 'agg',
  agg: null,
  prefill: null,
  decode: null,
  router: null,
};

describe('FrontierPanel per-row save', () => {
  it('renders no save column when the page offers no builder', async () => {
    await render(ready([candidate()]));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Save');
    expect(saveButtons()).toHaveLength(0);
  });

  it('saves the row it names with the same bookmark control as the header', async () => {
    const row = candidate();
    const buildEntryFor = vi.fn((candidate: Candidate) => entryFor(candidate));

    await render(ready([row]), { buildEntryFor });

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).toContain('Save');
    const [save] = saveButtons();
    expect(save).toBeDefined();
    expect(save.disabled).toBe(false);
    expect(save.getAttribute('aria-label')).toBe('Save result for candidate-001');
    expect(save.textContent).toBe('');
    expect(save.querySelector('svg')).not.toBeNull();

    await act(async () => save.click());

    expect(buildEntryFor).toHaveBeenCalledWith(row);
    expect(button('Save result for candidate-001')).toBeDefined();
  });

  it('says why the page cannot save any row yet', async () => {
    const buildEntryFor = vi.fn((candidate: Candidate) => entryFor(candidate));

    await render(ready([candidate()]), {
      buildEntryFor,
      saveBlockedReason: 'The inputs changed after this result; recalculate so the saved snapshot matches them.',
    });

    const [save] = saveButtons();
    expect(save.disabled).toBe(true);
    const labelled = host.querySelector('[aria-label^="Save result unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('recalculate so the saved snapshot matches them');
  });

  it('refuses a row that reported no GPU count', async () => {
    const buildEntryFor = vi.fn((candidate: Candidate) => entryFor(candidate));

    await render(ready([candidate({ used_gpus: null })]), { buildEntryFor });

    const labelled = host.querySelector('[aria-label^="Save result unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('did not report the GPU count');
  });

  it('refuses an infeasible row', async () => {
    const buildEntryFor = vi.fn((candidate: Candidate) => entryFor(candidate));

    await render(ready([candidate({ status: 'timed_out' })]), { buildEntryFor });

    // A failed attempt lives behind the disclosure, so reveal it first.
    const disclosure = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('Show failed attempts'));
    expect(disclosure).toBeDefined();
    await act(async () => disclosure?.click());

    const labelled = host.querySelector('[aria-label^="Save result unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('Only feasible candidates can be saved');
  });
});

describe('FrontierPanel per-row deploy', () => {
  it('renders no deploy column when the experimental toggle is off', async () => {
    await render(ready([candidate({ engine: ENGINE })]));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Deploy');
    expect(deployButtons()).toHaveLength(0);
  });

  it('opens the dialog for the row that was clicked', async () => {
    const onDeploy = vi.fn();
    const row = candidate({ engine: ENGINE });

    await render(ready([row]), { deploymentEnabled: true, onDeploy });

    const buttons = deployButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(false);
    // The cell is an icon action, matching the Save column, not a text link.
    expect(buttons[0].textContent).toBe('');
    expect(buttons[0].querySelector('svg')).not.toBeNull();
    await act(async () => buttons[0].click());

    expect(onDeploy).toHaveBeenCalledWith(row);
  });

  it('disables deploy for a row without engine limits and says why', async () => {
    await render(ready([candidate()]), { deploymentEnabled: true, onDeploy: vi.fn() });

    const buttons = deployButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(true);
    const labelled = host.querySelector('[aria-label^="Deploy unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('did not report the engine limits');
  });

  it('disables deploy for a row that is not feasible', async () => {
    await render(
      ready([candidate({ status: 'timed_out', engine: ENGINE })]),
      { deploymentEnabled: true, onDeploy: vi.fn() },
    );

    // A failed attempt lives behind the disclosure, so reveal it first.
    const disclosure = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('Show failed attempts'));
    expect(disclosure).toBeDefined();
    await act(async () => disclosure?.click());

    const disabled = host.querySelector('[aria-label^="Deploy unavailable"]');
    expect(disabled?.getAttribute('aria-label')).toContain('Only feasible candidates can be deployed');
  });

  it('uses the page gate ahead of the row reason', async () => {
    await render(ready([candidate({ engine: ENGINE })]), {
      deploymentEnabled: true,
      onDeploy: vi.fn(),
      deployBlockedReason: 'A calculation is running; render when it finishes.',
    });

    const buttons = deployButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(true);
    const labelled = host.querySelector('[aria-label^="Deploy unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('A calculation is running');
  });
});

describe('FrontierPanel selection reporting', () => {
  it('reports the auto-selected recommendation so page actions can act on it', async () => {
    const onSelectionChange = vi.fn();
    const recommended = candidate({
      candidate_id: 'sizing-recommendation',
      recommended: true,
      engine: ENGINE,
      provenance_sources: ['sizing recommendation'],
    });

    await render(ready([recommended]), { onSelectionChange });

    expect(onSelectionChange).toHaveBeenLastCalledWith('sizing-recommendation');
  });

  it('reports a row the user selects', async () => {
    const onSelectionChange = vi.fn();
    const recommended = candidate({
      candidate_id: 'sizing-recommendation',
      recommended: true,
      engine: ENGINE,
      provenance_sources: ['sizing recommendation'],
    });
    const other = candidate({ candidate_id: 'candidate-000002', engine: ENGINE });

    await render(ready([recommended, other]), { onSelectionChange });

    const row = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('candidate-002'));
    expect(row).toBeDefined();
    await act(async () => row?.click());

    expect(onSelectionChange).toHaveBeenLastCalledWith('candidate-000002');
  });
});
