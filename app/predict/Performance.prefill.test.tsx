// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceConfigResult } from '@/lib/gpu-math/inference-config';
import { validatedModelIds, type RegistryPair } from '@/lib/tested-models/registry-types';
import { registryPair } from '@/lib/tested-models/__fixtures__/pair';

// Deliberately not a SemVer release: the UI renders whatever version the
// catalog reports, and a plausible pin here would look like a real one.
const BLIS_FIXTURE_VERSION = vi.hoisted(() => 'test-blis-version');

// The page reads its shared-view link through `useSearchParams`. Tests mount it
// directly, so supply the current window search rather than the app router.
const navigation = vi.hoisted(() => ({ search: '' }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: vi.fn(),
}));

const registry = vi.hoisted(() => ({ pairs: [] as RegistryPair[], isAvailable: false, isLoading: false }));
vi.mock('@/lib/hooks/useTestedModels', () => ({
  useTestedModels: () => ({
    ...registry,
    validatedModelIds: validatedModelIds(registry),
  }),
}));

const embed = vi.hoisted(() => ({ canDeploy: false }));
// Whether this deployment can render an artifact to download.
const renderCapability = vi.hoisted(() => ({ available: true }));
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => embed }));

// The tour button needs the app shell's provider; these tests render the page
// in isolation, so the button is not part of what they exercise.
vi.mock('@/components/help/TourButton', () => ({
  TourButton: () => null,
}));

vi.mock('@/lib/app-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/app-config')>();
  return {
    ...actual,
    getAppConfig: () => ({
      ...actual.getAppConfig(),
      defaultSystem: 'retired_gpu',
      workloadPresets: [
        { key: 'interactive-chat', label: 'Interactive chat', isl: 4000, osl: 300, prefix: 3950 },
      ],
      concurrencyPresets: [
        { key: 'small', label: 'Small (100)', concurrency: 100 },
      ],
    }),
  };
});

vi.mock('@/lib/hooks/useCatalog', () => {
  // One stable object per module: a fresh array on every render would retrigger
  // effects that depend on the catalog's identity.
  const catalog = {
    gpuOptions: [
      { systemId: 'h200_sxm', label: 'NVIDIA H200', vramGb: 141, tdpWatts: 700 },
      { systemId: 'h100_sxm', label: 'NVIDIA H100', vramGb: 80, tdpWatts: 700 },
    ],
    modelOptions: ['Qwen/Qwen2.5-7B-Instruct', 'settings/default-model'],
    modelSpecs: new Map(),
    backendOptions: [],
    networkOptions: ['ib-400g'],
    simulators: [
      { id: 'aisim', label: 'AISim', version: null, default: true },
      { id: 'blis', label: 'BLIS', version: BLIS_FIXTURE_VERSION, default: false },
    ],
    simulatorSupport: {
      blis: {
        id: 'blis',
        label: 'BLIS',
        version: BLIS_FIXTURE_VERSION,
        recommendSearch: 'single',
        modelsExhaustive: true,
        modelSpecs: new Map(),
        networks: ['ib-400g', 'roce-200g'],
        defaultNetwork: 'ib-400g',
        models: ['Qwen/Qwen2.5-7B-Instruct', 'settings/default-model'],
        // This catalog deliberately lacks h100_sxm: it exercises a shared link
        // whose system the recipient's current simulator does not offer.
        systems: ['h200_sxm'],
        backends: [{
          id: 'vllm',
          aisimulateId: 'vllm',
          versions: ['0.31.0'],
          defaultVersion: '0.31.0',
          memoryFraction: null,
          memoryFractionKind: 'of_total',
          runtimeField: 'gpu_memory_utilization',
          systems: {},
          systemDefaults: {},
          versionSupport: {},
          disaggregationRequiresFabric: true,
          capacityOptions: { disaggregated: false },
        }],
        objectives: [],
      },
    },
    isLoading: false,
  };
  return {
    systemMemoryFraction: () => null,
    engineVersionSupport: () => null,
    useCatalog: () => catalog,
  };
});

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
      rented: [rentalOffer({ id: 'aws-h100-8', systemId: 'h100_sxm', instanceName: 'p5.48xlarge', gpuCount: 8, hourlyCost: 55 })],
      purchased: [serverOffer({ id: 'h100_sxm:server:8', systemId: 'h100_sxm', gpuCount: 8, purchasePrice: 285_000, installationCost: 22_300 })],
      sources: {}, rejectedRecords: 0, isLoading: false, error: null, stale: false,
    }),
  };
});
vi.mock('@/lib/api/estimate-adapter', () => ({
  fetchEstimateAsInferenceResult: vi.fn(),
  buildPredictRequestBody: (input: Record<string, unknown>) => input,
  isMoeConfig: vi.fn(() => false),
  EstimateError: class EstimateError extends Error {},
}));

vi.mock('@/lib/huggingface/fetch-config', () => ({
  fetchModelConfig: vi.fn(),
}));

vi.mock('@/components/ui/ModelInput', () => ({
  ModelInput: ({ id, model, onChange }: { id: string; model: string; onChange: (value: string) => void }) => (
    <label>Model<input id={id} aria-label="Model" value={model} onChange={(event) => onChange(event.target.value)} /></label>
  ),
}));

vi.mock('@/components/ModelComboBox/ModelComboBox', () => ({
  ComboBox: ({ id, value, onChange, supportedModels, testedOnly, onTestedOnlyChange }: {
    id: string;
    value: string;
    onChange: (value: string, source: 'user' | 'auto') => void;
    supportedModels?: string[];
    testedOnly: boolean;
    onTestedOnlyChange: (enabled: boolean) => void;
  }) => (
    <>
      <label>Model<input id={id} aria-label="Model" value={value} onChange={event => onChange(event.target.value, 'user')} /></label>
      {supportedModels && <input id={`${id}-validated-only`} aria-label="Tested only" type="checkbox" checked={testedOnly} onChange={event => onTestedOnlyChange(event.target.checked)} />}
    </>
  ),
}));

