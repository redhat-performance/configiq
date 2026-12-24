// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecommendParams } from '@/contexts/RecommendContext';
import type { RecommendResult } from '@/lib/api/recommend';
import type { EngineSection } from '@/lib/api/engine';
import type { Candidate, FrontierState } from '@/lib/types/pareto';
import { registryPair } from '@/lib/tested-models/__fixtures__/pair';
import { validatedModelIds, type RegistryPair } from '@/lib/tested-models/registry-types';

// The page reads its shared view through `useSearchParams`. Tests mount it
// directly, so supply the current window search rather than the app router.
const navigation = vi.hoisted(() => ({ search: '' }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

const startSizing = vi.hoisted(() => vi.fn());
const startPareto = vi.hoisted(() => vi.fn());
const recommendState = vi.hoisted(() => ({
  isLoading: false,
  runMode: null as null | 'sizing' | 'pareto',
  params: null as Record<string, unknown> | null,
  result: null as RecommendResult | null,
  frontier: { status: 'idle' } as FrontierState,
}));

vi.mock('@/contexts/RecommendContext', () => ({
  useRecommend: () => ({
    params: recommendState.params,
    runMode: recommendState.runMode,
    isLoading: recommendState.isLoading,
    result: recommendState.result,
    error: null,
    errorCode: null,
    elapsed: 0,
    debugRequest: null,
    debugResponse: null,
    debugStatus: null,
    debugDuration: null,
    frontier: recommendState.frontier,
    startSizing,
    startPareto,
    reset: vi.fn(),
  }),
}));

// Whether this deployment can render an artifact to download. Off by default so
// a test opts in to the standalone control.
const renderCapability = vi.hoisted(() => ({ available: false }));

const settings = vi.hoisted(() => ({
  simulator: 'aisim',
  costingsEnabled: false,
  applyViewForSession: vi.fn((view: { simulator?: string }) => {
    // Model the production replacement: an override without a simulator falls
    // back to the saved profile.
    settings.simulator = view.simulator ?? 'aisim';
  }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({
    hydrated: true,
    hfToken: '',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    defaultSystem: 'h200_sxm',
    inferenceBackend: 'vllm',
    backendVersion: '0.9.0',
    simulator: settings.simulator,
    costingsEnabled: settings.costingsEnabled,
    pricingSource: 'merged',
    preferredCloudProvider: null,
    setDefaultSystem: vi.fn(),
    setDefaultModel: vi.fn(),
    applyViewForSession: settings.applyViewForSession,
  }),
}));

const versionSupport = vi.hoisted(() => ({
  aisim: {} as Record<string, { disaggregated: boolean }>,
  blis: {} as Record<string, { disaggregated: boolean }>,
}));

// A simulator's fabric capability is catalog data, so the fixture keeps it in
// one place: the default shape claims no fabric, and the fabric-specific tests
// opt into the capability they exercise.
const aisimFabric = vi.hoisted(() => ({
  required: false,
  networks: [] as string[],
  defaultNetwork: null as string | null,
}));

// Which comparison options a capacity run can return, as the catalog reports it.
const capacityCapability = vi.hoisted(() => ({ disaggregated: false }));

vi.mock('@/lib/hooks/useCatalog', () => {
  const buildCatalog = () => {
  const backend = {
    id: 'vllm',
    aisimulateId: 'vllm',
    versions: ['0.9.0'],
    defaultVersion: '0.9.0',
    memoryFraction: null,
    memoryFractionKind: 'of_total',
    runtimeField: 'gpu_memory_utilization',
    systems: {},
    systemDefaults: {},
    disaggregationRequiresFabric: true,
    capacityOptions: { disaggregated: capacityCapability.disaggregated },
  };
  const aisimBackend = {
    ...backend,
    disaggregationRequiresFabric: aisimFabric.required,
    versionSupport: versionSupport.aisim,
  };
  const blisBackend = { ...backend, versionSupport: versionSupport.blis };
  const catalog = {
    modelOptions: ['Qwen/Qwen2.5-7B-Instruct'],
    gpuOptions: [
      { systemId: 'h200_sxm', label: 'NVIDIA H200', vendor: 'nvidia', vramGb: 141, tdpWatts: 700 },
      { systemId: 'h100_sxm', label: 'NVIDIA H100', vendor: 'nvidia', vramGb: 80, tdpWatts: 700 },
    ],
    modelSpecs: new Map(),
    networkOptions: ['ib-400g'],
    backendOptions: [aisimBackend],
    simulators: [
      { id: 'aisim', label: 'AISim', version: null, default: true },
      { id: 'blis', label: 'BLIS', version: 'test-blis', default: false },
    ],
    simulatorSupport: {
      aisim: {
        id: 'aisim',
        label: 'AISim',
        version: null,
        recommendSearch: 'single',
        modelsExhaustive: true,
        modelSpecs: new Map(),
        networks: aisimFabric.networks,
        defaultNetwork: aisimFabric.defaultNetwork,
        models: ['Qwen/Qwen2.5-7B-Instruct'],
        systems: ['h200_sxm'],
        backends: [aisimBackend],
        objectives: ['min_gpus', 'throughput_demand', 'concurrency_capacity', 'pareto'],
      },
      // The second catalog prices the linked system that the default one does
      // not offer, so accepting the shared simulator makes it selectable again.
      blis: {
        id: 'blis',
        label: 'BLIS',
        version: 'test-blis',
        recommendSearch: 'single',
        modelsExhaustive: true,
        modelSpecs: new Map(),
        networks: ['ib-400g'],
        defaultNetwork: 'ib-400g',
        models: ['Qwen/Qwen2.5-7B-Instruct'],
        systems: ['h200_sxm', 'h100_sxm'],
        backends: [blisBackend],
        objectives: ['min_gpus', 'throughput_demand', 'concurrency_capacity', 'pareto'],
      },
    },
    objectives: ['min_gpus', 'throughput_demand', 'concurrency_capacity', 'pareto'],
    timeoutSeconds: 60,
    isLoading: false,
  };
  return catalog;
  };
  return {
    useCatalog: () => buildCatalog(),
    engineVersionSupport: (
      engine: { versionSupport?: Record<string, { disaggregated: boolean }> } | null,
      version: string | null,
    ) => (engine && version ? engine.versionSupport?.[version] ?? null : null),
  };
});

const registry = vi.hoisted(() => ({ pairs: [] as RegistryPair[], isAvailable: false }));
vi.mock('@/lib/hooks/useTestedModels', () => ({
  useTestedModels: () => ({
    ...registry,
    isLoading: false,
    validatedModelIds: validatedModelIds(registry),
  }),
}));

vi.mock('@/lib/hooks/useTestedClassifier', () => ({
  useTestedClassifier: () => ({ prediction: null, isLoading: false }),
}));

vi.mock('@/contexts/CostAssumptionsContext', async () => {
  const { DEFAULT_COST_ASSUMPTIONS } = await import('@/lib/costing-assumptions');
  return {
    useCostAssumptions: () => ({
      assumptions: DEFAULT_COST_ASSUMPTIONS, overrides: {}, hydrated: true, storageError: false,
      updateAssumption: () => undefined, resetAssumptions: () => undefined,
    }),
  };
});

vi.mock('@/lib/hooks/useInfrastructureOffers', async () => {
  const { rentalOffer, serverOffer } = await import('@/lib/hybrid-savings/__fixtures__/offers');
  return {
    useInfrastructureOffers: () => ({
      rented: [rentalOffer({ id: 'aws-h200-8', systemId: 'h200_sxm', instanceName: 'p5e.48xlarge', gpuCount: 8, hourlyCost: 40 })],
      purchased: [serverOffer({ id: 'h200_sxm:server:8', systemId: 'h200_sxm', gpuCount: 8, purchasePrice: 370_000, installationCost: 18_900 })],
      sources: {}, rejectedRecords: 0, isLoading: false, error: null, stale: false,
    }),
  };
});

vi.mock('@/lib/huggingface/fetch-config', () => ({
  fetchModelConfig: vi.fn(async () => ({ success: false, error: 'not used' })),
}));

vi.mock('@/lib/app-config', () => ({
  getAppConfig: () => ({
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    defaultSystem: 'h200_sxm',
    defaultOpenModel: 'Qwen/Qwen2.5-7B-Instruct',
    defaultFrontierModel: 'claude-fable-5',
    defaultBackend: 'vllm',
    approvedModels: [],
    huggingFaceModels: [],
    suggestedModelNames: [],
    modelRequestUrl: '',
    workloadPresets: [
      { key: 'rag', label: 'RAG / Search', isl: 16384, osl: 512, prefix: 2000 },
      { key: 'voice', label: 'Voice / Real-time', isl: 512, osl: 128, prefix: 100 },
    ],
    concurrencyPresets: [],
  }),
}));

// Capture the link builder so a test can read the URL the page would copy.
const shareUrl = vi.hoisted(() => ({
  getUrl: null as null | (() => string | null),
}));
vi.mock('@/components/help/CopyLinkButton', () => ({
  CopyLinkButton: (props: { getUrl: () => string | null }) => {
    shareUrl.getUrl = props.getUrl;
    return null;
  },
}));
vi.mock('@/components/help/TourButton', () => ({ TourButton: () => null }));

// The page decides whether a result can be saved; the control's own rendering
// and storage behaviour are tested with the component.
const saveControl = vi.hoisted(() => ({
  disabledReason: null as string | null,
  accessibleName: undefined as string | undefined,
  buildEntry: null as null | (() => { kind: string; link: string } | null),
}));
vi.mock('@/components/comparison/SaveToComparisonButton', () => ({
  SaveToComparisonButton: (props: {
    disabledReason: string | null;
    accessibleName?: string;
    buildEntry: () => { kind: string; link: string } | null;
  }) => {
    saveControl.disabledReason = props.disabledReason;
    saveControl.accessibleName = props.accessibleName;
    saveControl.buildEntry = props.buildEntry;
    return null;
  },
}));

// The header action is a page-level control; the dialog it opens has its own
// tests. Capture the props the page resolves for it.
const deployControl = vi.hoisted(() => ({
  engine: null as EngineSection | null,
  accessibleName: undefined as string | undefined,
  disabledReason: null as string | null,
}));
vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilities: () => {
    const available = { available: true, reason: null };
    return {
      costings: available, hfConfig: available, inferencex: available, assistant: available,
      deploy: { available: renderCapability.available, reason: null },
    };
  },
}));
vi.mock('@/components/deploy/DownloadManifestButton', () => ({
  DownloadManifestButton: (props: {
    engine: EngineSection | null;
    accessibleName?: string;
    disabledReason: string | null;
  }) => {
    deployControl.engine = props.engine;
    deployControl.accessibleName = props.accessibleName;
    deployControl.disabledReason = props.disabledReason;
    return null;
  },
}));

