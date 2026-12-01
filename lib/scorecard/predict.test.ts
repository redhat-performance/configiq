import { afterEach, describe, expect, it, vi } from 'vitest';
import { predictPoint } from './predict';

const options = { timeoutSeconds: 5, expectedSimulator: 'blis' };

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
      ttft: 200, tpot: 30, ttft_p50: 120, tpot_p50: 28,
      request_latency: 4000, tokens_per_second: 900,
    });

    const outcome = await predictPoint('http://gateway', {}, options);

    expect(outcome.status).toBe('supported');
    expect(outcome.prediction?.ttftMs).toBe(120);
    expect(outcome.prediction?.tpotMs).toBe(28);
    expect(outcome.prediction?.statistic).toBe('median');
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

    expect(outcome.prediction?.ttftMs).toBe(200);
    expect(outcome.prediction?.tpotMs).toBe(30);
    expect(outcome.prediction?.statistic).toBe('mean (no median reported)');
  });

  it('needs a finite value of one statistic or the other', async () => {
    stubGateway({ simulator: 'blis', ttft: 200, tpot: Number.NaN, ttft_p50: 120 });

    expect((await predictPoint('http://gateway', {}, options)).status).toBe('inconclusive');
  });

  it('still reports a capability rejection as unsupported', async () => {
    stubGateway({ detail: 'no such model' }, 422);

    expect((await predictPoint('http://gateway', {}, options)).status).toBe('unsupported');
  });
});