vi.mock('@/components/ui/GpuSystemInput', () => ({
  GpuSystemInput: ({ id, value, onChange, gpuOptions }: {
    id: string;
    value: string;
    onChange: (value: string) => void;
    gpuOptions: Array<{ systemId: string; label: string }>;
  }) => (
    <label>GPU<select id={id} aria-label="GPU system" value={value} onChange={(event) => onChange(event.target.value)}>
      {gpuOptions.map(gpu => <option key={gpu.systemId} value={gpu.systemId}>{gpu.label}</option>)}
    </select></label>
  ),
}));

vi.mock('./performanceHelpers', () => ({
  Term: ({ k }: { k: string }) => <span data-term={k}>?</span>,
  FlipTile: ({ children, front, back }: React.PropsWithChildren<{ front?: React.ReactNode; back?: React.ReactNode }>) => <>{front ?? children}{back}</>,
  Sparkline: () => null,
  useCountUp: (value: number) => value,
}));
vi.mock('@/components/ProductTour', () => ({ ProductTour: () => null }));
vi.mock('@/components/GpuChipLoader/GpuChipLoader', () => ({ GpuChipLoader: () => null }));

// The deploy controls are exercised through their props here; the manifest
// mapping has its own tests. Capturing the latest props lets the regression
// assert which model config the page bound to the displayed result.
const deployProps = vi.hoisted(() => ({
  cluster: null as Record<string, unknown> | null,
  artifact: null as Record<string, unknown> | null,
}));
vi.mock('@/components/deploy/ClusterDeployButton', () => ({
  ClusterDeployButton: (props: Record<string, unknown>) => {
    deployProps.cluster = props;
    return null;
  },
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
  DownloadManifestButton: (props: Record<string, unknown>) => {
    deployProps.artifact = props;
    return null;
  },
}));
vi.mock('@/components/ui/InfoStrip', () => ({
  InfoStrip: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  InfoStripAction: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
}));

import Performance from './Performance';
import { fetchEstimateAsInferenceResult, isMoeConfig } from '@/lib/api/estimate-adapter';
import { fetchModelConfig } from '@/lib/huggingface/fetch-config';
import { useSettings } from '@/contexts/SettingsContext';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const writeText = vi.fn(async (_url: string) => undefined);

const makeSettings = (
  costingsEnabled: boolean,
  simulator: 'aisim' | 'blis' = 'aisim',
): ReturnType<typeof useSettings> => ({
  hydrated: true,
  defaultModel: 'settings/default-model',
  defaultSystem: 'h200_sxm',
  hfToken: '',
  inferenceBackend: 'vllm',
  simulator,
  backendVersion: 'latest',
  costingsEnabled,
  deploymentTarget: null,
  defaultDeploymentTarget: null,
  preferredCloudProvider: 'aws.us-east-1',
  pricingSource: 'aicostings',
  setDefaultModel: vi.fn(),
  setDefaultSystem: vi.fn(),
  setHfToken: vi.fn(),
  setInferenceBackend: vi.fn(),
  setSimulator: vi.fn(),
  setBackendVersion: vi.fn(),
  setCostingsEnabled: vi.fn(),
  setDeploymentTarget: vi.fn(),
  setPreferredCloudProvider: vi.fn(),
  setPricingSource: vi.fn(),
  recipesIncludeOlder: false,
  recipesIncludeNewer: false,
  setRecipesIncludeOlder: vi.fn(),
  setRecipesIncludeNewer: vi.fn(),
  applyViewForSession: vi.fn(),
});
const estimateResult: InferenceConfigResult = {
  simulator: 'aisim',
  memory_available: true,
  memory_analysis: {
    weight_gb: 14,
    weight_gb_per_gpu: 14,
    total_vram_gb: 80,
    usable_hbm_per_gpu: 72,
    tp_size: 1,
    replicas: 1,
    kv_cache_budget_gb: 40,
    kv_cache_used_gb: 1,
    max_sequences_from_memory: 32,
    kv_category: 'KV-1',
    kv_category_label: 'Standard dense',
  },
  vllm_config: {
    tensor_parallel_size: 1,
    max_model_len: 4096,
    max_num_seqs: 32,
    gpu_memory_utilization: 0.9,
    max_num_batched_tokens: 4096,
    enable_chunked_prefill: true,
    enable_prefix_caching: false,
    quantization: 'none',
  },
  parallelism_strategy: {
    strategy: 'TP_ONLY',
    pp_size: 1,
    topology_note: 'single GPU',
  },
  bottleneck_analysis: {
    primary: 'TTFT',
    risk: 'low',
    fix_suggestions: [],
  },
  performance: {
    ttft_ms: 120,
    tpot_ms: 24,
    request_latency_ms: 3192,
    throughput_tokens_per_sec: 41.7,
    concurrency: 8,
  },
  diagnostics: {
    nvidia_smi_watch: '',
    dcgm_metrics: [],
    vllm_metrics: [],
  },
  warnings: [],
};

beforeEach(() => {
  vi.mocked(useSettings).mockReturnValue(makeSettings(false));
  embed.canDeploy = false;
  renderCapability.available = true;
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  writeText.mockClear();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => 'seen'),
    setItem: vi.fn(),
    removeItem: vi.fn(),
    clear: vi.fn(),
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [] }),
  })));
  vi.mocked(fetchEstimateAsInferenceResult).mockClear();
  registry.pairs = [];
  registry.isAvailable = false;
  registry.isLoading = false;
  vi.mocked(fetchEstimateAsInferenceResult).mockResolvedValue(estimateResult);
  vi.mocked(isMoeConfig).mockReturnValue(false);
  vi.mocked(fetchModelConfig).mockReset();
  vi.mocked(fetchModelConfig).mockResolvedValue({
    success: true,
    config: { hidden_size: 4096 },
    source: 'huggingface',
  });
  deployProps.cluster = null;
  deployProps.artifact = null;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState({}, '', '/predict');
  vi.unstubAllGlobals();
});

async function mountAt(search: string) {
  window.history.replaceState({}, '', `/predict${search}`);
  navigation.search = window.location.search;
  await act(async () => {
    root.render(<Performance />);
    await Promise.resolve();
  });
  return {
    model: container.querySelector<HTMLInputElement>('#predict-performance-model'),
    gpu: container.querySelector<HTMLSelectElement>('#predict-performance-gpu'),
  };
}