// The framing dashboard is what allows a cluster deployment. Capture the
// candidate dialog's props so the suite can check the page mounts it from the
// same value that shows the header action.
const embed = vi.hoisted(() => ({ canDeploy: false }));
vi.mock('@/contexts/EmbedContext', () => ({
  useEmbed: () => ({ canDeploy: embed.canDeploy }),
}));

const candidateDialog = vi.hoisted(() => ({
  engine: null as EngineSection | null,
  concurrency: null as number | null,
}));
vi.mock('@/components/deploy/ClusterDeployButton', () => ({
  ClusterDeployButton: () => null,
  DeploymentDialog: (props: { engine: EngineSection | null; concurrency?: number | null }) => {
    candidateDialog.engine = props.engine;
    candidateDialog.concurrency = props.concurrency ?? null;
    return null;
  },
}));

// The panel owns candidate selection; this suite checks that the page wires
// that selection into its header actions.
const frontierProps = vi.hoisted(() => ({
  gpuLabel: '',
  retryDisabledReason: null as string | null,
  onRetry: null as (() => void) | null,
}));
const rowAction = vi.hoisted(() => ({
  enabled: undefined as boolean | undefined,
  action: undefined as string | undefined,
}));

vi.mock('@/components/frontier/FrontierPanel', async () => {
  const React = await import('react');
  return {
    FrontierPanel: ({ state, onSelectionChange, onDeploy, deployEnabled, deployAction, gpuLabel, retryDisabledReason, onRetry }: {
      state: { status: string; candidates?: Array<{ candidate_id: string; engine?: EngineSection | null }> };
      onSelectionChange?: (candidateId: string | null) => void;
      onDeploy?: (candidate: unknown) => void;
      gpuLabel: string;
      retryDisabledReason: string | null;
      onRetry: () => void;
      deployEnabled?: boolean;
      deployAction?: string;
    }) => {
      Object.assign(frontierProps, { gpuLabel, retryDisabledReason, onRetry });
      rowAction.enabled = deployEnabled;
      rowAction.action = deployAction;
      const row = state.status === 'ready' ? state.candidates?.[0] ?? null : null;
      React.useEffect(() => {
        onSelectionChange?.(row?.candidate_id ?? null);
        if (row) onDeploy?.(row);
      }, [row, onDeploy, onSelectionChange]);
      return null;
    },
  };
});

