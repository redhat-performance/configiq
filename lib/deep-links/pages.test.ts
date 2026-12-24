import { describe, expect, it } from 'vitest';
import { FABRIC_NONE } from './common';
import {
  gpuExplorerLink,
  hybridSavingsLink,
  kvCacheLink,
  recipesLink,
  recommendLink,
  scorecardLink,
  validationCompareLink,
  type KvCacheLinkValues,
  type RecommendLinkValues,
  type ScorecardLinkValues,
} from './pages';
import { catalogParams } from '@/lib/recipes/catalog';
import {
  SCORECARD_METRICS,
  SCORECARD_RELEASE_MATCH,
  SCORECARD_SOURCE_FILTERS,
  SCORECARD_STATISTICS,
} from '@/lib/scorecard/types';

function query(url: string): string {
  return url.slice(url.indexOf('?'));
}

describe('page link contracts', () => {
  it('parses the fields a page owns', () => {
    const parsed = recommendLink.parse(
      '?v=1&model=Qwen%2FQwen3-32B&system=h200_sxm&goal=capacity&concurrency=32&simulator=blis&backend=vllm',
    );

    expect(parsed.values).toEqual({
      model: 'Qwen/Qwen3-32B',
      system: 'h200_sxm',
      goal: 'capacity',
      concurrency: 32,
      simulator: 'blis',
      backend: 'vllm',
    });
    expect(parsed.warnings).toEqual([]);
  });

  it('reports unknown parameters instead of forwarding them', () => {
    const parsed = gpuExplorerLink.parse('?preset=performance&autorun=1');

    expect(parsed.values).toEqual({ preset: 'performance' });
    expect(parsed.warnings).toEqual(['Ignored unknown parameter "autorun".']);
  });

  it('drops an invalid value and keeps the rest of the link', () => {
    const parsed = validationCompareLink.parse(
      '?model=meta-llama%2FLlama-3.1-70B-Instruct&isl=not-a-number&tp=8',
    );

    expect(parsed.values).toEqual({ model: 'meta-llama/Llama-3.1-70B-Instruct', tp: 8 });
    expect(parsed.warnings).toEqual(['Ignored "isl": the value was not valid.']);
  });

  it('rejects values outside the field range', () => {
    expect(recommendLink.parse('?concurrency=0').values).toEqual({});
    expect(recommendLink.parse('?goal=turbo').values).toEqual({});
    expect(recommendLink.parse('?model=https%3A%2F%2Fevil.test').values).toEqual({});
  });

  it('keeps a link readable by omitting defaults', () => {
    const values: RecommendLinkValues = {
      model: 'Qwen/Qwen3-32B',
      goal: 'demand',
      isl: 2048,
      osl: 4096,
      simulator: 'blis',
    };

    expect(recommendLink.omitDefaults(values, { goal: 'demand', isl: 2048 })).toEqual({
      model: 'Qwen/Qwen3-32B',
      osl: 4096,
      simulator: 'blis',
    });
  });

  it('round-trips a built link', () => {
    const values: RecommendLinkValues = {
      model: 'Qwen/Qwen3-32B',
      system: 'h200_sxm',
      goal: 'latency',
      ttft: 800,
      tpot: 25,
      backend: 'vllm',
      backendVersion: '0.9.0',
      simulator: 'blis',
    };

    expect(recommendLink.parse(query(recommendLink.build(values)))).toEqual({
      values,
      warnings: [],
    });
  });

  it('carries provenance on pages that offer a simulator choice', () => {
    const built = hybridSavingsLink.build({
      model: 'Qwen/Qwen3-32B',
      simulator: 'aisim',
      backend: 'vllm',
      backendVersion: '0.9.0',
    });
    const params = new URLSearchParams(query(built));

    expect(params.get('v')).toBe('1');
    expect(params.get('simulator')).toBe('aisim');
    expect(params.get('backend')).toBe('vllm');
    expect(params.get('backendVersion')).toBe('0.9.0');
  });

  it('reads a simulator id from before the rename as the current one', () => {
    const parsed = recommendLink.parse(
      '?v=1&model=Qwen%2FQwen3-32B&simulator=aisimulate&backend=vllm',
    )

    expect(parsed.values.simulator).toBe('aisim');
    expect(parsed.warnings).toEqual([]);
  });

  it('never puts a simulator in a KV cache link', () => {
    // The calculator has no simulator choice, so a simulator parameter would
    // imply a choice the page does not offer.
    const built = kvCacheLink.build({
      model: 'Qwen/Qwen3-32B',
      system: 'h200_sxm',
      backend: 'vllm',
    });
    const params = new URLSearchParams(query(built));

    expect(params.has('simulator')).toBe(false);
    expect(params.get('backend')).toBe('vllm');
  });

  it('round-trips the recommend fields it now owns', () => {
    const values: RecommendLinkValues = {
      model: 'Qwen/Qwen3-32B',
      system: 'h200_sxm',
      goal: 'latency',
      concurrency: 32,
      prefillMaxSeqLen: 8192,
      decodeMaxSeqLen: 4096,
      fabric: 'ib-400g',
      simulator: 'blis',
      backend: 'vllm',
    };

    expect(recommendLink.parse(query(recommendLink.build(values)))).toEqual({
      values,
      warnings: [],
    });
  });

  it('carries an explicit "no fabric" choice instead of dropping it', () => {
    // The page's None option is an empty string, which `build` would omit, and
    // an omitted field means "use the recipient's default" — a different view.
    const built = recommendLink.build({ fabric: FABRIC_NONE });
    const params = new URLSearchParams(query(built));

    expect(params.get('fabric')).toBe('none');
    expect(recommendLink.parse(query(built)).values).toEqual({ fabric: FABRIC_NONE });
  });

  it('accepts a fractional latency target the form can produce', () => {
    // The TTFT and E2E latency inputs accept decimals and the request contract
    // takes floats; an integer-only link field would reject the sender's view.
    const values: RecommendLinkValues = {
      goal: 'latency',
      ttft: 1.4,
      e2eLatency: 12.5,
    };

    expect(recommendLink.parse(query(recommendLink.build(values)))).toEqual({
      values,
      warnings: [],
    });
    expect(hybridSavingsLink.parse('?ttft=0.5').values).toEqual({ ttft: 0.5 });
  });

  it('drops a fraction kind the request contract does not accept', () => {
    const parsed = kvCacheLink.parse('?memFractionKind=bogus&memFractionValue=0.5');

    expect(parsed.values).toEqual({ memFractionValue: 0.5 });
    expect(parsed.warnings).toEqual(['Ignored "memFractionKind": the value was not valid.']);
  });

  it('round-trips the recommend serving mode with its pool limits and fabric', () => {
    const values: RecommendLinkValues = {
      model: 'Qwen/Qwen3-32B',
      servingMode: 'disagg',
      prefillMaxSeqLen: 8192,
      decodeMaxSeqLen: 4096,
      fabric: 'ib-400g',
    };

    // The mode is declared before the fields that only exist in a
    // disaggregated view, so applying the link settles it before they apply.
    expect(recommendLink.parse(query(recommendLink.build(values)))).toEqual({
      values,
      warnings: [],
    });
  });

  it('round-trips both pool parallelism sets for the KV cache calculator', () => {
    const values: KvCacheLinkValues = {
      model: 'Qwen/Qwen3-32B',
      servingMode: 'disagg',
      prefillTp: 2,
      prefillPp: 1,
      prefillMoeTp: 2,
      prefillMoeEp: 2,
      decodeTp: 4,
      decodePp: 2,
      decodeMoeTp: 4,
      decodeMoeEp: 4,
    };

    expect(kvCacheLink.parse(query(kvCacheLink.build(values)))).toEqual({
      values,
      warnings: [],
    });
  });

  it('identifies a measured row by its configuration key', () => {
    const built = validationCompareLink.build({ configurationKey: 'fp16-tp4' });
    const params = new URLSearchParams(query(built));

    expect(params.get('configurationKey')).toBe('fp16-tp4');
    expect(validationCompareLink.parse(query(built)).values).toEqual({
      configurationKey: 'fp16-tp4',
    });
  });

  it('declares no results, so a link cannot carry an answer', () => {
    for (const link of [recommendLink, kvCacheLink, gpuExplorerLink, hybridSavingsLink, validationCompareLink]) {
      expect(Object.keys(link.fields)).not.toContain('result');
      expect(Object.keys(link.fields)).not.toContain('gpus');
    }
  });
});

