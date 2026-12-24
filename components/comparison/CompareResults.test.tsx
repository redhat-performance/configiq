// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeComparison, loadComparison } from '@/lib/comparison/storage';
import type { ComparisonCostSources } from '@/lib/comparison/backfill';
import { costingFor, costSources } from '@/lib/comparison/__fixtures__/costing';
import {
  COMPARISON_SCHEMA_VERSION,
  type ComparisonCandidateEntry,
  type ComparisonDocument,
  type ComparisonEntry,
  type ComparisonResultEntry,
} from '@/lib/comparison/types';
import type { EngineSection } from '@/lib/api/engine';
import type { MemoryOutcome } from '@/lib/comparison/memory-backfill';
import { CompareResults } from './CompareResults';

// Whether this deployment can render an artifact to download.
const renderCapability = vi.hoisted(() => ({ available: false }));
vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilities: () => {
    const available = { available: true, reason: null };
    return {
      costings: available, hfConfig: available, inferencex: available, assistant: available,
      deploy: { available: renderCapability.available, reason: null },
    };
  },
}));

const embed = vi.hoisted(() => ({ canDeploy: false }));
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => embed }));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => Array.from(values.keys())[index] ?? null,
    removeItem: key => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

function entry(overrides: Partial<ComparisonResultEntry> = {}): ComparisonEntry {
  return {
    kind: 'result',
    id: 'a',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200',
    link: '/predict?model=llama&system=h200',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200_sxm',
    systemLabel: 'H200',
    simulator: 'aisimulate',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: 32, weightPrecision: 'FP8', kvPrecision: 'FP16' },
    topology: { tp: 8, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      gpus: 8,
      ttftMs: 180,
      tpotMs: 22.5,
      requestLatencyMs: 3060,
      tokensPerSecond: 1600,
      tokensPerSecondPerGpu: 200,
      tokensPerSecondPerUser: 50,
      weightMemoryGb: 140,
      kvCachePerRequestMb: 2500,
      kvCacheUsedGb: 80,
      totalVramGb: 640,
      cloudMonthlyUsd: 14_600,
      cloudFiveYearUsd: 876_000,
      selfHostedMonthlyUsd: 4_000,
      selfHostedFiveYearUsd: 240_000,
    },
    ...overrides,
  };
}

function candidateEntry(overrides: Partial<ComparisonCandidateEntry> = {}): ComparisonCandidateEntry {
  return {
    kind: 'candidate',
    id: 'c',
    savedAt: '2026-11-21T00:00:00.000Z',
    name: 'Llama · H200 · candidate-001',
    link: '/recommend?model=llama&system=h200',
    model: 'meta-llama/Llama-3.1-70B',
    system: 'h200_sxm',
    systemLabel: 'H200',
    simulator: 'aisimulate',
    engineVersion: '0.14.0',
    backend: 'vllm',
    backendVersion: '0.9.0',
    candidateId: 'candidate-000001',
    mode: 'agg',
    workload: { isl: 2048, osl: 128, concurrency: null, weightPrecision: 'FP16', kvPrecision: 'FP16' },
    topology: { tp: 4, pp: 1, replicas: 1, prefill: null, decode: null },
    figures: {
      ...entry().figures,
      gpus: 4,
      weightMemoryGb: null,
      kvCachePerRequestMb: null,
      kvCacheUsedGb: null,
      totalVramGb: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    },
    deployment: null,
    ...overrides,
  };
}

function doc(entries: ComparisonEntry[]): ComparisonDocument {
  return { schemaVersion: COMPARISON_SCHEMA_VERSION, entries };
}

async function render(
  costSources?: ComparisonCostSources | null,
  load?: () => ReturnType<typeof loadComparison>,
) {
  await act(async () => {
    root.render(<CompareResults costSources={costSources} load={load} />);
  });
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes(text));
}

function rowFor(label: string): HTMLTableRowElement | undefined {
  return Array.from(host.querySelectorAll('tr')).find(
    row => row.querySelector('th')?.textContent === label,
  );
}

function cellsFor(label: string): string[] {
  const row = rowFor(label);
  if (!row) throw new Error(`expected a ${label} row`);
  return Array.from(row.querySelectorAll('td')).map(cell => cell.textContent ?? '');
}