const { default: Sizing } = await import('./Sizing');

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  startSizing.mockClear();
  startPareto.mockClear();
  for (const support of [versionSupport.aisim, versionSupport.blis]) {
    for (const version of Object.keys(support)) delete support[version];
  }
  recommendState.isLoading = false;
  recommendState.runMode = null;
  recommendState.params = null;
  recommendState.result = null;
  recommendState.frontier = { status: 'idle' };
  registry.pairs = [];
  registry.isAvailable = false;
  saveControl.disabledReason = null;
  saveControl.accessibleName = undefined;
  saveControl.buildEntry = null;
  deployControl.engine = null;
  deployControl.accessibleName = undefined;
  deployControl.disabledReason = null;
  embed.canDeploy = false;
  rowAction.enabled = undefined;
  rowAction.action = undefined;
  candidateDialog.engine = null;
  candidateDialog.concurrency = null;
  renderCapability.available = false;
  aisimFabric.required = false;
  aisimFabric.networks = [];
  aisimFabric.defaultNetwork = null;
  capacityCapability.disaggregated = false;
  settings.simulator = 'aisim';
  settings.costingsEnabled = false;
  settings.applyViewForSession.mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [] }),
  })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState({}, '', '/recommend');
  vi.unstubAllGlobals();
});

async function mountAt(search: string) {
  window.history.replaceState({}, '', `/recommend${search}`);
  navigation.search = window.location.search;
  await act(async () => {
    root.render(<Sizing />);
    await Promise.resolve();
  });
}

/**
 * Open the customize panel, once.
 *
 * The panel toggles on every press, so a test that opens it before pressing a
 * control must not open it twice. Every helper below goes through this.
 */
async function expandRequestInputs() {
  const isOpen = Array.from(container.querySelectorAll('label'))
    .some(label => (label.textContent ?? '').includes('Avg input tokens (ISL)'));
  if (isOpen) return;
  await act(async () => {
    Array.from(container.querySelectorAll('button'))
      .find(button => (button.textContent ?? '').startsWith('Adjust?'))
      ?.click();
    await Promise.resolve();
  });
}

async function calculate(): Promise<RecommendParams> {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.textContent === 'Calculate');
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
  expect(startSizing).toHaveBeenCalled();
  const calls = startSizing.mock.calls;
  return calls[calls.length - 1][0] as RecommendParams;
}

async function pareto(): Promise<RecommendParams> {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.textContent === 'Pareto frontier');
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
  expect(startPareto).toHaveBeenCalled();
  const calls = startPareto.mock.calls;
  return calls[calls.length - 1][0] as RecommendParams;
}

const ENGINE: EngineSection = {
  model: 'Qwen/Qwen2.5-7B-Instruct',
  backend: 'vllm',
  backend_version: '0.9.0',
  mode: 'agg',
  agg: null,
  prefill: null,
  decode: null,
  router: null,
};

function resultFixture(): RecommendResult {
  return {
    requestId: 'rec-1',
    status: 'completed',
    simulator: 'aisim',
    fabric: null,
    mode: 'agg',
    recommendation: {
      gpusNeeded: 1,
      gpusPerReplica: 1,
      totalGpus: 1,
      replicasNeeded: 1,
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      dataParallelSize: 1,
      contextParallelSize: 1,
      moeTensorParallelSize: null,
      moeExpertParallelSize: null,
      batchSize: 32,
    },
    phases: { prefill: null, decode: null, encode: null },
    performance: { ttftLatencyMs: 180, tpotMs: 22, requestLatencyMs: 3000, concurrency: 32 },
    throughput: { tokensPerSecond: 900, tokensPerSecondPerGpu: 900, tokensPerSecondPerUser: 28 },
    memory: {
      value: 30,
      unit: 'GB',
      breakdown: { weightsGb: 15, kvCacheGb: 13, overheadGb: 2 },
    },
    memoryAvailable: true,
    engineVersion: '0.9.0',
    engine: ENGINE,
    precision: { weights: 'bf16', kvCache: 'bf16' },
    metadata: {
      modelPath: 'Qwen/Qwen2.5-7B-Instruct',
      system: 'h200_sxm',
      inputTokens: 512,
      outputTokens: 128,
      targetTtftMs: 500,
      durationMs: 12,
    },
    warnings: [],
  };
}

function readyFrontier(): FrontierState {
  const row: Candidate = {
    candidate_id: 'candidate-000001',
    status: 'feasible',
    reason_category: null,
    mode: 'agg',
    topology: { deployment_mode: 'agg', tp: 1, pp: 1, attention_dp: 1, replicas: 1 },
    used_gpus: 1,
    metrics: { mean_ttft_ms: 180, mean_tpot_ms: 22 },
    objectives: { throughput_per_user: 28, throughput_per_gpu: 900 },
    transfer_delay_modeled: false,
    provenance_sources: ['sdk'],
    simulator: 'aisim',
    engine: ENGINE,
  };
  return {
    status: 'ready',
    candidates: [row],
    views: null,
    sweep: null,
    front: null,
  };
}

/** The same sweep, with its selected row projected from the sizing result. */
function projectionFrontier(): FrontierState {
  const frontier = readyFrontier();
  if (frontier.status !== 'ready') throw new Error('expected a ready frontier');
  return {
    ...frontier,
    candidates: frontier.candidates.map(row => ({
      ...row,
      provenance_sources: ['sizing recommendation'],
    })),
  };
}

/**
 * Leave the page in the state a finished sweep produces: the sizing
 * recommendation's own result beside a ready frontier. The mock provider is
 * not reactive, so the page is mounted again to read the new state.
 */
async function finishPareto(options: {
  result?: RecommendResult | null;
  frontier?: FrontierState;
  /** A shared view the page should still be showing, rather than the defaults. */
  search?: string;
} = {}) {
  const search = options.search ?? '';
  await mountAt(search);
  const sent = await pareto();
  recommendState.runMode = 'pareto';
  recommendState.params = sent as unknown as Record<string, unknown>;
  recommendState.result = options.result === undefined ? resultFixture() : options.result;
  recommendState.frontier = options.frontier ?? readyFrontier();
  await mountAt(search);
  return sent;
}

