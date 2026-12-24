// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';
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
import type {
  Candidate,
  CandidateViews,
  DecisionFrontReport,
  FrontierState,
} from '@/lib/types/pareto';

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
    front: null,
  };
}

function readyWithFront(
  candidates: Candidate[],
  front: DecisionFrontReport,
): FrontierState {
  return {
    status: 'ready',
    candidates,
    views: null,
    sweep: null,
    front,
  };
}

function decisionFront(overrides: Partial<DecisionFrontReport> = {}): DecisionFrontReport {
  return {
    available: true,
    reason_code: null,
    reason: null,
    epsilon: 0.05,
    points: [
      {
        name: 'candidate-000001',
        basis: 'simulated',
        estimated_because: null,
        excluded: null,
        fronts: {
          XI: { answered: true, estimated: false, on_front: true, front_score: 0.82 },
          XT: { answered: true, estimated: false, on_front: false, front_score: 0.2 },
          IT: { answered: true, estimated: false, on_front: true, front_score: 0.91 },
          XIT: { answered: true, estimated: false, on_front: false, front_score: 0.4 },
        },
      },
      {
        name: 'candidate-000002',
        basis: 'estimated',
        estimated_because: 'The simulator reported no interactivity for this point.',
        excluded: null,
        fronts: {
          XI: { answered: true, estimated: true, on_front: true, front_score: 0.7 },
        },
      },
    ],
    certification: {
      available: true,
      alpha: 0.1,
      fronts: {
        XI: {
          bound: 0.9,
          training_pairs: 195,
          pairs: 2,
          certified: 1,
          coverage: 0.5,
          dominance_pairs: 1,
          certified_dominance: 1,
        },
      },
    },
    artifact: {
      dir: 'the shipped artifact',
      training_data_hash: 'sha256:abc',
      writer_commit: '519a9d96',
      role_counts: { fit: 10 },
      features: 28,
    },
    extrapolated: false,
    dimensions: [],
    front_basis: null,
    ...overrides,
  };
}

