import { afterEach, describe, expect, it, vi } from 'vitest';
import { predictPoint } from './predict';

const options = { timeoutSeconds: 5, expectedSimulator: 'blis', source: 'redhat' as const, osl: 100 };

function stubGateway(body: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })));
}

afterEach(() => vi.unstubAllGlobals());

describe('predictPoint statistic', () => {
  it('scores the median against a measured median, and says so', async () => {
    stubGateway({
      simulator: 'blis',
      ttft: 200, tpot: 30, ttft_p50: 120, request_latency_p50: 3000,
      request_latency: 4000, tokens_per_second: 900,
    });

    const outcome = await predictPoint('http://gateway', {}, options);

    expect(outcome.status).toBe('supported');
    expect(outcome.prediction?.ttftMs).toBe(120);
    // Red Hat's TPOT counts the first token: latency over output length.
    expect(outcome.prediction?.tpotMs).toBe(30);
    expect(outcome.prediction?.statistic).toBe('median');
  });

  it('puts the TPOT in the definition of the source compared with', async () => {
    stubGateway({ simulator: 'blis', ttft: 200, tpot: 30, ttft_p50: 1000, request_latency_p50: 10_000 });

    const redhat = await predictPoint('http://gateway', {}, { ...options, osl: 101 });
    const inferencex = await predictPoint('http://gateway', {}, { ...options, source: 'inferencex', osl: 101 });

    expect(redhat.prediction?.tpotMs).toBeCloseTo(10_000 / 101, 6);
    expect(inferencex.prediction?.tpotMs).toBe(90);
    expect(redhat.prediction?.ttftMs).toBe(inferencex.prediction?.ttftMs);
  });

  it('scores the mean of a simulator that reports no median, and labels it', async () => {
    stubGateway({ simulator: 'aisim', ttft: 200, tpot: 30, ttft_p50: null, tpot_p50: null });

    const outcome = await predictPoint('http://gateway', {}, { ...options, expectedSimulator: 'aisim' });

    expect(outcome.status).toBe('supported');
    expect(outcome.prediction?.ttftMs).toBe(200);
    expect(outcome.prediction?.tpotMs).toBe(30);
    expect(outcome.prediction?.statistic).toBe('mean (no median reported)');
  });

  it('does not pair a median TTFT with a mean TPOT', async () => {
    stubGateway({ simulator: 'blis', ttft: 200, tpot: 30, ttft_p50: 120 });

    const outcome = await predictPoint('http://gateway', {}, options);

    // No median latency, so no median TPOT: the point is scored on means, whole.
    expect(outcome.prediction?.ttftMs).toBe(200);
    expect(outcome.prediction?.tpotMs).toBe(30);
    expect(outcome.prediction?.statistic).toBe('mean (no median reported)');
  });

  it('falls back to the mean where the output length gives no TPOT', async () => {
    stubGateway({ simulator: 'blis', ttft: 200, tpot: 30, ttft_p50: 120, request_latency_p50: 3000 });

    const outcome = await predictPoint('http://gateway', {}, { ...options, source: 'inferencex', osl: 1 });

    expect(outcome.prediction?.statistic).toBe('mean (no median reported)');
    expect(outcome.prediction?.tpotMs).toBe(30);
  });

  it('needs a finite value of one statistic or the other', async () => {
    stubGateway({ simulator: 'blis', ttft: 200, tpot: null });

    expect((await predictPoint('http://gateway', {}, options)).status).toBe('inconclusive');
  });

  it('still reports a capability rejection as unsupported', async () => {
    stubGateway({ detail: 'no such model' }, 422);

    expect((await predictPoint('http://gateway', {}, options)).status).toBe('unsupported');
  });
});