/**
 * Mount a view for a simulator whose catalog reports that it models P/D through
 * an inter-node fabric. The fixture that declares the capability is selected
 * here, so the fabric tests exercise the control rather than assume it.
 */
async function mountFabricView(search: string) {
  settings.simulator = 'blis';
  await mountAt(search);
}

/**
 * Press a serving mode in the expanded panel.
 *
 * Pressing the selected mode is the only way back to the unpinned default, so
 * every clear-control test goes through this.
 */
async function pressView(label: 'Aggregated' | 'Disaggregated') {
  await expandRequestInputs();
  const view = container.querySelector('[role="group"][aria-label="Serving mode"]');
  const button = Array.from(view?.querySelectorAll('button') ?? [])
    .find(candidate => candidate.textContent === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
}

async function selectDisaggregated() {
  await expandRequestInputs();
  const disaggregated = Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent === 'Disaggregated');
  expect(disaggregated).toBeDefined();
  expect(disaggregated?.hasAttribute('disabled')).toBe(false);
  // Pressing the selected mode clears it, so only press when it is not pinned.
  if (disaggregated?.getAttribute('aria-pressed') === 'true') return;
  await act(async () => {
    disaggregated?.click();
    await Promise.resolve();
  });
}

/** Switch the sizing goal in the page's goal toggle group. */
async function pressGoal(label: 'Latency SLO' | 'Throughput demand') {
  const group = container.querySelector('[role="group"][aria-label="Sizing goal"]');
  const button = Array.from(group?.querySelectorAll('button') ?? [])
    .find(candidate => candidate.textContent === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
}

async function acceptSharedSimulator() {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => /Use BLIS for this view/.test(candidate.textContent ?? ''));
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
}

describe('recommend sizing tested GPU selection', () => {
  const model = 'Qwen/Qwen2.5-7B-Instruct';
  const testedOnly = () => container.querySelector<HTMLInputElement>('#adv-model-validated-only')!;
  const button = (label: string) => [...container.querySelectorAll('button')].find(candidate => candidate.textContent === label)!;
  const gpuOptions = () => [...document.querySelectorAll<HTMLElement>('#adv-gpu [role="option"]')];

  it('uses the validated GPU and preserves the submitted label in the retained result and frontier', async () => {
    registry.pairs = [registryPair(model, 'h100_sxm'), registryPair(model, 'h200_sxm', 'measured_no_envelope')];
    registry.isAvailable = true;
    settings.simulator = 'blis';
    const sent = await finishPareto();
    expect(sent.system).toBe('h200_sxm');
    const picker = container.querySelector('label[for="adv-gpu"]')!.closest('div')!.querySelector('button')!;
    await act(async () => picker.click());
    expect(gpuOptions().find(option => option.textContent?.includes('NVIDIA H100'))?.textContent).toContain('Tested');
    expect(gpuOptions().find(option => option.textContent?.includes('NVIDIA H200'))?.textContent).not.toContain('Tested');
    await act(async () => picker.click());

    await act(async () => testedOnly().click());
    expect(container.textContent).toContain('Inputs have changed');
    expect(container.querySelector('[data-testid="recommend-gpus"]')?.textContent).toContain('NVIDIA H200');
    expect(frontierProps.gpuLabel).toBe('NVIDIA H200');
    await act(async () => picker.click());
    expect(gpuOptions().map(option => option.textContent)).toEqual([expect.stringContaining('NVIDIA H100')]);
    await act(async () => picker.click());
    expect((await calculate()).system).toBe('h100_sxm');
  });

  it('blocks the Pareto retry handler when the filter clears the GPU', async () => {
    registry.pairs = [registryPair(model, 'h100_sxm')];
    registry.isAvailable = true;
    await finishPareto({ frontier: { status: 'error', message: 'Sweep failed' } });
    expect(frontierProps.retryDisabledReason).toBeNull();
    await act(async () => testedOnly().click());
    expect(button('Calculate').disabled).toBe(true);
    expect(button('Pareto frontier').disabled).toBe(true);
    expect(frontierProps.retryDisabledReason).toContain('Choose an available GPU system');
    expect(container.textContent).toContain('No tested GPU systems are available');
    expect(frontierProps.onRetry).not.toBeNull();
    await act(async () => frontierProps.onRetry!());
    expect(startPareto).toHaveBeenCalledTimes(1);
  });
});

