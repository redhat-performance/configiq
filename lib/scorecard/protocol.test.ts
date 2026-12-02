import { describe, expect, it } from 'vitest';
import type { DatasetConfiguration, DatasetRow } from '../validation/benchmark-types';
import { inferredWindow, planProtocol } from './protocol';

function configuration(overrides: Partial<DatasetConfiguration> = {}): DatasetConfiguration {
  return { guidellm_version: '0.8.1', turns: null, ...overrides } as DatasetConfiguration;
}

/** A measured row: `successful_requests / measured rps` is the window the record implies. */
function row(successful: number | null, rate: number | null): DatasetRow {
  return { concurrency: 8, successful_requests: successful, 'measured rps': rate };
}

const redhat = (levelRows: DatasetRow[], values = configuration(), concurrency = 8) => planProtocol({
  source: 'redhat', servingMode: 'agg', concurrency, isl: 1024, osl: 128, values, levelRows,
});

function substitution(plan: ReturnType<typeof redhat>, field: string) {
  return plan.protocol.substitutions.find(entry => entry.field === field);
}

describe('inferredWindow', () => {
  it('is successful requests over the measured rate', () => {
    expect(inferredWindow([row(2500, 10)])?.seconds).toBe(250);
  });

  it('is the median over the rows of a level, and ignores a row that states no rate', () => {
    const window = inferredWindow([row(1000, 10), row(3000, 10), row(2000, 10), row(5, null), row(null, 4)]);

    expect(window).toEqual({ seconds: 200, rows: 3 });
  });

  it('is absent when no row states both figures', () => {
    expect(inferredWindow([row(null, 10), row(100, 0), row(0, 5)])).toBeNull();
  });
});

describe('planProtocol for a GuideLLM run', () => {
  it('asks for the concurrent preset with the window the record implies', () => {
    const plan = redhat([row(2000, 8)]);

    expect(plan.body).toMatchObject({ name: 'guidellm-concurrent', duration_seconds: 250 });
    expect(plan.protocol.durationSeconds).toBe(250);
  });

  it('names every value it fills in without a record', () => {
    const plan = redhat([row(2000, 8)]);

    expect(plan.protocol.substitutions.map(entry => entry.field).sort())
      .toEqual(['duration_seconds', 'lengths', 'ramp_up_seconds', 'warmup_seconds']);
    for (const entry of plan.protocol.substitutions) {
      expect(entry.recorded).toBeNull();
      expect(entry.basis.length).toBeGreaterThan(0);
    }
    expect(substitution(plan, 'duration_seconds')?.basis).toMatch(/successful_requests \/ measured rps/);
  });

  it('names that it simulates constant lengths, since the run\'s distribution is not recorded', () => {
    const plan = redhat([row(2000, 8)]);

    expect(substitution(plan, 'lengths')).toMatchObject({
      recorded: null,
      simulated: 'constant at the nominal values (1024 input, 128 output tokens)',
    });
    expect(substitution(plan, 'lengths')?.basis).toMatch(/length distribution is not recorded/);
    // the fallback keeps the same constant lengths and says so as well
    expect(substitution(redhat([row(null, null)]), 'lengths')).toBeDefined();
  });

  it('ramps up the users from the GuideLLM release that forge ramps, and not before', () => {
    expect(redhat([row(2000, 8)], configuration({ guidellm_version: '0.8.1' })).body?.ramp_up_seconds).toBe(35);
    expect(redhat([row(2000, 8)], configuration({ guidellm_version: '0.7.4' })).body?.ramp_up_seconds).toBe(35);
    expect(redhat([row(2000, 8)], configuration({ guidellm_version: '0.6.0' })).body?.ramp_up_seconds).toBe(0);
  });

  it('does not guess a ramp-up when the record names no client release, and says so', () => {
    const plan = redhat([row(2000, 8)], configuration({ guidellm_version: null }));

    expect(plan.body?.ramp_up_seconds).toBe(0);
    expect(substitution(plan, 'ramp_up_seconds')?.basis).toMatch(/no client release/);
    expect(substitution(plan, 'client')?.recorded).toBe('GuideLLM release not recorded');
  });

  it('names a client release the preset does not model', () => {
    const modelled = redhat([row(2000, 8)]);
    const other = redhat([row(2000, 8)], configuration({ guidellm_version: '0.6.0' }));

    expect(substitution(modelled, 'client')).toBeUndefined();
    expect(substitution(other, 'client')).toMatchObject({ recorded: 'GuideLLM 0.6.0' });
  });

  it('keeps the previous request count for a run with no window, and names the missing field', () => {
    const plan = redhat([row(null, null)]);

    expect(plan.body).toBeNull();
    expect(plan.protocol.preset).toBeNull();
    expect(substitution(plan, 'duration_seconds')).toMatchObject({
      recorded: null,
      simulated: 'ten requests per concurrency slot, all starting together',
    });
    expect(substitution(plan, 'duration_seconds')?.basis).toMatch(/no request rate recorded.*no window can be inferred/);
  });

  it('names a multi-turn run as simulated with independent requests', () => {
    const plan = redhat([row(2000, 8)], configuration({ turns: '4' }));

    expect(substitution(plan, 'turns')).toMatchObject({ recorded: 4, simulated: 1 });
    expect(substitution(redhat([row(2000, 8)]), 'turns')).toBeUndefined();
  });

  it.each([60, 275, 450.5, 610])('never shortens the run when the recorded window grows (%s s)', seconds => {
    const shorter = redhat([row(seconds * 8, 8)]).body?.duration_seconds ?? 0;
    const longer = redhat([row(seconds * 16, 8)]).body?.duration_seconds ?? 0;

    expect(longer).toBeGreaterThanOrEqual(shorter);
    expect(longer).toBeCloseTo(2 * shorter, 2);
  });

  it('reads the window of the level it is asked about, from that level only', () => {
    const shortRun = [row(1000, 10)];
    const longRun = [row(6000, 10)];

    expect(redhat(shortRun).body?.duration_seconds).toBe(100);
    expect(redhat(longRun).body?.duration_seconds).toBe(600);
  });
});

describe('planProtocol for an InferenceX run', () => {
  const plan = (concurrency: number) => planProtocol({
    source: 'inferencex', servingMode: 'agg', concurrency, isl: 8192, osl: 1024, values: configuration(), levelRows: [],
  });

  it('asks for the serving preset with ten prompts per slot and names that count', () => {
    expect(plan(64).body).toEqual({ name: 'inferencex-serving', num_requests: 640 });
    expect(plan(64).protocol.substitutions).toEqual([
      expect.objectContaining({ field: 'num_requests', recorded: null, simulated: 640 }),
    ]);
  });

  it('sets no field the preset fixes', () => {
    expect(Object.keys(plan(8).body ?? {}).sort()).toEqual(['name', 'num_requests']);
  });
});

describe('planProtocol for a disaggregated run', () => {
  it('asks for no protocol and names the fixed request count that stands in', () => {
    const plan = planProtocol({
      source: 'inferencex', servingMode: 'disagg', concurrency: 8, isl: 8192, osl: 1024, values: configuration(), levelRows: [],
    });

    expect(plan.body).toBeNull();
    expect(plan.protocol.preset).toBeNull();
    expect(plan.protocol.substitutions[0]).toMatchObject({ field: 'protocol', recorded: 'inferencex-serving' });
  });
});