describe('performance page widget handoff', () => {
  it('offers the shared link in the header, not beside Calculate', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const copy = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent === 'Copy link');
    expect(copy).toBeDefined();
    // Every other tool page puts the link beside the tour button in the header.
    // Beside Calculate it read as part of the request rather than the view.
    expect(copy!.closest('[data-tour="calculate"]')).toBeNull();
    const header = container.querySelector('h1')?.parentElement?.parentElement;
    expect(header?.contains(copy!)).toBe(true);
  });

  it('drops the workload selection when a sequence length is cleared', async () => {
    // Clearing either field leaves its numeric state at the last accepted
    // value. Selecting from that value would keep a preset pressed for a
    // workload the form no longer states.
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const isl = container.querySelector<HTMLInputElement>(
      'input[aria-label="Input sequence length (ISL)"]',
    );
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

  it('hydrates both destination controls without settings overwriting the model', async () => {
    const { model, gpu } = await mountAt(
      '?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm',
    );
    expect(model?.value).toBe('Qwen/Qwen2.5-7B-Instruct');
    expect(gpu?.value).toBe('h100_sxm');
  });

  it('ignores invalid handoff values and uses safe page defaults', async () => {
    const { model, gpu } = await mountAt('?model=javascript%3Aalert(1)&system=h200%20sxm');
    expect(model?.value).toBe('settings/default-model');
    expect(gpu?.value).toBe('h200_sxm');
  });
  it('renders all serving performance metrics with glossary help', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      const calculate = Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Calculate');
      calculate?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(container.textContent).toContain('120.0 ms');
    expect(container.textContent).toContain('24.0 ms');
    expect(container.querySelector('[data-term="requestLatency"]')).not.toBeNull();
    expect(container.querySelector('[data-term="ttft"]')).not.toBeNull();
    expect(container.querySelector('[data-term="concurrentUsers"]')).not.toBeNull();
    expect(container.querySelector('[data-term="tpot"]')).not.toBeNull();
  });

  it('offers no estimate export actions after a calculation', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      const calculate = Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate');
      if (!calculate) throw new Error('Calculate button not found');
      calculate.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // The absence checks below are only meaningful once a result exists: a
    // result that never rendered would pass them for the wrong reason.
    expect(container.querySelector('[data-term="requestLatency"]')).not.toBeNull();

    // The result view carries the numbers only. Copying a request, a CLI
    // command, a sheet, or saving a local estimate are not result controls:
    // request replay belongs to the debug panel.
    const labels = Array.from(container.querySelectorAll('button'))
      .map(button => button.textContent ?? '');
    for (const removed of [
      'Copy API request',
      'Copy CLI command',
      'Export to Sheets',
      'Save estimate',
    ]) {
      expect(labels.some(label => label.startsWith(removed)), removed).toBe(false);
    }
    expect(container.querySelector('a[href="/compare"]')).toBeNull();
  });

  it('forwards the selected network fabric for BLIS disaggregated predictions', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'blis'));
    expect(useSettings().simulator).toBe('blis');
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Disaggregated')?.click();
    });
    await act(async () => {
      const fabric = container.querySelector<HTMLSelectElement>('#predict-network-fabric');
      expect(fabric).not.toBeNull();
      if (fabric) {
        fabric.value = 'ib-400g';
        fabric.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(container.querySelector<HTMLSelectElement>('#predict-network-fabric')?.value).toBe('ib-400g');
    await act(async () => {
      const calculate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent === 'Calculate');
      expect(calculate?.disabled).toBe(false);
      calculate?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(fetchEstimateAsInferenceResult).toHaveBeenCalledOnce();
    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input).toMatchObject({
      simulator: 'blis',
      mode: 'disagg',
      fabric: 'ib-400g',
      prefill: { workers: 1 },
      decode: { workers: 1 },
    });
  });

  it('renders separate cloud and on-prem cost tiles', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(true));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    expect(container.querySelector('[data-testid="cloud-cost-tile"]')).toBeNull();
    expect(container.querySelector('[data-testid="self-hosted-cost-tile"]')).toBeNull();
    await act(async () => {
      const calculate = Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Calculate');
      calculate?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const rented = container.querySelector('[data-testid="cloud-cost-tile"]');
    const purchased = container.querySelector('[data-testid="self-hosted-cost-tile"]');
    expect(rented).not.toBeNull();
    expect(purchased).not.toBeNull();
    expect(rented!.textContent).toContain('Rented GPU cost');
    expect(rented!.textContent).toContain('p5.48xlarge');
    expect(rented!.textContent).toContain('GPUs billed');
    expect(purchased!.textContent).toContain('Purchased hardware cost');
    expect(purchased!.textContent).toContain('server');
    expect(container.textContent).toContain('Hardware only. People, implementation and shared platform costs are not included');
  });

  it('prices an aggregated multi-replica result in replica units', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(true));
    vi.mocked(fetchEstimateAsInferenceResult).mockResolvedValueOnce({
      ...estimateResult,
      memory_analysis: { ...estimateResult.memory_analysis, tp_size: 2, replicas: 5 },
    });
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Calculate')?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const purchased = container.querySelector('[data-testid="self-hosted-cost-tile"]');
    expect(purchased).not.toBeNull();
    expect(purchased!.textContent).toContain('2 servers');
    expect(purchased!.textContent).toContain('16 GPUs installed');
  });

  it('says why a path has no price instead of showing a zero', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(true));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm');
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Calculate')?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(container.querySelector('[data-testid="cloud-cost-tile"]')).toBeNull();
    expect(container.querySelector('[data-testid="self-hosted-cost-tile"]')).toBeNull();
    expect(container.querySelector('[data-testid="cloud-cost-tile-unavailable"]')!.textContent)
      .toContain('Rented GPU cost unavailable: No standard on-demand cloud offer is listed for this GPU system.');
    expect(container.querySelector('[data-testid="self-hosted-cost-tile-unavailable"]')!.textContent)
      .toContain('Purchased hardware cost unavailable: No complete-server purchase price is listed for this GPU system.');
  });

  it('shows no cost tiles when costings are off', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Calculate')?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(container.querySelector('[data-testid^="cloud-cost-tile"]')).toBeNull();
    expect(container.querySelector('[data-testid^="self-hosted-cost-tile"]')).toBeNull();
  });
});