describe('recommend sizing shared views', () => {
  it('asks for a result before offering to save one', async () => {
    await mountAt('');

    expect(saveControl.disabledReason).toContain('Run a calculation first');
  })

  it('does not offer to save a running calculation', async () => {
    recommendState.isLoading = true;

    await mountAt('');

    expect(saveControl.disabledReason).toContain('A calculation is running');
  })

  it('saves the row the frontier panel selects', async () => {
    await finishPareto();

    expect(saveControl.disabledReason).toBeNull();
    expect(saveControl.accessibleName).toBe('candidate-001');
    expect(saveControl.buildEntry?.()?.kind).toBe('candidate');
  })

  it('saves the sizing result when the selected row is its projection', async () => {
    await finishPareto({ frontier: projectionFrontier() });

    expect(saveControl.disabledReason).toBeNull();
    expect(saveControl.accessibleName).toBe('candidate-001');
    expect(saveControl.buildEntry?.()?.kind).toBe('result');
  })

  it('still saves a measured row when the sizing half did not complete', async () => {
    await finishPareto({ result: null });

    expect(saveControl.disabledReason).toBeNull();
    expect(saveControl.buildEntry?.()?.kind).toBe('candidate');
  })

  it('asks for a selection before saving from an empty sweep', async () => {
    await finishPareto({
      frontier: { status: 'ready', candidates: [], views: null, sweep: null, front: null },
    });

    expect(saveControl.disabledReason).toContain('Select a candidate in the table');
  })

  it('deploys the row the frontier panel selects', async () => {
    renderCapability.available = true;

    await finishPareto();

    expect(deployControl.disabledReason).toBeNull();
    expect(deployControl.engine).toEqual(ENGINE);
    expect(deployControl.accessibleName).toBe('candidate-001');
  })

  it('names the table action as the header control does: Download standalone, Deploy when framed', async () => {
    renderCapability.available = true;
    await finishPareto();
    expect(rowAction).toEqual({ enabled: true, action: 'download' });

    embed.canDeploy = true;
    await finishPareto();
    expect(rowAction).toEqual({ enabled: true, action: 'deploy' });
  })

  it('offers the table no action at all when nothing can render and nothing is framed', async () => {
    renderCapability.available = false;
    await finishPareto();

    expect(rowAction.enabled).toBe(false);
  })

  it('opens the candidate deployment when framed, even when no service renders artifacts', async () => {
    renderCapability.available = false;
    embed.canDeploy = true;
    const search = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm'
      + '&goal=latency&concurrency=32&ttft=900&tpot=20';

    await finishPareto({ search });

    // The dashboard's reply is the authority for a framed deployment; whether
    // this deployment can render an artifact decides the standalone download only.
    expect(candidateDialog.engine).toEqual(ENGINE);
    // The form carries a concurrency, but a sweep row was measured at a load
    // the sweep chose, so the dialog does not claim it for the row.
    expect(candidateDialog.concurrency).toBeNull();
  })

  it('sends the sizing concurrency for a projected row', async () => {
    embed.canDeploy = true;
    const search = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm'
      + '&goal=latency&concurrency=32&ttft=900&tpot=20';

    await finishPareto({ frontier: projectionFrontier(), search });

    // A projected row was measured at the sizing target, so it keeps the
    // concurrency the sizing request was made for.
    expect(candidateDialog.engine).toEqual(ENGINE);
    expect(candidateDialog.concurrency).toBe(32);
  })

  it('offers no download standalone when no service renders artifacts', async () => {
    renderCapability.available = false;

    await finishPareto();

    // No control, not a disabled one: the deployment cannot do this at all.
    expect(deployControl.engine).toBeNull();
    expect(candidateDialog.engine).toBeNull();
  })

  it('asks for a selection while the frontier has no rows', async () => {
    renderCapability.available = true;

    await finishPareto({
      frontier: { status: 'ready', candidates: [], views: null, sweep: null, front: null },
    });

    expect(deployControl.disabledReason).toContain('Select a candidate in the table');
  })

  it('saves a sweep link without a mode the sweep did not submit', async () => {
    // The form is pinned to a prefill/decode view, but a sweep omits the mode
    // and lets the service resolve the deployment. A saved link that exported
    // the form's pin would reopen the snapshot as a topology the run never
    // reported.
    settings.simulator = 'blis';
    const view =
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&fabric=ib-400g';

    const sent = await finishPareto({ search: view });

    expect(sent.mode).toBeUndefined();
    const entry = saveControl.buildEntry?.();
    expect(entry).not.toBeNull();
    expect(entry?.link).not.toContain('servingMode=');
    // A fabric is part of a pinned topology, so the unpinned sweep link drops
    // it with the mode rather than describing a transfer the run never named.
    expect(entry?.link).not.toContain('fabric=');
    expect(entry?.link).not.toContain('prefillMaxSeqLen=');
    expect(entry?.link).not.toContain('decodeMaxSeqLen=');
  })

  it('keeps the mode an ordinary sizing run submitted in the saved link', async () => {
    settings.simulator = 'blis';
    const view =
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&fabric=ib-400g';

    await mountAt(view);
    const sent = await calculate();
    expect(sent.mode).toBe('disagg');
    recommendState.runMode = 'sizing';
    recommendState.params = sent as unknown as Record<string, unknown>;
    recommendState.result = resultFixture();
    recommendState.frontier = { status: 'idle' };
    await mountAt(view);

    expect(saveControl.buildEntry?.()?.link).toContain('servingMode=disagg');
  })

  it('prices the sized deployment in whole units when costings are on', async () => {
    settings.costingsEnabled = true;
    const view = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm';
    await mountAt(view);
    const sent = await calculate();
    recommendState.runMode = 'sizing';
    recommendState.params = sent as unknown as Record<string, unknown>;
    recommendState.result = resultFixture();
    await mountAt(view);

    expect(container.textContent).toContain('Rented GPU cost');
    expect(container.textContent).toContain('$29,200/mo');
    expect(container.textContent).toContain('1 instance · p5e.48xlarge · AWS · 8 GPUs billed');
    expect(container.textContent).toContain('Purchased hardware cost');
    expect(container.textContent).toContain('1 server · 8-GPU · 8 GPUs installed');
    expect(container.textContent).toContain('Hardware only. People, implementation and shared platform costs are not included');
  });

  it('shows no cost tiles while costings are off', async () => {
    const view = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm';
    await mountAt(view);
    const sent = await calculate();
    recommendState.runMode = 'sizing';
    recommendState.params = sent as unknown as Record<string, unknown>;
    recommendState.result = resultFixture();
    await mountAt(view);

    expect(container.textContent).not.toContain('Rented GPU cost');
    expect(container.textContent).not.toContain('Purchased hardware cost');
  });

  it('labels the sizing estimate, full replay throughput and estimated concurrency', async () => {
    const view = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=demand';
    await mountAt(view);
    const sent = await calculate();
    recommendState.runMode = 'sizing';
    recommendState.params = sent as unknown as Record<string, unknown>;
    recommendState.result = {
      ...resultFixture(),
      demand: {
        targetRps: 10,
        achievedRps: 18.208,
        met: true,
        observedConcurrency: 42.1,
        concurrencyBasis: 'estimated_in_flight',
        windowSeconds: 2.746,
        replayWindowSeconds: 17.308,
        replayCompletionRps: 2.889,
        completedRequests: 50,
        evaluatedConfigurations: 1,
        bestObservedRps: 18.208,
        simulator: 'aisim',
      },
      throughput: { tokensPerSecond: 369.76, tokensPerSecondPerGpu: 369.76, tokensPerSecondPerUser: 9.8 },
    };
    await mountAt(view);

    expect(container.textContent).toContain('Demand sizing estimate');
    expect(container.textContent).toContain('estimate meets target');
    expect(container.textContent).toContain('Replay output throughput');
    expect(container.textContent).toContain('2.89 completed req/s');
    expect(container.textContent).toContain('42.1 estimated in flight on average');
    expect(container.textContent).toContain('decode speed per request');
    expect(container.textContent).toContain('9.80 tok/s');
    expect(container.textContent).not.toContain('Concurrent users supported');

    const result = recommendState.result;
    recommendState.result = {
      ...result,
      demand: {
        ...result.demand!,
        observedConcurrency: null,
        concurrencyBasis: null,
        replayWindowSeconds: null,
        replayCompletionRps: null,
      },
    };
    await mountAt(view);
    expect(container.textContent).toContain('replay window through final completion: unavailable');
    expect(container.textContent).toMatch(/Replay concurrency\s*Unavailable/);
    expect(container.textContent).not.toContain('Estimated mean requests in flight');
    expect(container.textContent).toContain('9.80 tok/s');
  });

  it('forwards the per-pool context limits a legacy link carries', async () => {
    // A link written before the serving mode existed names pool lengths only.
    // The page keeps the pre-mode search, so those lengths apply to a
    // disaggregated request even though the link never says so.
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&prefillMaxSeqLen=8192&decodeMaxSeqLen=4096',
    );

    const sent = await calculate();
    expect(sent.prefill_max_seq_len).toBe(8192);
    expect(sent.decode_max_seq_len).toBe(4096);
    expect(sent.mode).toBe('disagg');
  });

  it('restores disaggregated serving and its fabric from a shared link', async () => {
    await mountFabricView(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&fabric=ib-400g',
    );

    expect(container.querySelector('#recommend-network-fabric')).not.toBeNull();
    const sent = await calculate();
    expect(sent.fabric).toBe('ib-400g');
    expect(sent.mode).toBe('disagg');
  });

  it('forwards the named fabric for disaggregated serving', async () => {
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&fabric=ib-400g');

    await selectDisaggregated();
    expect(container.querySelector('#recommend-network-fabric')).not.toBeNull();
    const sent = await calculate();
    expect(sent.fabric).toBe('ib-400g');
    expect(sent.mode).toBe('disagg');
  });

  it('searches prefill/decode by default for a latency link that names a fabric', async () => {
    // The link predates the serving-mode field. Its named fabric described the
    // P/D search the page made before the control existed, so the default must
    // keep searching that topology instead of silently narrowing to aggregated.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&fabric=ib-400g');

    expect(container.querySelector('#recommend-network-fabric')).not.toBeNull();
    const sizing = await calculate();
    expect(sizing.fabric).toBe('ib-400g');
    expect(sizing.mode).toBe('disagg');
    const sweep = await pareto();
    expect(sweep.fabric).toBe('ib-400g');
    expect(sweep.mode).toBeUndefined();
  });

  it('honours an explicitly aggregated link even when it names a fabric', async () => {
    await mountFabricView(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=agg&fabric=ib-400g',
    );

    const sizing = await calculate();
    // Aggregated is an explicit null fabric, not an omission the simulator
    // would fill with its default.
    expect(sizing.fabric).toBeNull();
    expect(sizing.mode).toBe('agg');

    // The frontier reads the same mode: an aggregated mode asks for aggregate
    // candidates only, and the mode itself is omitted (the sweep rejects it).
    const sweep = await pareto();
    expect(sweep.fabric).toBeNull();
    expect(sweep.mode).toBeUndefined();
  });

  it('shares the fabric the request submits, not one it merely remembers', async () => {
    // The remembered fabric name stays selected when the view is aggregated,
    // but the request sends an explicit null. A link that exported the name
    // would describe a P/D topology the recipient would inherit.
    await mountFabricView(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=agg&fabric=ib-400g',
    );

    const url = shareUrl.getUrl?.() ?? '';
    expect(url).toContain('servingMode=agg');
    expect(url).toContain('fabric=none');
    expect(url).not.toContain('fabric=ib-400g');
  });

  it('reads the serving mode in the collapsed summary', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=agg',
    );

    // The summary is the read-only view of the form; a mode the user cannot
    // see without expanding the panel is not a choice they made.
    expect(container.textContent).toContain('Serving mode: aggregated.');
  });

  it('leaves the deployment to the service until a view is pinned', async () => {
    // The page's default is no narrowing at all: no mode, and no fabric that
    // would settle the topology the service is free to choose.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency');

    expect(container.textContent).toContain(
      'Serving mode: service default (aggregated or disaggregated).',
    );
    const sizing = await calculate();
    expect(sizing.mode).toBeUndefined();
    expect(sizing.fabric).toBeUndefined();
    const sweep = await pareto();
    expect(sweep.mode).toBeUndefined();
    expect(sweep.fabric).toBeUndefined();
  });

  it('leaves the serving mode out of a link while no mode is pinned', async () => {
    // A link describes the request it would reproduce. An unpinned mode sends
    // no mode and no fabric, so a link that named either would make the
    // recipient answer a different question.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency');

    const url = shareUrl.getUrl?.() ?? '';
    // Assert a real link first: every check below is an omission, which an
    // empty string would satisfy whether or not sharing works at all.
    expect(url.startsWith('/recommend?')).toBe(true);
    expect(url).not.toContain('servingMode=');
    expect(url).not.toContain('fabric=');
    expect(url).not.toContain('prefillMaxSeqLen=');
    expect(url).not.toContain('decodeMaxSeqLen=');
  });

  it('keeps Disaggregated reachable after clearing an aggregate-only fabric', async () => {
    // Choosing "None" remembers an explicit aggregate-only fabric. Clearing the
    // pin must not strand that value: the default hides the selector, so a
    // remembered "None" would disable Disaggregated with no way back to it.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&fabric=none');
    expect((await calculate()).mode).toBe('agg');

    await pressView('Aggregated');

    const view = container.querySelector('[role="group"][aria-label="Serving mode"]');
    const disaggregated = Array.from(view?.querySelectorAll('button') ?? [])
      .find(button => button.textContent === 'Disaggregated');
    expect(disaggregated?.hasAttribute('disabled')).toBe(false);

    const sent = await calculate();
    expect(sent.mode).toBeUndefined();
    expect(sent.fabric).toBeUndefined();
  });

  it('returns to the service default when the pinned mode is pressed again', async () => {
    await mountFabricView(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&fabric=ib-400g',
    );
    expect((await calculate()).mode).toBe('disagg');

    // The unpinned default must stay reachable: pressing the selected mode is
    // the only way back, so it has to clear rather than re-pin.
    await pressView('Disaggregated');

    const sent = await calculate();
    expect(sent.mode).toBeUndefined();
    expect(sent.fabric).toBeUndefined();
  });

  it('clears a pinned mode the form cannot submit', async () => {
    versionSupport.aisim['0.9.0'] = { disaggregated: false };
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg',
    );

    await expandRequestInputs();
    const view = container.querySelector('[role="group"][aria-label="Serving mode"]');
    const disaggregated = Array.from(view?.querySelectorAll('button') ?? [])
      .find(button => button.textContent === 'Disaggregated');
    // The held mode cannot be submitted, but the press that clears it must
    // stay available: dropping your own choice cannot depend on making
    // another one first.
    expect(disaggregated?.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      disaggregated?.click();
      await Promise.resolve();
    });

    const sent = await calculate();
    expect(sent.mode).toBeUndefined();
    expect(sent.fabric).toBeUndefined();
  });

  it('omits the serving mode from a summary for a goal without one', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=capacity');

    expect(container.textContent).not.toContain('Serving mode:');
  });

  it('does not offer a serving mode for a demand link', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=demand');

    await expandRequestInputs();

    // The simulator reports the deployment that sustains the rate, so the page
    // must not claim one, and the request must not narrow the search.
    expect(Array.from(container.querySelectorAll('button'))
      .some(button => button.textContent === 'Disaggregated')).toBe(false);
    const sent = await calculate();
    expect(sent.mode).toBeUndefined();
    expect(sent.fabric).toBeUndefined();
  });

  it('does not pin a serving mode from a demand link that omits the goal', async () => {
    // A generated demand link leaves `goal` out because demand is the link
    // default. Its fabric names the demand topology; reading the missing goal
    // as latency would also leave a hidden disaggregated pin that activates
    // when the reader switches the goal.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&fabric=ib-400g');

    const demand = await calculate();
    expect(demand.objective).toBe('throughput_demand');
    expect(demand.fabric).toBe('ib-400g');
    expect(demand.mode).toBeUndefined();

    await pressGoal('Latency SLO');
    expect(container.textContent).toContain(
      'Serving mode: service default (aggregated or disaggregated).',
    );
  });

  it('restores the pre-mode topology a legacy link describes', async () => {
    // A link applied to an already-open page replaces the view it names. A
    // pre-mode link carries its topology only through the fabric and pool
    // lengths, so those set the mode instead of inheriting the reader's.
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=agg&fabric=ib-400g',
    );
    expect((await calculate()).mode).toBe('agg');

    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&fabric=ib-400g');
    expect((await calculate()).mode).toBe('disagg');
  });

  it('omits the serving mode for capacity, which reports both topologies', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=capacity');

    const sent = await calculate();
    // Capacity sizing enumerates aggregated shapes and returns disaggregated
    // comparison options separately, so it ignores mode and rejects a fabric.
    expect(sent.mode).toBeUndefined();
    expect(sent.fabric).toBeUndefined();
  });

  it('asks for aggregate-only candidates when the link says "no fabric"', async () => {
    // A "no fabric" choice is not an omission: it must reach the API as an
    // explicit null rather than falling back to the simulator's default fabric.
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&fabric=none');

    const sizing = await calculate();
    expect(sizing.fabric).toBeNull();
    expect(sizing.mode).toBe('agg');
    expect((await pareto()).fabric).toBeNull();
  });

  it('leaves the fabric to the simulator when the request omits one', async () => {
    await mountFabricView('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency');

    await selectDisaggregated();
    const sent = await calculate();
    expect(sent.fabric).toBe('ib-400g');
    expect(sent.mode).toBe('disagg');
  });

  it('sends no fabric when the simulator models P/D without one', async () => {
    // With no fabric capability in the catalog, the control stays hidden and
    // the request must not claim a topology the simulator cannot model.
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&prefillMaxSeqLen=8192&decodeMaxSeqLen=4096',
    );

    expect(container.querySelector('#recommend-network-fabric')).toBeNull();
    const sent = await calculate();
    expect(sent.fabric).toBeUndefined();
    expect(sent.mode).toBe('disagg');
    expect(sent.prefill_max_seq_len).toBe(8192);
    expect(sent.decode_max_seq_len).toBe(4096);
  });

  it('keeps a linked disaggregated mode aggregated until the accepted simulator can model it', async () => {
    versionSupport.aisim['0.9.0'] = { disaggregated: false };
    versionSupport.blis['0.9.0'] = { disaggregated: true };
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&simulator=blis&backend=vllm&backendVersion=0.9.0&servingMode=disagg&fabric=ib-400g',
    );

    // The reader's simulator cannot model prefill/decode, so the link's mode
    // stays held and the form stays aggregated until they accept. The held
    // view's backend reports no fabric, so the aggregate request names none.
    expect(container.querySelector('#recommend-network-fabric')).toBeNull();
    const heldSizing = await calculate();
    expect(heldSizing.fabric).toBeUndefined();
    expect(heldSizing.mode).toBe('agg');

    await acceptSharedSimulator();

    expect(container.querySelector('#recommend-network-fabric')).not.toBeNull();
    expect((await calculate()).fabric).toBe('ib-400g');
  });

  it('stays aggregated when the accepted simulator cannot model prefill/decode', async () => {
    versionSupport.aisim['0.9.0'] = { disaggregated: false };
    versionSupport.blis['0.9.0'] = { disaggregated: false };
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&simulator=blis&backend=vllm&backendVersion=0.9.0&servingMode=disagg&fabric=ib-400g',
    );

    await acceptSharedSimulator();

    expect(container.querySelector('#recommend-network-fabric')).toBeNull();
    expect((await calculate()).fabric).toBeNull();
  });

  it('offers the shared simulator instead of switching silently', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&simulator=blis&backend=vllm&backendVersion=0.9.0',
    );

    expect(container.textContent).toContain('This view was shared using');
    expect(container.textContent).toContain('BLIS');
    // Nothing is switched and nothing is persisted until the reader accepts.
    expect(settings.applyViewForSession).not.toHaveBeenCalled();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => /Use BLIS for this view/.test(button.textContent ?? ''))
        ?.click();
    });

    expect(settings.applyViewForSession).toHaveBeenCalledWith({
      simulator: 'blis',
      backend: 'vllm',
      backendVersion: '0.9.0',
    });
  });

  it('restores the linked system once the reader accepts its simulator', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&goal=latency' +
      '&simulator=blis&backend=vllm&backendVersion=0.9.0',
    );

    // The reader's simulator does not price the linked system, so the form
    // falls back while the banner offers the sender's simulator.
    expect((await calculate()).system).toBe('h200_sxm');

    await acceptSharedSimulator();

    // The sender's simulator prices it, so the next calculation must use the
    // shared system rather than the fallback selected while the banner was up.
    expect((await calculate()).system).toBe('h100_sxm');
  });

  it('marks output stale when the reader accepts another simulator', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&simulator=blis&backend=vllm&backendVersion=0.9.0',
    );
    // Simulate output the reader can see (or a run in flight) while deciding.
    recommendState.isLoading = true;
    await act(async () => {
      root.render(<Sizing />);
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Inputs have changed');

    await acceptSharedSimulator();

    // The visible result was produced by the previous simulator.
    expect(container.textContent).toContain('Inputs have changed');
  });

  it('adopts the shared backend and version when the simulator already matches', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&simulator=aisim&backend=vllm&backendVersion=0.9.0',
    );

    expect(settings.applyViewForSession).toHaveBeenCalledWith({
      backend: 'vllm',
      backendVersion: '0.9.0',
    });
    expect(container.textContent).not.toContain('This view was shared using');
  });

  it('keeps whatever the link omits at the recipient value', async () => {
    // A partial link changes only what it names. Filling in the rest would
    // silently rewrite the view the recipient already had open.
    await mountAt('?v=1&isl=4096');

    const sent = await calculate();
    expect(sent.isl).toBe(4096);
    expect(sent.model_path).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(sent.system).toBe('h200_sxm');
    expect(sent.backend).toBe('vllm');
  });

  it('carries the concurrency a latency link was sized for', async () => {
    // Latency sizing submits a target concurrency, so a link that dropped it
    // would describe a one-user view instead of the shared one.
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&concurrency=32&ttft=900&tpot=20',
    );

    const sent = await calculate();
    expect(sent.target_concurrency).toBe(32);
    expect(sent.target_request_rate).toBeUndefined();
  });

  it('keeps a fractional TTFT the form accepts', async () => {
    // The TTFT input takes decimals and the API takes a float. An
    // integer-only link field would drop the sender's target and keep the
    // recipient's instead.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency&ttft=1.4');

    const sent = await calculate();
    expect(sent.ttft).toBe(1.4);
    expect(container.textContent).not.toContain('Ignored "ttft"');
  });

  it('selects the workload the linked input shape names', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&isl=16384&osl=512&prefix=2000');

    const pressed = Array.from(container.querySelectorAll('button[aria-pressed="true"]'))
      .map(button => button.textContent);
    expect(pressed).toContain('RAG / Search');
    expect(pressed).not.toContain('Default');
  });

  it('applies the input length, output length, and prefix a workload preset states', async () => {
    // RAG changes all three fields from the page's starting shape, so this
    // fails if the chip stops writing any one of them. The Default chip is a
    // reset handler rather than a preset, and its values match the start, so
    // clicking it would prove neither the handler nor the three writes.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'RAG / Search')
        ?.click();
      await Promise.resolve();
    });

    const sent = await calculate();
    expect(sent).toMatchObject({ isl: 16384, osl: 512, prefix: 2000 });
  });

  it('sends the prefix a shared link states', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&prefix=200');

    expect((await calculate()).prefix).toBe(200);
    // A warm assumption is always stated, so the recipient cannot confuse it
    // with an older link that left the field out.
    expect(shareUrl.getUrl?.() ?? '').toContain('prefix=200');
  });

  it('reads a link that omits the prefix as a cold request', async () => {
    // Links written before the system-prompt default left the field out and
    // meant 0, so the recipient must not inherit the new 200-token default.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm');

    expect((await calculate()).prefix).toBe(0);
    expect(shareUrl.getUrl?.() ?? '').toContain('prefix=0');
  });

  it('keeps the system-prompt prefix on an unlinked page', async () => {
    await mountAt('');

    expect((await calculate()).prefix).toBe(200);
  });

  it('blocks sizing when the shared prefix cannot fit the input length', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&isl=128&prefix=200');
    await expandRequestInputs();

    expect(container.textContent).toContain('Shared prefix cannot exceed');
    // The visible error is the input's description, not just nearby text.
    const prefix = container.querySelector('[aria-describedby="recommend-shared-prefix-error"]');
    expect(prefix).not.toBeNull();
    expect(prefix?.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#recommend-shared-prefix-error')?.textContent)
      .toContain('Shared prefix cannot exceed');
    const calculate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Calculate');
    expect(calculate?.disabled).toBe(true);
  });

  it('checks the prefix against the pool limits a disaggregated mode sends', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=latency' +
      '&servingMode=disagg&prefillMaxSeqLen=128&prefix=200',
    );
    await expandRequestInputs();

    const calculateButton = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Calculate');
    expect(container.querySelector('[aria-describedby="recommend-shared-prefix-error"]')).not.toBeNull();
    expect(calculateButton()?.disabled).toBe(true);

    // The remembered pool limit stops applying when the view goes back to
    // aggregated, and the request stops sending it.
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Aggregated')
        ?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-describedby="recommend-shared-prefix-error"]')).toBeNull();
    expect(calculateButton()?.disabled).toBe(false);

    const sent = await calculate();
    expect(sent.mode).toBe('agg');
    expect(sent.prefill_max_seq_len).toBeUndefined();
  });

  it('drops the workload selection when a sequence length is cleared', async () => {
    // The numeric state keeps the last accepted length while the visible field
    // is empty. Selecting from it would leave a preset pressed for a workload
    // the form no longer states.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm');

    await expandRequestInputs();

    const label = Array.from(container.querySelectorAll('label'))
      .find(candidate => (candidate.textContent ?? '').includes('Avg input tokens (ISL)'));
    const isl = label?.nextElementSibling as HTMLInputElement | null;
    expect(isl).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(isl, '');
      isl?.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const row = container.querySelector('[data-tour="workload-presets"]');
    expect(row).not.toBeNull();
    const pressed = Array.from(row?.querySelectorAll('button[aria-pressed="true"]') ?? []);
    expect(pressed).toHaveLength(0);
  });

  it('describes the capacity options the catalog reports', async () => {
    const search = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&goal=capacity';
    // The serving-mode block sits in the expandable input panel, so open it
    // once; it stays open across the remount below.
    await mountAt(search);
    await expandRequestInputs();
    expect(container.textContent).toContain(
      'reports the aggregated deployments that hold the target',
    );

    // The catalog now reports a P/D comparison option, so the control explains
    // both kinds of result the service can return. The input panel stays open
    // across the re-render, so the changed copy is visible without reopening it.
    capacityCapability.disaggregated = true;
    await mountAt(search);
    expect(container.textContent).toContain(
      'reports aggregated and disaggregated options',
    );
  });
});