function sectionMarks(label: string): string[] {
  const row = rowFor(label);
  if (!row) throw new Error(`expected a ${label} section row`);
  return Array.from(row.querySelectorAll('td')).map(cell => cell.textContent?.trim() ?? '');
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('localStorage', memoryStorage());
  renderCapability.available = false;
  embed.canDeploy = false;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('CompareResults', () => {
  it('invites the reader to save a result when the set is empty', async () => {
    await render();

    expect(host.textContent).toContain('No results saved yet');
    expect(host.querySelector('a[href="/predict"]')).not.toBeNull();
    expect(host.querySelector('a[href="/recommend"]')).not.toBeNull();
    expect(host.querySelector('table')).toBeNull();
  });

  it('shows one column per saved result with its identity', async () => {
    writeComparison(doc([
      entry(),
      entry({ id: 'b', name: 'Llama · H100', link: '/predict?n=2', systemLabel: 'H100', simulator: 'blis' }),
    ]));
    await render();

    const columns = Array.from(host.querySelectorAll('thead th')).slice(1);
    expect(columns.map(column => column.textContent)).toEqual([
      expect.stringContaining('Llama · H200'),
      expect.stringContaining('Llama · H100'),
    ]);
    expect(columns[0].textContent).toContain('AISim');
    expect(columns[1].textContent).toContain('blis');
  });

  it('shows a sweep candidate beside a saved result with its own provenance', async () => {
    writeComparison(doc([entry(), candidateEntry()]));
    await render();

    const columns = Array.from(host.querySelectorAll('thead th')).slice(1);
    expect(columns[1].textContent).toContain('candidate-001');
    expect(cellsFor('Source')).toEqual(['Performance prediction', 'Pareto sweep candidate']);
    expect(cellsFor('Sizing goal')[1]).toBe('none — measured by the sweep');
    expect(cellsFor('Workload')[1]).toContain('load chosen by the sweep');
    expect(cellsFor('Serving mode')[1]).toBe('aggregated');
    expect(cellsFor('GPUs')[1]).toBe('4');
    // This candidate kept no engine limits, so there is nothing to size it from.
    expect(cellsFor('Weight memory (GB)')[1]).toBe('—');
  });

  it('shows the simulator, backend, and engine in one deployment row', async () => {
    writeComparison(doc([entry()]));
    await render();

    expect(rowFor('Simulator / backend / engine')?.textContent).toContain('AISim · vLLM 0.14.0');
    expect(rowFor('Simulator')).toBeUndefined();
    expect(rowFor('Engine version')).toBeUndefined();
    expect(rowFor('Backend')).toBeUndefined();
  });

  it('shows absolute values until a baseline is chosen', async () => {
    writeComparison(doc([entry(), entry({ id: 'b', link: '/predict?n=2', figures: { ...entry().figures, gpus: 16 } })]));
    await render();

    expect(cellsFor('GPUs')).toEqual(['8', '16']);
  });

  it('shows a neutral direction against the chosen baseline', async () => {
    writeComparison(doc([entry(), entry({ id: 'b', link: '/predict?n=2', figures: { ...entry().figures, gpus: 16 } })]));
    await render();

    const baseline = host.querySelector<HTMLInputElement>('#baseline-a');
    await act(async () => baseline?.click());

    expect(cellsFor('GPUs')).toEqual(['8', '16▲ 8']);
    expect(sectionMarks('Deployment')).toEqual(['baseline', '']);
    expect(sectionMarks('Cost')).toEqual(['baseline', '']);
    expect(host.textContent).toContain('Clear baseline');
  });

  it('moves the baseline mark above the column when the baseline changes', async () => {
    writeComparison(doc([entry(), entry({ id: 'b', link: '/predict?n=2', figures: { ...entry().figures, gpus: 16 } })]));
    await render();

    await act(async () => host.querySelector<HTMLInputElement>('#baseline-a')?.click());
    expect(sectionMarks('Deployment')).toEqual(['baseline', '']);

    await act(async () => host.querySelector<HTMLInputElement>('#baseline-b')?.click());

    expect(sectionMarks('Deployment')).toEqual(['', 'baseline']);
    expect(cellsFor('GPUs')).toEqual(['8▼ 8', '16']);
  });

  it('removes one result', async () => {
    writeComparison(doc([entry(), entry({ id: 'b', name: 'Second', link: '/predict?n=2' })]));
    await render();

    const remove = host.querySelector<HTMLButtonElement>('[aria-label="Remove Llama · H200 from the comparison"]');
    await act(async () => remove?.click());

    expect(host.textContent).toContain('Removed Llama · H200');
    expect(host.querySelectorAll('[aria-label^="Remove "]')).toHaveLength(1);
  });

  it('styles remove as the destructive action, not another neutral icon', async () => {
    writeComparison(doc([entry()]));
    await render();

    const details = host.querySelector<HTMLButtonElement>('[aria-label="Details for Llama · H200"]');
    const remove = host.querySelector<HTMLButtonElement>(
      '[aria-label="Remove Llama · H200 from the comparison"]',
    );

    expect(details?.className).toContain('pf-m-control');
    expect(remove?.className).toContain('pf-m-danger');
    expect(remove?.className).not.toContain('pf-m-control');
  });

  it('clears every result only after confirmation', async () => {
    writeComparison(doc([entry()]));
    await render();

    await act(async () => buttonByText('Clear all')?.click());
    expect(document.body.textContent).toContain('Clear every saved result?');

    const confirm = Array.from(document.querySelectorAll('button'))
      .filter(button => button.textContent?.trim() === 'Clear all')
      .pop();
    await act(async () => confirm?.click());

    expect(host.textContent).toContain('No results saved yet');
  });

  it('imports a saved set while the comparison is empty', async () => {
    await render();
    expect(host.textContent).toContain('No results saved yet');

    const incoming: ComparisonDocument = doc([entry({ id: 'imported', link: '/predict?n=9' })]);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('expected a file input');
    const file = new File([JSON.stringify(incoming)], 'set.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('Imported 1 result from set.json.');
    expect(host.querySelectorAll('[aria-label^="Remove "]')).toHaveLength(1);
  });

  it('reports an import that fails validation without changing the set', async () => {
    writeComparison(doc([entry()]));
    await render();

    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('expected a file input');
    const unsupportedVersion = COMPARISON_SCHEMA_VERSION + 1;
    const file = new File(
      [JSON.stringify({ schemaVersion: unsupportedVersion, entries: [] })],
      'set.json',
      { type: 'application/json' },
    );
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain(`Unsupported comparison version ${unsupportedVersion}`);
    expect(host.querySelectorAll('[aria-label^="Remove "]')).toHaveLength(1);
  });

  it('opens the details for one result', async () => {
    writeComparison(doc([entry()]));
    await render();

    const details = host.querySelector<HTMLButtonElement>('[aria-label="Details for Llama · H200"]');
    await act(async () => details?.click());

    expect(document.body.textContent).toContain('Request latency (ms)');
    expect(document.querySelector('a[href="/predict?model=llama&system=h200"]')).not.toBeNull();
  });

  it('offers each result its own named icon actions', async () => {
    writeComparison(doc([entry()]));
    await render();

    const group = host.querySelector('[role="group"][aria-label="Actions for Llama · H200"]');
    const details = host.querySelector<HTMLButtonElement>('[aria-label="Details for Llama · H200"]');
    const remove = host.querySelector<HTMLButtonElement>(
      '[aria-label="Remove Llama · H200 from the comparison"]',
    );

    expect(group).not.toBeNull();
    expect(group?.contains(details)).toBe(true);
    expect(group?.contains(remove)).toBe(true);
    // Icon-only: the accessible name and the tooltip carry the label, so no
    // column shows a text control the others do not.
    expect(details?.textContent).toBe('');
    expect(remove?.textContent).toBe('');
  });

  it('offers the download only when this deployment can render an artifact', async () => {
    writeComparison(doc([entry(), entry({ id: 'b', name: 'Llama · H100', link: '/predict?n=2' })]));
    await render();
    expect(host.querySelector('[aria-label^="Download manifest"]')).toBeNull();

    renderCapability.available = true;
    await render();

    // These snapshots predate deployment artifacts, so each control names its
    // column as well as the reason it cannot render one; two disabled controls
    // must not share a name.
    const deploy = Array.from(host.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="Download manifest unavailable for "]',
    ));
    expect(deploy).toHaveLength(2);
    expect(deploy.map(button => button.textContent)).toEqual(['', '']);
    expect(deploy.every(button => button.disabled)).toBe(true);
    expect(deploy[0].getAttribute('aria-label')).toContain('Llama · H200');
    expect(deploy[1].getAttribute('aria-label')).toContain('Llama · H100');
    expect(deploy[0].getAttribute('aria-label'))
      .toContain('Saved before deployment artifacts were available');
  });

  it('replaces the download with the cluster action when a dashboard frames the page', async () => {
    writeComparison(doc([entry()]));
    // The capability reply is what allows a framed deployment; whether this
    // deployment can render an artifact decides the standalone download.
    renderCapability.available = false;
    embed.canDeploy = true;
    await render();

    // The console's own adapter creates the resource, so the row offers Deploy
    // and never the standalone download.
    expect(host.querySelector('[aria-label^="Download manifest"]')).toBeNull();
    const deploy = Array.from(host.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="Deploy unavailable for "]',
    ));
    expect(deploy).toHaveLength(1);
    expect(deploy[0].getAttribute('aria-label')).toContain('Llama · H200');
    expect(deploy[0].disabled).toBe(true);
  });

  it('exports the set as CSV', async () => {
    writeComparison(doc([entry()]));
    await render();

    const createObjectURL = vi.fn(() => 'blob:comparison');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await act(async () => buttonByText('Export CSV')?.click());

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:comparison');
    click.mockRestore();
  });

  describe('cost backfill', () => {
    const uncosted = () => entry({ figures: {
      ...entry().figures,
      cloudMonthlyUsd: null,
      cloudFiveYearUsd: null,
      selfHostedMonthlyUsd: null,
      selfHostedFiveYearUsd: null,
    } });

    it('prices a result saved without a cost and keeps it saved with its basis', async () => {
      writeComparison(doc([uncosted()]));

      await render(costSources());

      expect(cellsFor('Rented GPU cost / month')).toEqual(['$29.2K']);
      expect(cellsFor('Rented basis')).toEqual(['1 × p5e.48xlarge · AWS · 8 GPUs billed']);
      expect(cellsFor('Purchased basis')[0]).toContain('1 × 8-GPU server · 8 GPUs installed');
      const stored = loadComparison().document.entries[0];
      expect(stored.figures.cloudMonthlyUsd).toBe(29_200);
      expect(stored.costBasis?.method).toBe('whole-units');
    });

    it('keeps a figure the saved result already had and says it is the older estimate', async () => {
      writeComparison(doc([entry()]));

      await render(costSources());

      expect(cellsFor('Rented GPU cost / month')).toEqual(['$14.6K']);
      expect(cellsFor('Rented basis')).toEqual(['Legacy per-GPU estimate']);
      expect(host.textContent).toContain('1 saved result uses the older per-GPU cost estimate');
    });

    it('keeps a missing figure visible as unavailable when no price is published', async () => {
      writeComparison(doc([uncosted()]));

      await render(costSources({ rentedOffers: [], purchasedServers: [] }));

      expect(cellsFor('Rented GPU cost / month')).toEqual(['—']);
      expect(cellsFor('Rented basis')[0]).toMatch(/^Unavailable:/);
      expect(cellsFor('Purchased basis')[0]).toMatch(/^Unavailable:/);
      const stored = loadComparison().document.entries[0];
      expect(stored.figures.cloudMonthlyUsd).toBeNull();
      expect(stored.costBasis).not.toBeNull();
    });

    it('still prices a result whose reason was recorded once an offer appears', async () => {
      writeComparison(doc([uncosted()]));
      await render(costSources({ rentedOffers: [], purchasedServers: [] }));
      expect(loadComparison().document.entries[0].figures.cloudMonthlyUsd).toBeNull();

      await render(costSources());

      expect(cellsFor('Rented GPU cost / month')).toEqual(['$29.2K']);
      expect(loadComparison().document.entries[0].figures.cloudMonthlyUsd).toBe(29_200);
    });

    it('updates the open details view with a filled figure', async () => {
      writeComparison(doc([uncosted()]));
      await render();
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Details for Llama · H200"]')?.click());
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();

      await render(costSources());

      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('$29.2K');
    });

    it('does not drop a result another tab saved', async () => {
      writeComparison(doc([uncosted()]));
      await render();
      const added = entry({ id: 'second', link: '/predict?n=2' });
      writeComparison(doc([uncosted(), added]));

      await render(costSources());

      expect(loadComparison().document.entries.map(saved => saved.id))
        .toEqual(['a', 'second']);
      expect(cellsFor('Rented GPU cost / month')).toHaveLength(2);
    });

    it('shows figures but refuses to write when storage cannot be re-read', async () => {
      writeComparison(doc([uncosted()]));
      const initial = loadComparison();
      const load = vi.fn()
        .mockReturnValueOnce(initial)
        .mockReturnValue({
          document: initial.document,
          problem: 'The saved set could not be read.',
        });

      await render(costSources(), load);

      expect(cellsFor('Rented GPU cost / month')).toEqual(['$29.2K']);
      expect(loadComparison().document.entries[0].figures.cloudMonthlyUsd).toBeNull();
      expect(host.textContent).toContain('could not be saved');
    });

    it('reprices older estimates only when asked, and saves the result', async () => {
      writeComparison(doc([entry()]));
      await render(costSources());
      expect(host.textContent).toContain('1 saved result uses the older per-GPU cost estimate');

      await act(async () => buttonByText('Recompute with current prices')?.click());

      expect(cellsFor('Rented GPU cost / month')).toEqual(['$29.2K']);
      expect(cellsFor('Rented basis')[0]).toContain('p5e.48xlarge');
      expect(host.textContent).toContain('Repriced 1 saved result');
      expect(host.textContent).not.toContain('uses the older per-GPU cost estimate');
      expect(loadComparison().document.entries[0].costBasis?.method).toBe('whole-units');
    });

    it('offers no recompute until prices are available', async () => {
      writeComparison(doc([entry()]));

      await render(null);

      expect(host.textContent).not.toContain('Recompute with current prices');
      expect(cellsFor('Rented GPU cost / month')).toEqual(['$14.6K']);
    });

    it('shows the set another tab repriced when recompute finds nothing left', async () => {
      writeComparison(doc([entry()]));
      await render(costSources());
      expect(host.textContent).toContain('uses the older per-GPU cost estimate');

      const priced = costingFor('h200_sxm', 8, 1);
      writeComparison(doc([entry({
        figures: { ...entry().figures, ...priced.figures },
        costBasis: priced.basis,
      })]));
      await act(async () => buttonByText('Recompute with current prices')?.click());

      expect(host.textContent).toContain('Every saved result already uses current prices');
      expect(host.textContent).not.toContain('uses the older per-GPU cost estimate');
      expect(cellsFor('Rented basis')[0]).not.toBe('Legacy per-GPU estimate');
      expect(cellsFor('Rented GPU cost / month')).toEqual(['$29.2K']);
    });

    it('counts the results a recompute cannot price because they carry no deployment', async () => {
      writeComparison(doc([entry({ figures: { ...entry().figures, gpus: 8.5 } })]));
      await render(costSources());

      await act(async () => buttonByText('Recompute with current prices')?.click());

      expect(host.textContent).toContain('1 saved result lacks deployment information and cannot be repriced');
      expect(loadComparison().document.entries[0].costBasis).toBeUndefined();
    });
  });
  describe('candidate memory', () => {
    const evaluated = (value: boolean | number | string) => ({ value, source: 'evaluated' as const });
    const savedEngine: EngineSection = {
      model: 'meta-llama/Llama-3.1-70B',
      backend: 'vllm',
      backend_version: '0.9.2',
      mode: 'agg',
      agg: {
        replicas: evaluated(1),
        tensor_parallel_size: evaluated(4),
        pipeline_parallel_size: evaluated(1),
        data_parallel_size: evaluated(1),
        context_parallel_size: evaluated(1),
        decode_context_parallel_size: evaluated(1),
        moe_tensor_parallel_size: evaluated(4),
        moe_expert_parallel_size: evaluated(1),
        max_model_len: evaluated(4096),
        max_num_seqs: evaluated(32),
        max_num_batched_tokens: evaluated(8192),
        block_size: evaluated(64),
        gpu_memory_utilization: evaluated(0.9),
        enable_prefix_caching: { value: null, source: 'not-modeled' },
        enable_chunked_prefill: evaluated(true),
        kv_cache_dtype: evaluated('fp16'),
        quantization: evaluated('fp8'),
        extra_args: [],
        env: {},
      },
      prefill: null,
      decode: null,
      router: null,
    };
    const sizable = (overrides: Partial<ComparisonCandidateEntry> = {}) => candidateEntry({
      deployment: { engine: savedEngine, modelConfigData: null },
      ...overrides,
    });

    async function renderSized(resolveMemory: (entry: ComparisonCandidateEntry) => Promise<MemoryOutcome>) {
      await act(async () => {
        root.render(<CompareResults resolveMemory={resolveMemory} />);
      });
    }

    it('completes a saved candidate\'s memory and keeps it saved', async () => {
      writeComparison(doc([sizable()]));
      const resolveMemory = vi.fn().mockResolvedValue({
        ok: true,
        figures: { weightMemoryGb: 40, kvCachePerRequestMb: 512 },
      });

      await renderSized(resolveMemory);

      expect(resolveMemory).toHaveBeenCalledTimes(1);
      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
      expect(cellsFor('KV cache / request (MB)')).toEqual(['512.0']);
      expect(cellsFor('KV cache used (GB)')).toEqual(['—']);
      expect(loadComparison().document.entries[0].figures.weightMemoryGb).toBe(40);
      expect(host.textContent).not.toContain('Estimating');
    });

    it('says the memory is being estimated until the answer arrives', async () => {
      writeComparison(doc([sizable()]));
      let answer: (outcome: MemoryOutcome) => void = () => {};
      const pending = new Promise<MemoryOutcome>(resolve => {
        answer = resolve;
      });

      await renderSized(() => pending);

      expect(sectionMarks('Memory')).toEqual(['Estimating…']);
      expect(cellsFor('Weight memory (GB)')).toEqual(['—']);

      await act(async () => answer({ ok: true, figures: { weightMemoryGb: 40, kvCachePerRequestMb: null } }));

      expect(sectionMarks('Memory')).toEqual(['']);
      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
    });

    it('keeps the figures unavailable and gives the reason when the estimate is refused', async () => {
      writeComparison(doc([sizable()]));
      const resolveMemory = vi.fn().mockResolvedValue({
        ok: false,
        reason: 'The decode role does not state max_num_seqs.',
      });

      await renderSized(resolveMemory);

      expect(sectionMarks('Memory')).toEqual(['Not estimated']);
      expect(host.querySelector('[aria-label*="The decode role does not state max_num_seqs."]')).not.toBeNull();
      expect(cellsFor('Weight memory (GB)')).toEqual(['—']);
      expect(loadComparison().document.entries[0].figures.weightMemoryGb).toBeNull();
    });

    it('asks once per visit rather than again on every change to the set', async () => {
      writeComparison(doc([sizable()]));
      const resolveMemory = vi.fn().mockResolvedValue({ ok: false, reason: 'no' });

      await renderSized(resolveMemory);
      await renderSized(resolveMemory);

      expect(resolveMemory).toHaveBeenCalledTimes(1);
    });

    it('asks again about an imported candidate that reuses an id with different sizing inputs', async () => {
      writeComparison(doc([sizable()]));
      const resolveMemory = vi.fn()
        .mockResolvedValueOnce({ ok: false, reason: 'no' })
        .mockResolvedValueOnce({ ok: true, figures: { weightMemoryGb: 40, kvCachePerRequestMb: null } });
      await renderSized(resolveMemory);
      expect(sectionMarks('Memory')).toEqual(['Not estimated']);

      const reused = sizable({ workload: { ...candidateEntry().workload, isl: 4096 } });
      const input = host.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error('expected a file input');
      const file = new File([JSON.stringify(doc([reused]))], 'set.json', { type: 'application/json' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(resolveMemory).toHaveBeenCalledTimes(2);
      expect(resolveMemory.mock.calls[1][0].workload.isl).toBe(4096);
      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
    });

    it('does not let a late refusal for replaced inputs mark the imported candidate', async () => {
      writeComparison(doc([sizable()]));
      let refuse: (outcome: MemoryOutcome) => void = () => {};
      const slow = new Promise<MemoryOutcome>(resolve => {
        refuse = resolve;
      });
      const resolveMemory = vi.fn()
        .mockReturnValueOnce(slow)
        .mockResolvedValueOnce({ ok: true, figures: { weightMemoryGb: 40, kvCachePerRequestMb: null } });
      await renderSized(resolveMemory);

      const reused = sizable({ workload: { ...candidateEntry().workload, isl: 4096 } });
      const input = host.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error('expected a file input');
      const file = new File([JSON.stringify(doc([reused]))], 'set.json', { type: 'application/json' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => refuse({ ok: false, reason: 'stale refusal' }));

      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
      expect(sectionMarks('Memory')).toEqual(['']);
    });

    it('does not ask about results, finished candidates, or candidates with no saved engine', async () => {
      const finished = sizable({ id: 'done', candidateId: 'candidate-000002' });
      finished.figures = { ...finished.figures, weightMemoryGb: 38, kvCachePerRequestMb: 400 };
      writeComparison(doc([
        entry(),
        finished,
        candidateEntry({ id: 'bare', candidateId: 'candidate-000003' }),
      ]));
      const resolveMemory = vi.fn();

      await renderSized(resolveMemory);

      expect(resolveMemory).not.toHaveBeenCalled();
    });

    it('keeps an estimate that could not be saved when the next candidate finishes', async () => {
      const first = sizable({ id: 'first', candidateId: 'candidate-000001' });
      const second = sizable({ id: 'second', candidateId: 'candidate-000002' });
      writeComparison(doc([first, second]));
      let writes = 0;
      const store = localStorage;
      vi.stubGlobal('localStorage', {
        ...store,
        getItem: (key: string) => store.getItem(key),
        setItem: (key: string, value: string) => {
          writes += 1;
          if (writes === 1) throw new Error('quota');
          store.setItem(key, value);
        },
      });

      await act(async () => {
        root.render(
          <CompareResults
            resolveMemory={async candidate => ({
              ok: true,
              figures: { weightMemoryGb: candidate.id === 'first' ? 40 : 50, kvCachePerRequestMb: null },
            })}
          />,
        );
      });

      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0', '50.0']);
    });

    it('keeps an estimate that could not be saved when the reader recomputes legacy costs', async () => {
      const base = sizable({ id: 'legacy-candidate', candidateId: 'candidate-000009' });
      const legacyCandidate = { ...base, figures: { ...base.figures, cloudMonthlyUsd: 14_600, cloudFiveYearUsd: 876_000, selfHostedMonthlyUsd: 4_000, selfHostedFiveYearUsd: 240_000 } };
      writeComparison(doc([legacyCandidate]));
      let writes = 0;
      const store = localStorage;
      vi.stubGlobal('localStorage', {
        ...store,
        getItem: (key: string) => store.getItem(key),
        setItem: (key: string, value: string) => {
          writes += 1;
          if (writes === 1) throw new Error('quota');
          store.setItem(key, value);
        },
      });

      await act(async () => {
        root.render(
          <CompareResults
            costSources={costSources()}
            resolveMemory={async () => ({ ok: true, figures: { weightMemoryGb: 40, kvCachePerRequestMb: null } })}
          />,
        );
      });
      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);

      await act(async () => buttonByText('Recompute with current prices')?.click());

      expect(host.textContent).toContain('Repriced 1 saved result');
      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
    });

    it('shows the figures but refuses to write when storage cannot be re-read', async () => {
      writeComparison(doc([sizable()]));
      const initial = loadComparison();
      const load = vi.fn()
        .mockReturnValueOnce(initial)
        .mockReturnValue({ document: initial.document, problem: 'The saved set could not be read.' });

      await act(async () => {
        root.render(
          <CompareResults
            load={load}
            resolveMemory={async () => ({
              ok: true,
              figures: { weightMemoryGb: 40, kvCachePerRequestMb: null },
            })}
          />,
        );
      });

      expect(cellsFor('Weight memory (GB)')).toEqual(['40.0']);
      expect(loadComparison().document.entries[0].figures.weightMemoryGb).toBeNull();
      expect(host.textContent).toContain('could not be saved');
    });
  });
});