describe('performance page tested GPU selection', () => {
  const model = 'Qwen/Qwen2.5-7B-Instruct';

  it.each([
    { submitted: 'h100_sxm', validated: 'h200_sxm', label: 'NVIDIA H100', priced: true },
    { submitted: 'h200_sxm', validated: 'h100_sxm', label: 'NVIDIA H200', priced: false },
  ])('keeps a result for $label attributable after filtering changes the GPU', async ({ submitted, validated, label, priced }) => {
    registry.pairs = [registryPair(model, validated), registryPair(model, submitted, 'measured_no_envelope')];
    registry.isAvailable = true;
    vi.mocked(useSettings).mockReturnValue(makeSettings(true));
    const { gpu } = await mountAt(`?model=${encodeURIComponent(model)}&system=${submitted}`);
    const calculate = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
    await act(async () => {
      calculate.click();
      await new Promise(resolve => setTimeout(resolve, 20));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0].system).toBe(submitted);
    expect(!!container.querySelector('[data-testid="cloud-cost-tile"]')).toBe(priced);
    expect(container.textContent?.includes('Rented GPU cost unavailable')).toBe(!priced);

    const toggle = container.querySelector<HTMLInputElement>('#predict-performance-model-validated-only')!;
    await act(async () => toggle.click());
    expect([...gpu!.options].map(option => option.value)).toEqual([validated]);
    expect(gpu!.value).toBe(validated);
    expect(container.textContent).toContain(`× ${label}`);
    expect(container.textContent).toContain('Inputs have changed');
    expect(container.querySelector('[data-testid="cloud-cost-tile"]')).toBeNull();
    expect(container.textContent).not.toContain('Cloud rate unavailable for this GPU');
    await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Copy link')!.click());
    expect(writeText.mock.lastCall?.[0]).toContain(`system=${validated}&testedOnly=on`);

    await act(async () => toggle.click());
    expect(gpu!.value).toBe(submitted);
  });

  it.each([
    { registryLoading: false, label: 'with a loaded registry' },
    { registryLoading: true, label: 'while the registry loads' },
  ])('keeps link overrides when Tested only replaces the linked GPU $label', async ({ registryLoading }) => {
    const pairs = [registryPair(model, 'h200_sxm'), registryPair(model, 'h100_sxm', 'measured_no_envelope')];
    registry.pairs = pairs;
    registry.isAvailable = true;
    const view = `?v=1&model=${encodeURIComponent(model)}`;
    await mountAt(`${view}&system=h200_sxm`);

    if (registryLoading) {
      registry.pairs = [];
      registry.isLoading = true;
      registry.isAvailable = false;
    }
    const linkedView = `${view}&system=h100_sxm&testedOnly=on&maxNumSeqs=64&chunkedPrefill=off&gpuMemUtil=0.7`;
    const { gpu } = await mountAt(linkedView);
    const calculate = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
    if (registryLoading) {
      expect(calculate.disabled).toBe(true);
      registry.pairs = pairs;
      registry.isLoading = false;
      registry.isAvailable = true;
      await mountAt(linkedView);
    }

    const runCalculation = async () => {
      expect(calculate.disabled).toBe(false);
      await act(async () => calculate.click());
      await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
      return vi.mocked(fetchEstimateAsInferenceResult).mock.lastCall?.[0];
    };
    expect(gpu!.value).toBe('h200_sxm');
    expect(await runCalculation()).toMatchObject({
      system: 'h200_sxm',
      max_num_seqs: 64,
      enable_chunked_prefill: false,
      gpu_memory_utilization: 0.7,
    });

    const toggle = container.querySelector<HTMLInputElement>('#predict-performance-model-validated-only')!;
    await act(async () => toggle.click());
    await act(async () => {
      gpu!.value = 'h100_sxm';
      gpu!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const manualRequest = await runCalculation();
    expect(manualRequest?.system).toBe('h100_sxm');
    expect(manualRequest).not.toHaveProperty('max_num_seqs');
    expect(manualRequest).not.toHaveProperty('enable_chunked_prefill');
    expect(manualRequest).not.toHaveProperty('gpu_memory_utilization');
  });

  it.each([undefined, 0.85])('discards old queued overrides when a new link arrives with memory utilization %s', async nextMemory => {
    registry.isLoading = true;
    const view = `?v=1&model=${encodeURIComponent(model)}&system=h200_sxm&testedOnly=on`;
    const { gpu } = await mountAt(`${view}&maxNumSeqs=64&chunkedPrefill=off&gpuMemUtil=0.7`);
    const calculate = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
    expect(calculate.disabled).toBe(true);

    registry.pairs = [registryPair(model, 'h200_sxm')];
    registry.isLoading = false;
    registry.isAvailable = true;
    // The new link and the loaded registry arrive in the same render.
    await mountAt(nextMemory === undefined ? view : `${view}&gpuMemUtil=${nextMemory}`);

    expect(gpu!.value).toBe('h200_sxm');
    expect(calculate.disabled).toBe(false);
    await act(async () => calculate.click());
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    const request = vi.mocked(fetchEstimateAsInferenceResult).mock.lastCall?.[0];
    expect(request?.system).toBe('h200_sxm');
    expect(request).not.toHaveProperty('max_num_seqs');
    expect(request).not.toHaveProperty('enable_chunked_prefill');
    expect(request?.gpu_memory_utilization).toBe(nextMemory);
  });

  it('keeps an empty filtered link blocked until the filter is turned off', async () => {
    registry.pairs = [registryPair(model, 'h100_sxm')];
    registry.isAvailable = true;
    registry.isLoading = true;
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'blis'));
    const search = `?v=1&model=${encodeURIComponent(model)}&testedOnly=on`;
    const { gpu } = await mountAt(search);
    const calculate = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
    expect(calculate.disabled).toBe(true);
    expect(container.textContent).not.toContain('No tested GPU systems are available');

    registry.isLoading = false;
    await mountAt(search);
    expect(gpu!.options).toHaveLength(0);
    expect(calculate.disabled).toBe(true);
    expect(container.textContent).toContain('No tested GPU systems are available');

    // A link from before the filter existed opens with the full catalog.
    await mountAt(`?v=1&model=${encodeURIComponent(model)}`);
    expect(gpu!.value).toBe('h200_sxm');
    expect(calculate.disabled).toBe(false);
  });
});

