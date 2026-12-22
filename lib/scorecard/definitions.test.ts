import { describe, expect, it } from 'vitest';
import { predictedTpotMs } from './definitions';

const medians = { ttftMs: 1000, requestLatencyMs: 10_000 };

describe('predictedTpotMs', () => {
  it('counts the first token for a Red Hat row: latency over output length', () => {
    expect(predictedTpotMs('redhat', medians, 100)).toBe(100);
  });

  it('leaves the first token out for an InferenceX row', () => {
    expect(predictedTpotMs('inferencex', medians, 101)).toBe(90);
  });

  it('puts the same medians in two definitions that differ by the TTFT share', () => {
    const redhat = predictedTpotMs('redhat', medians, 1001)!;
    const inferencex = predictedTpotMs('inferencex', medians, 1001)!;
    expect(redhat).toBeCloseTo(9.99, 2);
    expect(inferencex).toBeCloseTo(9.0, 2);
  });

  it('gives no TPOT where the definition has no denominator', () => {
    expect(predictedTpotMs('inferencex', medians, 1)).toBeNull();
    expect(predictedTpotMs('redhat', medians, 0)).toBeNull();
  });

  it('gives no TPOT from medians that cannot be a latency', () => {
    expect(predictedTpotMs('inferencex', { ttftMs: 20_000, requestLatencyMs: 10_000 }, 100)).toBeNull();
    expect(predictedTpotMs('redhat', { ttftMs: 1, requestLatencyMs: Number.NaN }, 100)).toBeNull();
  });
});