describe('recipes link', () => {
  it('carries the catalog filters exactly as the catalog request writes them', () => {
    const values = { model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' };
    const built = recipesLink.build(values);

    expect(built.startsWith('/recipes?')).toBe(true);
    expect(recipesLink.parse(query(built)).values).toEqual(values);
    expect(Object.fromEntries(catalogParams(values).entries())).toEqual(values);
  });

  it('reads a partial view and reports what it does not know', () => {
    const parsed = recipesLink.parse('?model=chat&entry=chat-h200-tp8');

    expect(parsed.values).toEqual({ model: 'chat' });
    expect(parsed.warnings).toEqual(['Ignored unknown parameter "entry".']);
  });
});

describe('scorecard link', () => {
  it('reads every value each selector can produce', () => {
    for (const metric of SCORECARD_METRICS) {
      expect(scorecardLink.parse(`?metric=${metric}`).values).toEqual({ metric });
    }
    for (const statistic of SCORECARD_STATISTICS) {
      expect(scorecardLink.parse(`?statistic=${statistic}`).values).toEqual({ statistic });
    }
    for (const releaseMatch of SCORECARD_RELEASE_MATCH) {
      expect(scorecardLink.parse(`?releaseMatch=${releaseMatch}`).values).toEqual({ releaseMatch });
    }
    for (const source of SCORECARD_SOURCE_FILTERS) {
      expect(scorecardLink.parse(`?source=${source}`).values).toEqual({ source });
    }
  });

  it('trims the free-text filters a reader typed', () => {
    expect(
      scorecardLink.parse('?model=%20openai%2Fgpt-oss-120b%20&gpu=%20H200%20&workload=%208192%2F1024%20').values,
    ).toEqual({
      model: 'openai/gpt-oss-120b',
      gpu: 'H200',
      workload: '8192/1024',
    });
  });

  it('drops a filter longer than its field, keeping the rest', () => {
    const parsed = scorecardLink.parse(
      `?model=${'m'.repeat(201)}&gpu=${'g'.repeat(65)}&workload=${'w'.repeat(65)}&pair=aisim%7Cblis`,
    );

    expect(parsed.values).toEqual({ pair: 'aisim|blis' });
    expect(parsed.warnings).toEqual([
      'Ignored "model": the value was not valid.',
      'Ignored "gpu": the value was not valid.',
      'Ignored "workload": the value was not valid.',
    ]);
  });

  it('reports an invalid selector value and applies the others', () => {
    const parsed = scorecardLink.parse('?metric=latency&statistic=mdape&source=mine');

    expect(parsed.values).toEqual({ statistic: 'mdape' });
    expect(parsed.warnings).toEqual([
      'Ignored "metric": the value was not valid.',
      'Ignored "source": the value was not valid.',
    ]);
  });

  it('refuses a format version this build cannot read', () => {
    const parsed = scorecardLink.parse('?v=2&metric=ttft');

    expect(parsed.values).toEqual({});
    expect(parsed.unsupportedVersion).toBe(true);
    expect(parsed.warnings).toEqual([
      'This link uses an unsupported format version "2"; its settings were not applied.',
    ]);
  });

  it('round-trips a fully narrowed view, including the comparison pair', () => {
    const values: ScorecardLinkValues = {
      metric: 'ttft',
      statistic: 'p90',
      releaseMatch: 'matched',
      source: 'inferencex',
      model: 'openai/gpt-oss-120b',
      gpu: 'H200',
      workload: '8192/1024',
      pair: 'aisim|blis',
    };

    const built = scorecardLink.build(values);

    expect(new URLSearchParams(query(built)).get('pair')).toBe('aisim|blis');
    expect(scorecardLink.parse(query(built))).toEqual({ values, warnings: [] });
  });

  it('omits the page defaults so a shared link names only what changed', () => {
    expect(
      scorecardLink.omitDefaults(
        {
          metric: 'tpot',
          statistic: 'mdape',
          releaseMatch: 'any',
          source: 'all',
          gpu: 'H200',
        },
        { metric: 'tpot', statistic: 'mdape', releaseMatch: 'any', source: 'all' },
      ),
    ).toEqual({ gpu: 'H200' });
  });
});