describe('performance page disagg link fields', () => {
  it('discards an in-flight prediction when the inter-node fabric changes', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(true, 'blis'));
    let finish!: (result: InferenceConfigResult) => void;
    vi.mocked(fetchEstimateAsInferenceResult).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&servingMode=disagg&fabric=ib-400g');
    const calculate = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
    await act(async () => {
      calculate.click();
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0].fabric).toBe('ib-400g');
    const fabric = container.querySelector<HTMLSelectElement>('#predict-network-fabric')!;
    await act(async () => {
      fabric.value = 'roce-200g';
      fabric.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(calculate.disabled).toBe(false);
    await act(async () => finish(estimateResult));
    expect(container.textContent).not.toContain('× NVIDIA H200');
    expect(container.querySelector('[data-testid="cloud-cost-tile"]')).toBeNull();

    await act(async () => {
      calculate.click();
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[1][0].fabric).toBe('roce-200g');
  });

  it('restores both pool configurations from a shared link', async () => {
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&servingMode=disagg' +
      '&prefillTp=2&prefillPp=1&prefillWorkers=3&prefillBatch=8' +
      '&decodeTp=4&decodePp=2&decodeWorkers=5&decodeBatch=128',
    );

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(fetchEstimateAsInferenceResult).toHaveBeenCalledOnce();
    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input).toMatchObject({
      mode: 'disagg',
      prefill: { tp: 2, pp: 1, workers: 3, batch: 8 },
      decode: { tp: 4, pp: 2, workers: 5, batch: 128 },
    });
  });

  it('enables the manual override for a linked max_num_seqs', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&maxNumSeqs=64');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    // Without the override the value is restored into the form but never sent.
    expect(input.max_num_seqs).toBe(64);
  });

  it('applies a linked max_num_seqs even when the link changes no model or GPU', async () => {
    // The parked-value effect has to fire on the park itself: the model/GPU
    // reset never runs for a link that leaves both alone.
    await mountAt('?v=1&maxNumSeqs=96');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input.max_num_seqs).toBe(96);
  });

  it('carries a linked memory fraction into the request', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&gpuMemUtil=0.75');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input.gpu_memory_utilization).toBe(0.75);
  });

  it('shows a linked memory fraction as a manual override', async () => {
    // The value reaches the request either way, but without the flag the
    // section labels it "Auto-computed" and leaves the control read-only.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&gpuMemUtil=0.75');

    expect(container.textContent).toContain('Manual override');
    expect(container.textContent).toContain('Reset to auto');
    expect(container.querySelector('input[type="range"]')).not.toBeNull();
  });

  it('exports the serving-policy context limit the request uses', async () => {
    // The override wins over the (empty) max-sequence field, so a link that
    // read the inactive field would omit the context the sender actually used.
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const toggle = container.querySelector<HTMLButtonElement>('#acc-serving');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const item = toggle?.closest('.pf-v6-c-accordion__item') ?? toggle?.parentElement?.parentElement;
    const override = Array.from(item?.querySelectorAll('button') ?? [])
      .find(button => /Override/.test(button.textContent ?? ''));
    expect(override).toBeDefined();
    await act(async () => {
      override?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const limit = item?.querySelector<HTMLInputElement>('input[aria-label="Serving context limit"]');
    expect(limit).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(limit, '4096');
      limit?.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Copy link')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const copied = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(new URL(copied).searchParams.get('maxModelLen')).toBe('4096');
  });

  it('carries a pinned chunked-prefill choice into the request', async () => {
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&chunkedPrefill=off');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input.enable_chunked_prefill).toBe(false);
  });

  it('restores the linked system once the shared simulator is accepted', async () => {
    const blisSettings = makeSettings(false, 'blis');
    vi.mocked(useSettings).mockReturnValue(blisSettings);

    const { gpu } = await mountAt(
      `?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&simulator=aisim&backend=vllm&backendVersion=${BLIS_FIXTURE_VERSION}`,
    );
    // BLIS's catalog has no h100, so the page settles on the system it offers.
    expect(gpu?.value).toBe('h200_sxm');

    const useShared = Array.from(container.querySelectorAll('button')).find(button =>
      // The banner uses the display label, which shortens AISim.
      /Use AISim for this view/.test(button.textContent ?? ''),
    );
    expect(useShared).toBeDefined();

    await act(async () => {
      useShared?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(blisSettings.applyViewForSession).toHaveBeenCalledWith({
      simulator: 'aisim',
      backend: 'vllm',
      backendVersion: BLIS_FIXTURE_VERSION,
    });

    // Accepting widens the catalog. The linked system must come back rather
    // than staying on the fallback the previous simulator forced.
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));
    await act(async () => {
      root.render(<Performance />);
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLSelectElement>('#predict-performance-gpu')?.value).toBe('h100_sxm');
  });

  it('keeps a linked override when an accepted simulator restores the system', async () => {
    // Accepting the shared simulator restores a system the page had replaced,
    // which runs the model/GPU override reset a second time. The parked
    // max_num_seqs must survive that reset and still reach the request.
    const blisSettings = makeSettings(false, 'blis');
    vi.mocked(useSettings).mockReturnValue(blisSettings);

    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&maxNumSeqs=64' +
      '&chunkedPrefill=off&gpuMemUtil=0.75' +
      `&simulator=aisim&backend=vllm&backendVersion=${BLIS_FIXTURE_VERSION}`,
    );

    const useShared = Array.from(container.querySelectorAll('button')).find(button =>
      /Use AISim for this view/.test(button.textContent ?? ''),
    );
    expect(useShared).toBeDefined();
    await act(async () => {
      useShared?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));
    await act(async () => {
      root.render(<Performance />);
      await Promise.resolve();
    });
    expect(container.querySelector<HTMLSelectElement>('#predict-performance-gpu')?.value).toBe('h100_sxm');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
    expect(input.system).toBe('h100_sxm');
    expect(input.max_num_seqs).toBe(64);
    expect(input.enable_chunked_prefill).toBe(false);
    expect(input.gpu_memory_utilization).toBe(0.75);
  });

  it('keeps a serving-policy override through the accepted-system restoration', async () => {
    const blisSettings = makeSettings(false, 'blis');
    vi.mocked(useSettings).mockReturnValue(blisSettings);

    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm' +
      `&simulator=aisim&backend=vllm&backendVersion=${BLIS_FIXTURE_VERSION}`,
    );

    // A result gives the manual override a context limit to start from.
    const calculate = async () => {
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find(button => button.textContent === 'Calculate')
          ?.click();
      });
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
      });
    };
    await calculate();

    const servingToggle = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('Serving policy'));
    expect(servingToggle).toBeDefined();
    await act(async () => {
      servingToggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    // PatternFly links the toggle to the panel it opens, so the override
    // button can be found without guessing which section is expanded.
    // Search inside the accordion item the toggle belongs to: the always-open
    // parallel section offers an override button of its own.
    const servingItem = servingToggle?.closest('[class*="accordion__item"]');
    const override = Array.from(servingItem?.querySelectorAll('button') ?? [])
      .find(button => button.textContent?.includes('Override'));
    expect(override).toBeDefined();
    await act(async () => {
      override?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const useShared = Array.from(container.querySelectorAll('button')).find(button =>
      /Use AISim for this view/.test(button.textContent ?? ''),
    );
    expect(useShared).toBeDefined();
    await act(async () => {
      useShared?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));
    await act(async () => {
      root.render(<Performance />);
      await Promise.resolve();
    });
    expect(container.querySelector<HTMLSelectElement>('#predict-performance-gpu')?.value).toBe('h100_sxm');

    await calculate();

    // The second calculation is the one after acceptance.
    const input = vi.mocked(fetchEstimateAsInferenceResult).mock.calls[1][0];
    expect(input.system).toBe('h100_sxm');
    expect(input.max_seq_len).toBe(4096);
  });
});

