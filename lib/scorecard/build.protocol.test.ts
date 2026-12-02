import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetRow } from '../validation/benchmark-types';

/**
 * The sweep end to end against a stub gateway: what the builder posts for a
 * measured run, and what the published point says about it. The catalogue and
 * the dataset are stubbed; the builder, planner and predict client are real.
 */

const rows: DatasetRow[] = [];

vi.mock('../api/catalog-server', () => ({
  readCatalog: async () => ({
    ok: true,
    legacy: false,
    simulators: [{
      id: 'blis', label: 'BLIS', version: 'v0.21.0', revision: 'abc', available: true,
      models: ['org/model'], modelsExhaustive: true,
      systems: [{ id: 'h200_sxm', name: 'NVIDIA H200' }],
      backends: [{
        id: 'vllm', versions: ['0.31.0'], default_version: '0.31.0', systems: { h200_sxm: ['0.31.0'] },
        version_support: { '0.31.0': { disaggregated: false } }, disaggregation_requires_fabric: false,
      }],
      networks: [], defaultNetwork: null,
    }],
  }),
}));

vi.mock('../validation/benchmark-dataset', async importOriginal => ({
  ...(await importOriginal<typeof import('../validation/benchmark-dataset')>()),
  getBenchmarkDataset: async () => ({ rows, source: { revision: 'test' } }),
}));

import { buildScorecard } from './build';

function measured(overrides: Partial<Record<string, unknown>>): DatasetRow {
  return {
    benchmark_source: 'redhat', backend: 'vllm', backend_version: 'v0.31.0', model: 'org/model',
    accelerator: 'H200', isl: 1024, osl: 128, tp: 8, concurrency: 8, guidellm_version: '0.8.1',
    ttft_median: 100, tpot_median: 10, 'output_tok/sec': 500, request_latency_median: 2,
    successful_requests: 2000, 'measured rps': 8,
    ...overrides,
  };
}

interface Posted { body: Record<string, any> }
const posted: Posted[] = [];

function gateway(answer: (body: Record<string, any>) => { status: number; json: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    posted.push({ body });
    const { status, json } = answer(body);
    return new Response(JSON.stringify(json), { status });
  }));
}

const answered = {
  status: 200,
  json: {
    simulator: 'blis', ttft: 120, tpot: 11, ttft_p50: 110, request_latency_p50: 1500, request_latency: 1600,
    workload_protocol: {
      source: 'GuideLLM 0.8.1', window: { duration_s: 250, requests: 1900 },
      requests: { generated: 2000, completed: 1950, in_flight_at_horizon: 8 }, unmodelled: ['warm-up primer'],
    },
  },
};

async function sweep() {
  const result = await buildScorecard({ gatewayUrl: 'http://gateway', channel: 'dev', sources: ['redhat'], datasetRetryDelayMs: 0 });
  return result.points.filter(point => point.simulator === 'blis');
}

beforeEach(() => { rows.length = 0; posted.length = 0; });
afterEach(() => vi.unstubAllGlobals());

describe('the sweep simulates the measured protocol', () => {
  it('posts the preset with the recorded window instead of ten requests per slot', async () => {
    rows.push(measured({}));
    gateway(() => answered);

    await sweep();

    expect(posted).toHaveLength(1);
    const body = posted[0].body;
    expect(body.workload_protocol).toEqual({
      name: 'guidellm-concurrent', duration_seconds: 250, ramp_up_seconds: 35, warmup_seconds: 0,
    });
    expect(body).not.toHaveProperty('requests_per_load_unit');
    expect(body).toMatchObject({ batch_size: 8, isl: 1024, osl: 128, tp_size: 8 });
  });

  it('puts the substitutions and what the gateway reports on the point', async () => {
    rows.push(measured({}));
    gateway(() => answered);

    const [point] = await sweep();

    expect(point.status).toBe('supported');
    expect(point.protocol?.preset).toBe('guidellm-concurrent');
    expect(point.protocol?.substitutions.map(entry => entry.field).sort())
      .toEqual(['duration_seconds', 'lengths', 'ramp_up_seconds', 'warmup_seconds']);
    expect(point.protocol?.substitutions.find(entry => entry.field === 'lengths')?.simulated)
      .toBe('constant at the nominal values (1024 input, 128 output tokens)');
    expect(posted[0].body).toMatchObject({ isl: 1024, osl: 128 });
    expect(point.protocol?.reported).toMatchObject({ windowRequests: 1900, inFlightAtEnd: 8, unmodelled: ['warm-up primer'] });
  });

  it('takes each level\'s window from that level\'s rows', async () => {
    rows.push(measured({ concurrency: 8, successful_requests: 2000 }), measured({ concurrency: 16, successful_requests: 4800 }));
    gateway(() => answered);

    await sweep();

    const byConcurrency = Object.fromEntries(posted.map(({ body }) => [body.batch_size, body.workload_protocol.duration_seconds]));
    expect(byConcurrency).toEqual({ 8: 250, 16: 600 });
  });

  it('sends a run with no recorded window with the previous request count and names the gap', async () => {
    rows.push(measured({ successful_requests: null, 'measured rps': null }));
    gateway(() => answered);

    const [point] = await sweep();

    expect(posted[0].body).not.toHaveProperty('workload_protocol');
    expect(posted[0].body.requests_per_load_unit).toBeGreaterThan(0);
    expect(point.status).toBe('supported');
    expect(point.protocol?.preset).toBeNull();
    expect(point.protocol?.substitutions.map(entry => entry.field)).toContain('duration_seconds');
  });

  it('still protocol-simulates the other levels of that run', async () => {
    rows.push(
      measured({ concurrency: 8, successful_requests: null, 'measured rps': null }),
      measured({ concurrency: 16, successful_requests: 4800 }),
    );
    gateway(() => answered);

    await sweep();

    const byConcurrency = Object.fromEntries(posted.map(({ body }) => [body.batch_size, 'workload_protocol' in body]));
    expect(byConcurrency).toEqual({ 8: false, 16: true });
  });

  it('keeps what it asked for on a point the gateway answers 422', async () => {
    rows.push(measured({}));
    gateway(() => ({ status: 422, json: { detail: 'the gateway\'s reason' } }));

    const [point] = await sweep();

    expect(point.status).toBe('unsupported');
    expect(point.predicted).toBeNull();
    // the protocol and window it asked for are computed here, not echoed by the gateway
    expect(point.protocol).toMatchObject({ preset: 'guidellm-concurrent', durationSeconds: 250, rampUpSeconds: 35 });
  });
});
