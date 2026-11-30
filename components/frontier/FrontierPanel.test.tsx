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
import type { DebugRecord } from '@/lib/debug/types';
import type { EngineSection } from '@/lib/api/engine';
import type { Candidate, CandidateViews, FrontierState } from '@/lib/types/pareto';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
const writeText = vi.fn(async (_text: string) => undefined);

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

function replay(): DebugRecord {
  return {
    endpoint: '/recommend',
    simulator: 'aisimulate',
    execution: 'in_process',
    created_at: 1_730_000_000,
    versions: {},
    selection: null,
    notes: [],
    invocations: [{
      id: 'candidate-1',
      label: 'Candidate c1',
      command: 'aisimulate predict -c candidate-1.yaml --format json',
      execution: 'in_process',
      group: null,
      candidate_id: 'candidate-000001',
      notes: [],
      files: [{ path: 'candidate-1.yaml', contents: 'engine: {}\n' }],
    }],
    script: null,
  };
}

/** The record a sizing recommendation carries: a search, not one candidate. */
function sizingReplay(): DebugRecord {
  return {
    endpoint: '/recommend',
    simulator: 'aisimulate',
    execution: 'in_process',
    created_at: 1_730_000_000,
    versions: {},
    selection: '1 GPUs, agg, 16 evaluated',
    notes: [],
    invocations: [
      {
        id: 'gpu-window-1-16',
        label: 'GPU window 1-16',
        command: 'aisimulate recommend -c gpu-window-1-16.yaml --format json',
        execution: 'in_process',
        group: 'Search windows',
        candidate_id: null,
        notes: [],
        files: [{ path: 'gpu-window-1-16.yaml', contents: 'target:\n  gpus: 16\n' }],
      },
      {
        id: 'memory-estimate',
        label: 'Memory estimate',
        command: 'python memory-estimate.py',
        execution: 'in_process',
        group: null,
        candidate_id: null,
        notes: [],
        files: [{ path: 'memory-estimate.py', contents: 'print(1)\n' }],
      },
    ],
    script: null,
  };
}

function ready(
  candidates: Candidate[],
  record: DebugRecord | null,
  views: CandidateViews = {
    pareto_front: ['candidate-000001'],
    top_n: ['candidate-000001'],
  },
  sizingRecord: DebugRecord | null = null,
): FrontierState {
  return {
    status: 'ready',
    candidates,
    views,
    sweep: null,
    replay: record,
    sizingReplay: sizingRecord,
  };
}

async function render(
  state: FrontierState,
  props: {
    deploymentEnabled?: boolean;
    onDeploy?: (candidate: Candidate) => void;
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
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  writeText.mockClear();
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
    const state = ready([first, second], null, {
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

describe('FrontierPanel candidate replay', () => {
  it('copies the command and input files recorded for that candidate', async () => {
    await render(ready([candidate()], replay()));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).toContain('Save');

    const copy = button('Copy command for candidate-001');
    expect(copy).toBeDefined();
    await act(async () => copy!.click());

    expect(writeText).toHaveBeenCalledTimes(1);
    const bundle = writeText.mock.calls[0][0];
    expect(bundle).toContain("cat > 'candidate-1.yaml'");
    expect(bundle).toContain('aisimulate predict -c candidate-1.yaml --format json');
    expect(button('Command copied for candidate-001')).toBeDefined();
    expect(host.textContent).toContain('Command for candidate-001 copied with its input files.');
  });

  it('labels the sweep command when a matched row shows sizing figures', async () => {
    await render(ready([
      candidate({ provenance_sources: ['sizing recommendation'], recommended: true }),
    ], replay()));

    expect(button('Copy sweep command for candidate-001')).toBeDefined();
    expect(button('Copy command for candidate-001')).toBeUndefined();
  });

  it('shows a failed copy instead of silently keeping the copy icon', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    await render(ready([candidate()], replay()));

    const copy = button('Copy command for candidate-001');
    await act(async () => copy!.click());

    expect(button('Command copy failed for candidate-001')).toBeDefined();
    expect(host.textContent).toContain('Could not copy the command for candidate-001.');
    const status = host.querySelector('[role="status"]');
    expect(status?.getAttribute('class')).toContain('replayStatusError');
  });

  it('explains a row the sweep recorded no command for instead of copying another', async () => {
    await render(ready([candidate({ candidate_id: 'candidate-000002' })], replay()));

    expect(button('Copy command for candidate-002')).toBeUndefined();
    const unavailable = host.querySelector('[aria-label^="Save unavailable for candidate-002"]');
    expect(unavailable).not.toBeNull();
    expect(unavailable?.getAttribute('aria-label')).toContain('did not report a command to save');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('offers no save column when the response carried no record', async () => {
    await render(ready([candidate()], null));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Save');
    expect(button('Copy command for candidate-001')).toBeUndefined();
  });

  it('offers the sizing run for a row projected from the sizing response', async () => {
    await render(
      ready(
        [candidate({
          candidate_id: 'sizing-recommendation',
          recommended: true,
          provenance_sources: ['sizing recommendation'],
        })],
        replay(),
        undefined,
        sizingReplay(),
      ),
    );

    const copy = button('Copy sizing run command for Sizing recommendation');
    expect(copy).toBeDefined();
    expect(copy?.disabled).toBe(false);
    await act(async () => copy!.click());

    const bundle = writeText.mock.calls[writeText.mock.calls.length - 1][0];
    expect(bundle).toContain("cat > 'gpu-window-1-16.yaml'");
    expect(bundle).toContain("cat > 'memory-estimate.py'");
    expect(bundle).toContain('aisimulate recommend -c gpu-window-1-16.yaml --format json');
    expect(bundle).toContain('python memory-estimate.py');
    expect(button('Sizing run command copied for Sizing recommendation')).toBeDefined();
  });

  it('keeps a projected row unavailable when neither response reported a command', async () => {
    await render(ready([candidate({
      candidate_id: 'sizing-recommendation',
      recommended: true,
      provenance_sources: ['sizing recommendation'],
    })], replay()));

    const unavailable = host.querySelector('[aria-label^="Save unavailable for Sizing recommendation"]');
    expect(unavailable?.getAttribute('aria-label')).toContain('projected from the sizing response');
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
};

describe('FrontierPanel per-row deploy', () => {
  it('renders no deploy column when the experimental toggle is off', async () => {
    await render(ready([candidate({ engine: ENGINE })], null));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Deploy');
    expect(deployButtons()).toHaveLength(0);
  });

  it('opens the dialog for the row that was clicked', async () => {
    const onDeploy = vi.fn();
    const row = candidate({ engine: ENGINE });

    await render(ready([row], null), { deploymentEnabled: true, onDeploy });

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
    await render(ready([candidate()], null), { deploymentEnabled: true, onDeploy: vi.fn() });

    const buttons = deployButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(true);
    const labelled = host.querySelector('[aria-label^="Deploy unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('did not report the engine limits');
  });

  it('disables deploy for a row that is not feasible', async () => {
    await render(
      ready([candidate({ status: 'timed_out', engine: ENGINE })], null),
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

    await render(ready([recommended], replay()), { onSelectionChange });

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

    await render(ready([recommended, other], replay()), { onSelectionChange });

    const row = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('candidate-002'));
    expect(row).toBeDefined();
    await act(async () => row?.click());

    expect(onSelectionChange).toHaveBeenLastCalledWith('candidate-000002');
  });
});