describe('performance page remembered model', () => {
  it('keeps the saved default through a shared link, then remembers an explicit pick', async () => {
    let resolveSecond:
      | ((result: Awaited<ReturnType<typeof fetchModelConfig>>) => void)
      | undefined;
    vi.mocked(fetchModelConfig).mockImplementation((candidate: string) => {
      if (candidate === 'org/model-b') {
        return new Promise(resolve => { resolveSecond = resolve; });
      }
      return Promise.resolve({
        success: true,
        config: { hidden_size: 4096 },
        source: 'huggingface',
      });
    });

    const setDefaultModel = vi.mocked(useSettings)().setDefaultModel;

    await mountAt('?model=org%2Fmodel-a&system=h100_sxm');
    // The config lookup is debounced, so let it run before checking.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 550));
    });
    // A shared link changes this view only; the recipient's remembered default
    // must survive opening it.
    expect(setDefaultModel).not.toHaveBeenCalledWith('org/model-a');

    const input = container.querySelector<HTMLInputElement>('#predict-performance-model')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'org/model-b');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
    // The previous model's config must not validate the new one while its own
    // fetch is still pending.
    expect(setDefaultModel).not.toHaveBeenCalledWith('org/model-b');

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 550));
    });
    expect(resolveSecond).toBeDefined();
    await act(async () => {
      resolveSecond?.({ success: true, config: { hidden_size: 8192 }, source: 'huggingface' });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(setDefaultModel).toHaveBeenCalledWith('org/model-b');
  });
});

describe('performance page link provenance', () => {
  it('offers a shared simulator instead of switching to it silently', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));
    const settings = vi.mocked(useSettings)();

    await mountAt(
      `?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&simulator=blis&backend=vllm&backendVersion=${BLIS_FIXTURE_VERSION}`,
    );

    // Nothing is applied for the recipient until they choose it.
    expect(settings.applyViewForSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('This view was shared using');
    expect(container.textContent).toContain('BLIS');

    const useShared = Array.from(container.querySelectorAll('button')).find((button) =>
      /Use BLIS for this view/.test(button.textContent ?? ''),
    );
    expect(useShared).toBeDefined();

    await act(async () => {
      useShared?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(settings.applyViewForSession).toHaveBeenCalledWith({
      simulator: 'blis',
      backend: 'vllm',
      backendVersion: BLIS_FIXTURE_VERSION,
    });
  });

  it.each([
    { inFlight: false, state: 'completed' },
    { inFlight: true, state: 'in-flight' },
  ])('requires recalculation before saving a $state result after accepting the shared simulator on the same GPU', async ({ inFlight }) => {
    const settings = makeSettings(false, 'aisim');
    vi.mocked(useSettings).mockReturnValue(settings);
    const view = '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h200_sxm&simulator=blis';
    const { gpu } = await mountAt(view);

    const save = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Save result')!;
    const calculate = async () => {
      const button = [...container.querySelectorAll('button')].find(button => button.textContent === 'Calculate')!;
      expect(button.disabled).toBe(false);
      await act(async () => button.click());
      await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    };
    let finishFirst!: (result: InferenceConfigResult) => void;
    vi.mocked(fetchEstimateAsInferenceResult).mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }));
    await calculate();
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.lastCall?.[0]).toMatchObject({ simulator: 'aisim', system: 'h200_sxm' });
    if (!inFlight) await act(async () => finishFirst(estimateResult));
    expect(save().disabled).toBe(inFlight);

    const accept = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Use BLIS for this view'))!;
    await act(async () => accept.click());
    expect(settings.applyViewForSession).toHaveBeenCalledWith({ simulator: 'blis', backend: 'vllm', backendVersion: 'latest' });
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'blis'));
    await mountAt(view);
    expect(gpu?.value).toBe('h200_sxm');
    if (inFlight) await act(async () => finishFirst(estimateResult));

    expect(save().disabled).toBe(true);
    expect(container.textContent).toContain('Inputs have changed');

    vi.mocked(fetchEstimateAsInferenceResult).mockResolvedValueOnce({ ...estimateResult, simulator: 'blis' });
    await calculate();
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.lastCall?.[0]).toMatchObject({ simulator: 'blis', system: 'h200_sxm' });
    expect(save().disabled).toBe(false);
  });

  it('applies a second shared link without remounting the page', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));

    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    const second = await mountAt('?v=1&model=settings%2Fdefault-model&system=h200_sxm');

    expect(second.model?.value).toBe('settings/default-model');
    expect(second.gpu?.value).toBe('h200_sxm');
  });

  it('applies backend and version silently when the simulator matches', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false, 'aisim'));
    const settings = vi.mocked(useSettings)();

    await mountAt('?v=1&system=h100_sxm&simulator=aisim&backend=sglang&backendVersion=0.4.0');

    expect(settings.applyViewForSession).toHaveBeenCalledWith({
      backend: 'sglang',
      backendVersion: '0.4.0',
    });
    expect(container.textContent).not.toContain('This view was shared using');
  });
});