async function render(
  state: FrontierState,
  props: {
    onRetry?: () => void;
    retryDisabledReason?: string | null;
    deployEnabled?: boolean;
    deployAction?: 'deploy' | 'download';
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

function downloadButtons(): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
    .filter(candidate =>
      candidate.getAttribute('aria-label')?.startsWith('Download manifest for ') === true
      || candidate.closest('[aria-label^="Download manifest unavailable"]') != null,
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

describe('FrontierPanel table sorting', () => {
  const rows = (): Candidate[] => [
    candidate({ candidate_id: 'agg-tp2-r1-c32', used_gpus: 4, objectives: { throughput_per_user: 10, throughput_per_gpu: 300 } }),
    candidate({ candidate_id: 'agg-tp1-r1-c8', used_gpus: 2, objectives: { throughput_per_user: 20, throughput_per_gpu: 100 } }),
    candidate({ candidate_id: 'agg-tp1-r1-c64', used_gpus: 2, objectives: { throughput_per_user: 5, throughput_per_gpu: 500 } }),
  ];

  const firstColumn = (): string[] =>
    Array.from(host.querySelectorAll('tbody tr td:first-child button'))
      .map(cell => cell.textContent?.replace(/frontier|recommended/g, ''));

  const sortHeader = (label: string): HTMLButtonElement | undefined =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('thead th button'))
      .find(entry => entry.textContent?.startsWith(label));

  it('orders feasible rows by GPUs until a header is clicked', async () => {
    await render(ready(rows()));

    expect(firstColumn()).toEqual(['agg-tp1-r1-c8', 'agg-tp1-r1-c64', 'agg-tp2-r1-c32']);
  });

  it('sorts by a numeric column in both directions, then returns to the default order', async () => {
    await render(ready(rows()));

    const header = sortHeader('tok/s/GPU');
    expect(header).toBeDefined();

    await act(async () => header!.click());
    expect(firstColumn()).toEqual(['agg-tp1-r1-c8', 'agg-tp2-r1-c32', 'agg-tp1-r1-c64']);

    await act(async () => header!.click());
    expect(firstColumn()).toEqual(['agg-tp1-r1-c64', 'agg-tp2-r1-c32', 'agg-tp1-r1-c8']);

    await act(async () => header!.click());
    expect(firstColumn()).toEqual(['agg-tp1-r1-c8', 'agg-tp1-r1-c64', 'agg-tp2-r1-c32']);
  });

  it('leaves the name and status columns as plain headers', async () => {
    await render(ready(rows()));

    // Only the comparison columns sort; the row's name and its status are not
    // axes a reader ranks by.
    const sortable = Array.from(host.querySelectorAll('thead th'))
      // The Candidate header keeps its help popover trigger, which is a
      // button; only the sort controls count here.
      .filter(th => th.querySelector('button[class*="sortButton"]') != null)
      .map(th => th.textContent);
    expect(sortable).toEqual([
      'GPUs\u2195', 'tok/s/user\u2195', 'tok/s/GPU\u2195', 'TTFT\u2195', 'TPOT\u2195', 'Topology\u2195',
    ]);
  });

  it('marks the active header for assistive technology', async () => {
    await render(ready(rows()));

    await act(async () => sortHeader('TTFT')!.click());

    const active = host.querySelector('th[aria-sort="ascending"]');
    expect(active?.textContent).toContain('TTFT');
  });

  it('places rows without a value for the sort column after every valued row', async () => {
    const withMissing = [
      ...rows(),
      candidate({ candidate_id: 'agg-tp4-r1-c1', used_gpus: 8, objectives: { throughput_per_user: 1, throughput_per_gpu: null } as unknown as Candidate['objectives'] }),
    ];

    await render(ready(withMissing));
    await act(async () => sortHeader('tok/s/GPU')!.click());

    expect(firstColumn()).toEqual(['agg-tp1-r1-c8', 'agg-tp2-r1-c32', 'agg-tp1-r1-c64', 'agg-tp4-r1-c1']);
  });

  it('expands a collapsed table before sorting it, and re-collapsing restores the default order', async () => {
    const many = Array.from({ length: 14 }, (_, index) =>
      candidate({
        candidate_id: `agg-tp1-r1-c${index + 1}`,
        used_gpus: index + 1,
        objectives: { throughput_per_user: index + 1, throughput_per_gpu: (index + 1) * 10 },
      }),
    );
    const state = ready(many, {
      pareto_front: ['agg-tp1-r1-c1'],
      top_n: ['agg-tp1-r1-c2'],
    });

    await render(state);
    expect(host.querySelectorAll('tbody tr')).toHaveLength(2);

    await act(async () => sortHeader('tok/s/user')!.click());
    // Sorting ranks every evaluated row, not the collapsed subset.
    expect(host.querySelectorAll('tbody tr')).toHaveLength(14);
    expect(firstColumn()).toEqual(many.map(row => row.candidate_id));

    const collapse = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('Show only the frontier'));
    expect(collapse).toBeDefined();
    await act(async () => collapse!.click());

    expect(host.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(firstColumn()).toEqual(['agg-tp1-r1-c1', 'agg-tp1-r1-c2']);
  });
});

describe('FrontierPanel retry', () => {
  it.each([
    { status: 'error', message: 'Sweep failed' } satisfies FrontierState,
    ready([candidate({ status: 'infeasible' })]),
  ])('shows the reason and blocks retry in the $status state', async state => {
    const onRetry = vi.fn();
    const retry = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Retry Pareto sweep')!;
    const retryDisabledReason = 'Choose an available GPU system to run a Pareto sweep.';
    await render(state, { onRetry, retryDisabledReason });
    expect(retry().disabled).toBe(true);
    expect(host.textContent).toContain(retryDisabledReason);
    await act(async () => retry().click());
    expect(onRetry).not.toHaveBeenCalled();

    await render(state, { onRetry });
    expect(retry().disabled).toBe(false);
    await act(async () => retry().click());
    expect(onRetry).toHaveBeenCalledOnce();
  });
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
  it('renders no deploy column when the page offers no deployment action', async () => {
    await render(ready([candidate({ engine: ENGINE })]));

    expect(Array.from(host.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Deploy');
    expect(deployButtons()).toHaveLength(0);
  });

  it('opens the dialog for the row that was clicked', async () => {
    const onDeploy = vi.fn();
    const row = candidate({ engine: ENGINE });

    await render(ready([row]), { deployEnabled: true, onDeploy });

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
    await render(ready([candidate()]), { deployEnabled: true, onDeploy: vi.fn() });

    const buttons = deployButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(true);
    const labelled = host.querySelector('[aria-label^="Deploy unavailable"]');
    expect(labelled?.getAttribute('aria-label')).toContain('did not report the engine limits');
  });

  it('disables deploy for a row that is not feasible', async () => {
    await render(
      ready([candidate({ status: 'timed_out', engine: ENGINE })]),
      { deployEnabled: true, onDeploy: vi.fn() },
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
      deployEnabled: true,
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

describe('FrontierPanel row action follows the page action', () => {
  const iconPath = (node: Element | null) => node?.querySelector('svg path')?.getAttribute('d');
  const iconOf = (icon: React.ReactElement) =>
    /d="([^"]+)"/.exec(renderToStaticMarkup(icon))?.[1];

  async function tooltipFor(target: Element) {
    vi.useFakeTimers();
    try {
      await act(async () => {
        target.dispatchEvent(new MouseEvent('mouseenter'));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      return document.querySelector('[role="tooltip"]')?.textContent ?? null;
    } finally {
      vi.useRealTimers();
    }
  }

  const header = () => Array.from(host.querySelectorAll('th'))
    .map(cell => cell.textContent)
    .filter(text => text === 'Deploy' || text === 'Download');

  it('keeps the dashboard look when nothing says otherwise', async () => {
    await render(ready([candidate({ engine: ENGINE })]), { deployEnabled: true, onDeploy: vi.fn() });

    expect(header()).toEqual(['Deploy']);
    const [button] = deployButtons();
    expect(button.getAttribute('aria-label')).toMatch(/^Deploy /);
    expect(iconPath(button)).toBe(iconOf(<CubesIcon />));
    expect(await tooltipFor(button)).toBe("Deploy from this candidate's evaluated limits.");
  });

  it('is a Download column with the header control\'s icon, name and wording when asked', async () => {
    const onDeploy = vi.fn();
    const row = candidate({ engine: ENGINE });
    await render(ready([row]), { deployEnabled: true, deployAction: 'download', onDeploy });

    expect(header()).toEqual(['Download']);
    const [button] = downloadButtons();
    expect(button.getAttribute('aria-label')).toMatch(/^Download manifest for /);
    expect(iconPath(button)).toBe(iconOf(<DownloadIcon />));
    expect(await tooltipFor(button)).toBe(
      "Download this candidate's manifest, rendered from its evaluated limits.",
    );
    expect(host.textContent).not.toMatch(/Deploy/);

    await act(async () => button.click());
    expect(onDeploy).toHaveBeenCalledWith(row);
  });

  it('names the download in an unavailable row, with the same icon and the reason', async () => {
    await render(ready([candidate()]), { deployEnabled: true, deployAction: 'download', onDeploy: vi.fn() });

    const labelled = host.querySelector('[aria-label^="Download manifest unavailable for "]');
    expect(labelled?.getAttribute('aria-label')).toContain('did not report the engine limits');
    expect(iconPath(labelled)).toBe(iconOf(<DownloadIcon />));
    expect(host.querySelector('[aria-label^="Deploy"]')).toBeNull();
  });

  it('applies to the failed-attempts table as well', async () => {
    await render(
      ready([candidate({ status: 'timed_out', engine: ENGINE })]),
      { deployEnabled: true, deployAction: 'download', onDeploy: vi.fn() },
    );
    const disclosure = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('Show failed attempts'));
    await act(async () => disclosure?.click());

    expect(header()).toEqual(['Download']);
    expect(host.querySelector('[aria-label^="Download manifest unavailable for "]')).not.toBeNull();
  });
});

describe('FrontierPanel decision-stage prediction', () => {
  it('renders the predicted front beside the measured one, with its scores', async () => {
    await render(readyWithFront(
      [candidate(), candidate({ candidate_id: 'candidate-000002' })],
      decisionFront(),
    ));

    expect(host.textContent).toContain('Predicted frontier');
    expect(host.textContent).toContain('The decision stage predicts these placements');
    // The measured frontier is still present and is not replaced.
    expect(host.textContent).toContain('Pareto frontier');

    const predicted = host.querySelector('#decision-front-heading')?.closest('section')
      ?? host;
    expect(predicted.textContent).toContain('candidate-001');
    expect(predicted.textContent).toContain('candidate-002');
    expect(predicted.textContent).toContain('0.82');
    expect(predicted.textContent).toContain('est.');
    expect(predicted.textContent).toContain('simulated');
    expect(predicted.textContent).toContain('estimated');
  });

  it('marks a placement that rests on an untrained dimension as extrapolated', async () => {
    await render(readyWithFront([candidate()], decisionFront({
      extrapolated: true,
      dimensions: [
        { name: 'instances', class: 'c', note: 'not varied in training' },
      ],
    })));

    expect(host.textContent).toContain('Extrapolated placement');
    expect(host.textContent).toContain('instances');
    expect(host.textContent).toContain('extrapolated, not trained');
  });

  it('says when the fronts are the simulator’s own prediction', async () => {
    await render(readyWithFront([candidate()], decisionFront({ front_basis: 'simulator' })));

    expect(host.textContent).toContain('simulator’s own prediction');
  });

  it('shows a case the stage does not cover as a compact neutral note, not a card', async () => {
    const reason = 'The predicted frontier does not cover this model on this GPU.';
    await render(readyWithFront([candidate()], decisionFront({
      available: false,
      reason_code: 'case_not_covered',
      reason,
      points: [],
      certification: null,
      artifact: null,
    })));

    const note = host.querySelector('[data-reason-code="case_not_covered"]');
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain(reason);
    // The measured frontier stays the headline: no second card or warning.
    expect(host.querySelector('#decision-front-heading')).toBeNull();
    expect(host.textContent).not.toContain('Predicted frontier unavailable');
    expect(host.textContent).not.toContain('Decision stage');
    expect(note?.className).not.toContain('Warn');
    expect(host.textContent).not.toContain('Certification');
    expect(host.textContent).toContain('Pareto frontier');
  });

  it('explains an uncovered case in a help popover rather than in the line itself', async () => {
    await render(readyWithFront([candidate()], decisionFront({
      available: false,
      reason_code: 'case_not_covered',
      reason: 'The predicted frontier does not cover this model on this GPU.',
      points: [],
      certification: null,
      artifact: null,
    })));

    const trigger = host.querySelector('[data-reason-code="case_not_covered"] button');
    expect(trigger?.getAttribute('aria-label')).toBe('Help for predicted frontier coverage');
    expect(document.body.textContent).not.toContain('fitted on a fixed set of models');

    await act(async () => {
      (trigger as HTMLButtonElement).click();
    });

    expect(document.body.textContent).toContain('fitted on a fixed set of models');
    expect(document.body.textContent).not.toContain('--context');
  });

  it.each(['timeout', 'failed', 'out_of_budget', 'no_candidates'] as const)(
    'keeps a compact, warning-toned message for the %s reason',
    async code => {
      await render(readyWithFront([candidate()], decisionFront({
        available: false,
        reason_code: code,
        reason: 'The predicted frontier could not be computed for this sweep.',
        points: [],
        certification: null,
        artifact: null,
      })));

      const note = host.querySelector(`[data-reason-code="${code}"]`);
      expect(note?.textContent).toContain('Predicted frontier unavailable.');
      expect(note?.textContent).toContain('could not be computed for this sweep');
      expect(note?.className).toContain('Warn');
      expect(host.querySelector('#decision-front-heading')).toBeNull();
      expect(host.textContent).not.toContain('Certification');
    },
  );

  it('shows a service that sent no reason code as a generic unavailable message', async () => {
    await render(readyWithFront([candidate()], decisionFront({
      available: false,
      reason_code: null,
      reason: 'No prediction.',
      points: [],
      certification: null,
      artifact: null,
    })));

    expect(host.textContent).toContain('Predicted frontier unavailable.');
    expect(host.textContent).toContain('No prediction.');
  });

  it('reports the certification coverage the artifact states', async () => {
    await render(readyWithFront([candidate()], decisionFront()));

    expect(host.textContent).toContain('Certification');
    expect(host.textContent).toContain('XI: 1 of 2 pairs certified (50.0%).');
    expect(host.textContent).toContain('1 of 1 dominance decisions certified.');
  });

  it('says when the artifact states no certification bound', async () => {
    await render(readyWithFront([candidate()], decisionFront({
      certification: { available: false, alpha: null, fronts: {} },
    })));

    expect(host.textContent).toContain('no certification bound');
  });

  it('renders no predicted section when the service sent no report', async () => {
    await render(ready([candidate()]));

    expect(host.textContent).not.toContain('Predicted frontier');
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

describe('FrontierPanel table rows', () => {
  const id = (index: number) => `candidate-${String(index).padStart(6, '0')}`;
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      candidate({
        candidate_id: id(index + 1),
        used_gpus: index + 1,
        objectives: { throughput_per_user: 100 - index, throughput_per_gpu: 10 + index },
      }),
    );
  const tableRows = () => host.querySelectorAll('tbody tr').length;
  const views: CandidateViews = {
    pareto_front: [id(3), id(17), id(30)],
    top_n: [id(5)],
  };
  const disclosure = (label: string) =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith(label));

  it('opens a long table on the frontier and the best rows, and says how many it leaves out', async () => {
    await render(ready(many(40), views));

    expect(tableRows()).toBe(4);
    expect(host.textContent).toContain('4 of 40 feasible');
    expect(disclosure('Show 36 other evaluated candidates')).toBeDefined();
  });

  it('shows every feasible row on request and collapses again', async () => {
    await render(ready(many(40), views));

    await act(async () => disclosure('Show 36 other evaluated candidates')?.click());

    expect(tableRows()).toBe(40);
    const hide = disclosure('Show only the frontier');
    expect(hide?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => hide?.click());

    expect(tableRows()).toBe(4);
  });

  it('keeps a row the reader selected in the collapsed table', async () => {
    await render(ready(many(40), views));
    await act(async () => disclosure('Show 36 other evaluated candidates')?.click());
    const row = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(entry => entry.textContent?.startsWith('candidate-025'));
    await act(async () => row?.click());

    await act(async () => disclosure('Show only the frontier')?.click());

    expect(tableRows()).toBe(5);
    expect(host.textContent).toContain('candidate-025');
  });

  it('shows a short table whole, with no disclosure', async () => {
    await render(ready(many(8), views));

    expect(tableRows()).toBe(8);
    expect(disclosure('Show ')).toBeUndefined();
    expect(host.textContent).not.toContain('feasible. Select');
  });

  it('keeps failed attempts behind their own disclosure', async () => {
    const failed = candidate({
      candidate_id: id(99),
      status: 'infeasible',
      reason_category: 'latency_sla',
      objectives: null,
    });

    await render(ready([...many(40), failed], views));

    expect(disclosure('Show failed attempts (1)')).toBeDefined();
    expect(disclosure('Show 36 other evaluated candidates')).toBeDefined();
  });
});
