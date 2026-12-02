import { describe, expect, it } from 'vitest';
import type { DatasetRow } from '@/lib/validation/benchmark-types';
import { createHash } from 'node:crypto';
import { cacheKey, groupConfigurations, requestBody } from './build';
import type { Eligible } from './eligibility';

/**
 * A measured row with one runtime configuration. `configurationKey` covers
 * only these fields, so the model, accelerator, shape, and parallel size are
 * what separate one series from another.
 */
function row(overrides: Partial<Record<string, unknown>> = {}): DatasetRow {
  return {
    benchmark_source: 'redhat',
    backend: 'vllm',
    backend_version: 'v0.31.0',
    model: 'org/model',
    accelerator: 'H200',
    isl: 1024,
    osl: 128,
    tp: 8,
    concurrency: 1,
    ...overrides,
  };
}

describe('groupConfigurations', () => {
  it('keeps rows that differ only by model in separate series', () => {
    // The runtime configuration is identical; pooling the rows would take the
    // model from the first one and score another model's measurements as it.
    const groups = groupConfigurations([
      row({ model: 'org/first' }),
      row({ model: 'org/second' }),
    ]);

    expect(groups.size).toBe(2);
    expect([...groups.values()].map(group => group.rows[0].model).sort())
      .toEqual(['org/first', 'org/second']);
  });

  it('keeps rows that differ only by accelerator in separate series', () => {
    const groups = groupConfigurations([
      row({ accelerator: 'H200' }),
      row({ accelerator: 'B200' }),
    ]);

    expect(groups.size).toBe(2);
  });

  it('keeps every shape and parallel size of one configuration apart', () => {
    const groups = groupConfigurations([
      row({ isl: 1024, osl: 128, tp: 8 }),
      row({ isl: 8192, osl: 128, tp: 8 }),
      row({ isl: 1024, osl: 1024, tp: 8 }),
      row({ isl: 1024, osl: 128, tp: 4 }),
    ]);

    expect(groups.size).toBe(4);
    expect([...groups.values()].map(group => group.rows.length)).toEqual([1, 1, 1, 1]);
  });

  it('keeps concurrency levels of one series together', () => {
    // Concurrency is the level a series is measured at, not part of its
    // identity: one prediction is made per level.
    const groups = groupConfigurations([
      row({ concurrency: 1 }),
      row({ concurrency: 8 }),
      row({ concurrency: 64 }),
    ]);

    expect(groups.size).toBe(1);
    expect([...groups.values()][0].rows).toHaveLength(3);
  });

  it('treats numeric and string shapes as one series', () => {
    const groups = groupConfigurations([
      row({ isl: 8192, osl: '1024', tp: 8 }),
      row({ isl: '8192', osl: 1024, tp: '8' }),
    ]);

    expect(groups.size).toBe(1);
  });
});

describe('cacheKey', () => {
  const key = (body: Record<string, unknown>, source: 'redhat' | 'inferencex' = 'redhat') =>
    cacheKey('blis', 'v0.19.1', 'abc', body, source);

  it('is stable for one request and differs between requests', () => {
    expect(key({ isl: 1 })).toBe(key({ isl: 1 }));
    expect(key({ isl: 1 })).not.toBe(key({ isl: 2 }));
  });

  it('separates identical requests from different sources, and keeps a same-source hit', () => {
    // TPOT is formed in the source's definition, so an answer cached for one
    // source must not be handed to the other.
    expect(key({ isl: 1 }, 'redhat')).toBe(key({ isl: 1 }, 'redhat'));
    expect(key({ isl: 1 }, 'redhat')).not.toBe(key({ isl: 1 }, 'inferencex'));
  });

  it('does not reuse an answer cached before predictions were medians', () => {
    // The key the sweep used while it scored means: simulator, version,
    // revision and body only.
    const legacy = createHash('sha256')
      .update(['blis', 'v0.19.1', 'abc', JSON.stringify({ isl: 1 })].join('\u0000'))
      .digest('hex')
      .slice(0, 24);

    expect(key({ isl: 1 })).not.toBe(legacy);
  });
});

describe('requestBody', () => {
  const plan: Eligible = {
    simulator: 'blis',
    label: 'BLIS',
    systemId: 'h200_sxm',
    backend: 'vllm',
    version: null,
    releaseMatch: false,
    requiresFabric: false,
    fabric: null,
  };
  const run = {
    model: 'org/model',
    systemId: 'h200_sxm',
    isl: 1024,
    osl: 128,
    tp: 8,
    servingMode: 'agg' as const,
    concurrency: 8,
    topology: { prefillTp: 8, decodeTp: 8, prefillWorkers: 1, decodeWorkers: 1, known: false },
    backend: 'vllm',
  };

  it('asks for a protocol in place of the fixed request count, never both', () => {
    const body = requestBody(plan, { ...run, settings: {}, protocol: { name: 'guidellm-concurrent', duration_seconds: 250 } }, null);

    expect(body.workload_protocol).toEqual({ name: 'guidellm-concurrent', duration_seconds: 250 });
    expect(body).not.toHaveProperty('requests_per_load_unit');
  });

  it('keeps the fixed request count for a simulator that takes no protocol', () => {
    const body = requestBody(plan, { ...run, settings: {} }, null);

    expect(body).not.toHaveProperty('workload_protocol');
    expect(body.requests_per_load_unit).toBeGreaterThan(0);
  });

  it('carries the settings the run recorded to every simulator', () => {
    const body = requestBody(plan, { ...run, settings: { gemm_quant_mode: 'nvfp4', kvcache_quant_mode: 'fp8', moe_ep_size: 8 } }, null);

    expect(body.gemm_quant_mode).toBe('nvfp4');
    expect(body.kvcache_quant_mode).toBe('fp8');
    expect(body.moe_ep_size).toBe(8);
    expect(body.simulator).toBe('blis');
    expect(requestBody({ ...plan, simulator: 'aisim' }, { ...run, settings: { gemm_quant_mode: 'nvfp4' } }, null).gemm_quant_mode).toBe('nvfp4');
  });

  it('leaves a setting out when the run recorded none', () => {
    const body = requestBody(plan, { ...run, settings: {} }, null);

    expect(body).not.toHaveProperty('gemm_quant_mode');
    expect(body).not.toHaveProperty('kvcache_quant_mode');
    expect(body).not.toHaveProperty('moe_ep_size');
  });
});