describe('performance page parameter defaults', () => {
  it('starts at one concurrent user without pre-selecting a concurrency preset', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const users = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent users"]');
    expect(users?.value).toBe('1');

    const pressed = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]'))
      .map((button) => button.textContent);
    expect(pressed).not.toContain('Small (100)');
  });

  it('applies a concurrency preset to the concurrent users field', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Small (100)')
        ?.click();
    });

    const users = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent users"]');
    expect(users?.value).toBe('100');
  });

  it('selects a preset when the typed concurrency matches and clears it otherwise', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const typeUsers = async (value: string) => {
      await act(async () => {
        const users = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent users"]')!;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(users, value);
        users.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
      });
    };
    const pressed = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]'))
      .map((button) => button.textContent);

    await typeUsers('100');
    expect(pressed()).toContain('Small (100)');

    await typeUsers('5');
    expect(pressed()).not.toContain('Small (100)');
  });

  it('applies a workload preset prefix and matches the preset back', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Interactive chat')
        ?.click();
    });

    const prefix = container.querySelector<HTMLInputElement>('input[aria-label="Shared prefix tokens"]');
    expect(prefix?.value).toBe('3950');
    const pressed = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]'))
      .map((button) => button.textContent);
    expect(pressed).toContain('Interactive chat');
  });

  it('sends one request per user by default', async () => {
    await mountAt('');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // One user sending one request is the same single request the API's
    // omission default produced, but now the field states it explicitly so
    // raising concurrency adds load instead of silently repeating one request.
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .toMatchObject({ batch_size: 1, requests_per_load_unit: 1 });
  });

  it('multiplies concurrent users into the simulated request count', async () => {
    await mountAt('');

    await act(async () => {
      const users = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent users"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(users, '8');
      users.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    // The strip above the panel states the load the run will exercise, so a
    // reader can tell that eight users now means eight requests.
    expect(container.textContent).toContain('8 concurrent users, 8 simulated requests');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .toMatchObject({ batch_size: 8, requests_per_load_unit: 1 });
  });

  it('reads a link that omits the request count as a single cold request', async () => {
    // Links written before the per-user control omit it and meant one request
    // in total. Keeping that meaning is why the page always states the count in
    // the links it now writes.
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&concurrency=8');

    expect(container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')?.value)
      .toBe('');
    expect(container.textContent).toContain('8 concurrent users, 1 simulated request');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .not.toHaveProperty('requests_per_load_unit');
  });

  it('sends the prefix a shared link states', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&prefix=200');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .toMatchObject({ prefix: 200 });
  });

  it('reads a link that omits the prefix as a cold request', async () => {
    // Links written before the system-prompt default left the field out and
    // meant 0, so the recipient must not inherit the new 200-token default —
    // including when its inputs are shorter than 200, where the inherited
    // prefix would make the view invalid.
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&isl=128&osl=128');

    expect(container.querySelector<HTMLInputElement>('input[aria-label="Shared prefix tokens"]')?.value)
      .toBe('0');
    const calculate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Calculate');
    expect(calculate?.disabled).toBe(false);

    await act(async () => {
      calculate?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // A cold request is the API default, so the page leaves the field out
    // instead of sending the 200-token system prompt the page starts with.
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0].prefix)
      .toBeUndefined();
  });

  it('keeps the system-prompt prefix on an unlinked page', async () => {
    await mountAt('');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .toMatchObject({ prefix: 200 });
  });

  it('blocks sizing when the shared prefix exceeds the input length', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&isl=128&prefix=200');

    const calculate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Calculate');
    expect(calculate?.disabled).toBe(true);
  });

  it('explains both workload fields in a popover instead of below the input', async () => {
    // The definitions belong in the "?" beside each label. Freeform help under
    // the input pushes the controls apart and is easy to miss; the popover is
    // the only place a reader looks for an explanation.
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    expect(container.querySelector('[data-term="prefix"]')).not.toBeNull();
    expect(container.querySelector('[data-term="requestsPerUser"]')).not.toBeNull();

    expect(container.textContent).not.toContain('A cached system prompt shared by every request.');
    expect(container.textContent).not.toContain('Leave empty to simulate one request across all users.');
  });

  it('forwards an explicit per-user request count', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      const reuse = container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(reuse, '4');
      reuse.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')?.value).toBe('4');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .toMatchObject({ requests_per_load_unit: 4 });
  });

  it('refuses a per-user request count above the link limit', async () => {
    // A value the link cannot carry must not become a request the page still
    // submits: the form treats it as invalid instead.
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    await act(async () => {
      const reuse = container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(reuse, '1000001');
      reuse.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const field = container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]');
    expect(field?.getAttribute('aria-invalid')).toBe('true');
    // The rejection states the accepted range, and the input describes it.
    expect(field?.getAttribute('aria-describedby')).toBe('predict-requests-per-user-error');
    expect(container.querySelector('#predict-requests-per-user-error')?.textContent)
      .toContain('1 to 1,000,000');
    const calculate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Calculate');
    expect(calculate?.disabled).toBe(true);
    expect(fetchEstimateAsInferenceResult).not.toHaveBeenCalled();
  });

  it('clears a per-user request count when a newly opened link omits it', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&requestsPerLoadUnit=4');
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')?.value).toBe('4');

    // A second link describes the same view without the optional count.
    // Omission means one total request, so the previous 4 must not leak into
    // the request the page would now send.
    window.history.replaceState(
      {},
      '',
      '/predict?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&isl=1024',
    );
    navigation.search = window.location.search;
    await act(async () => {
      root.render(<Performance />);
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input[aria-label="Requests per user"]')?.value).toBe('');

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0])
      .not.toHaveProperty('requests_per_load_unit');
  });

  it('keeps current values visible on collapsed assumption rows', async () => {
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const servingToggle = container.querySelector('#acc-serving');
    expect(servingToggle?.textContent).toContain('Serving policy');
    expect(servingToggle?.textContent).toContain('context limit');
  });
});

async function calculate() {
  await act(async () => {
    Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Calculate')
      ?.click();
  });
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
  });
  return vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0];
}

describe('performance page deployment snapshot', () => {
  it('binds deployment model config to the evaluated request, not later edits', async () => {
    vi.mocked(useSettings).mockReturnValue(makeSettings(false));
    const firstConfig = { hidden_size: 4096, num_hidden_layers: 4 };
    const secondConfig = { hidden_size: 8192, num_hidden_layers: 8 };
    vi.mocked(fetchModelConfig).mockImplementation(async (model) => ({
      success: true,
      config: model === 'custom/first' ? firstConfig : secondConfig,
      source: 'huggingface',
    }));
    let resolveEstimate!: (value: InferenceConfigResult) => void;
    const pendingEstimate = new Promise<InferenceConfigResult>((resolve) => {
      resolveEstimate = resolve;
    });
    vi.mocked(fetchEstimateAsInferenceResult).mockReturnValue(pendingEstimate);

    await mountAt('?model=custom%2Ffirst&system=h100_sxm');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)); });
    expect(container.querySelector<HTMLInputElement>('#predict-performance-model')?.value).toBe('custom/first');
    expect(vi.mocked(fetchModelConfig)).toHaveBeenCalledWith('custom/first', '');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Calculate')
        ?.click();
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    expect(vi.mocked(fetchEstimateAsInferenceResult)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchEstimateAsInferenceResult).mock.calls[0][0]).toMatchObject({
      model_path: 'custom/first',
      hf_model_config: firstConfig,
    });

    // Change the form while the request is still running. This is the same
    // kind of edit that used to leak a newer config into the deployment.
    await act(async () => {
      const modelInput = container.querySelector<HTMLInputElement>('#predict-performance-model');
      if (!modelInput) throw new Error('model input not found');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
        ?.set?.call(modelInput, 'custom/second');
      modelInput.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)); });
    expect(vi.mocked(fetchModelConfig)).toHaveBeenLastCalledWith('custom/second', '');

    await act(async () => { resolveEstimate(estimateResult); await Promise.resolve(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // The result was produced from custom/first, so its deploy action must
    // carry that request's config rather than the form's current config.
    expect(deployProps.artifact?.modelConfigData).toEqual(firstConfig);
    // The page offers one of the two actions, never both: standalone has no
    // cluster to create into, so the download is the one it renders.
    expect(deployProps.cluster).toBeNull();
  });

  it('offers the cluster action instead of the download when a dashboard frames the page', async () => {
    embed.canDeploy = true;
    vi.mocked(useSettings).mockReturnValue(makeSettings(false));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    await calculate();

    expect(deployProps.cluster).not.toBeNull();
    expect(deployProps.artifact).toBeNull();
  });

  it('keeps the framed Deploy action independent of the render capability', async () => {
    embed.canDeploy = true;
    renderCapability.available = false;
    vi.mocked(useSettings).mockReturnValue(makeSettings(false));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    await calculate();

    // The console's capability reply is what allows a deployment; whether this
    // deployment can render an artifact decides the standalone download only.
    expect(deployProps.cluster).not.toBeNull();
    expect(deployProps.artifact).toBeNull();
  });

  it('offers no deployment action standalone when no service can render artifacts', async () => {
    renderCapability.available = false;
    vi.mocked(useSettings).mockReturnValue(makeSettings(false));
    await mountAt('?model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');
    await calculate();

    expect(deployProps.cluster).toBeNull();
    expect(deployProps.artifact).toBeNull();
  });
});

describe('performance page MoE quantisation', () => {
  it('sends no MoE scheme while the panel is on the model default', async () => {
    vi.mocked(isMoeConfig).mockReturnValue(true);
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&moePrecision=auto');

    const input = await calculate();

    // The simulator resolves the scheme the model itself reports. A scheme the
    // reader never pinned must not be presented to the API as their choice.
    expect(input.moe_quant_mode).toBeUndefined();
  });

  it('sends the MoE scheme a shared link pins', async () => {
    vi.mocked(isMoeConfig).mockReturnValue(true);
    await mountAt(
      '?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&moePrecision=w4a16_mxfp4',
    );

    const input = await calculate();

    expect(input.moe_quant_mode).toBe('w4a16_mxfp4');
  });

  it('keeps the meaning an older link gave an omitted MoE choice', async () => {
    vi.mocked(isMoeConfig).mockReturnValue(true);
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm');

    const input = await calculate();

    // Links written before the panel offered Auto left the field out and
    // described the scheme it started on then, so omission must not silently
    // become the new default.
    expect(input.moe_quant_mode).toBe('w4a16_mxfp4');
  });

  it('states the MoE choice in a link, so a recipient does not reuse an old default', async () => {
    vi.mocked(isMoeConfig).mockReturnValue(true);
    await mountAt('?v=1&model=Qwen%2FQwen2.5-7B-Instruct&system=h100_sxm&moePrecision=auto');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === 'Copy link')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const copied = new URL(String(writeText.mock.calls[0]?.[0] ?? ''));
    expect(copied.searchParams.get('moePrecision')).toBe('auto');
  });
});
