import { describe, expect, it } from 'vitest';

import {
  bareCard, benchmarkLabel, classLabel, graphable, huggingFaceUrl, manifestFileName, platformLabel, playbooksUrl,
  runHardware, runQualifiers, searchModels, searchTarget, sortedSweep, testedElsewhere,
} from './format';

const sha = 'a'.repeat(40);

describe('links to Playbooks', () => {
  it('names the file at the revision the catalog was built from', () => {
    expect(playbooksUrl(sha, 'models/glm/recipes/x/recipe.yaml'))
      .toBe(`https://github.com/openshift-psap/inference-playbooks/blob/${sha}/models/glm/recipes/x/recipe.yaml`);
  });

  it('refuses anything that is not a full revision or leaves the models tree', () => {
    for (const bad of [
      [null, 'models/a'], [undefined, 'models/a'], ['abc123', 'models/a'], ['A'.repeat(40), 'models/a'],
      [sha, null], [sha, ''], [sha, 'other/a'], [sha, 'models/../private'], [sha, 'models/./a'],
      [sha, 'models//a'], [sha, 'models/a b'], [sha, '/models/a'],
    ] as const) {
      expect(playbooksUrl(bad[0], bad[1])).toBeNull();
    }
  });
});

describe('model links', () => {
  it('links the Hub only for a well-formed repository id', () => {
    expect(huggingFaceUrl('zai-org/GLM-5.3-Flash')).toBe('https://huggingface.co/zai-org/GLM-5.3-Flash');
    for (const bad of [null, '', 'no-slash', 'a/b/c', 'https://evil.example/x', 'a/../b', ' a/b']) {
      expect(huggingFaceUrl(bad)).toBeNull();
    }
  });
});

describe('benchmarks', () => {
  const run = (over: object) => ({ run: 'r', harness: 'x', profile: null, ...over }) as Parameters<typeof benchmarkLabel>[0];

  it('labels a run by its own workload and leaves unknown context unspecified', () => {
    expect(benchmarkLabel(run({ harness: 'guidellm', profile: 'IP-8k/1k' }))).toBe('GuideLLM 8k/1k');
    expect(benchmarkLabel(run({ harness: 'guidellm', profile: 'other' }))).toBe('GuideLLM');
    expect(benchmarkLabel(run({ harness: 'aiperf', profile: 'aiperf-agentx-128k' }))).toBe('AIPerf Agentx - 128k context');
    expect(benchmarkLabel(run({ harness: 'aiperf', profile: 'aiperf-agentx-1m' }))).toBe('AIPerf Agentx - 1M context');
    expect(benchmarkLabel(run({ harness: 'aiperf', profile: null }))).toBe('AIPerf');
    expect(benchmarkLabel(run({ harness: 'Unknown harness', run: 'abc' }))).toBe('Unknown harness');
    expect(benchmarkLabel(run({ harness: '', run: 'abc' }))).toBe('abc');
  });

  it('names the hardware as the reader counts it', () => {
    expect(runHardware('nvidia-h200-x8')).toBe('8 × H200');
    expect(runHardware('h200')).toBe('H200');
  });

  it('mentions the platform only when the run used another', () => {
    expect(testedElsewhere({ tested: 'rhoai 3.6' }, 'rhoai 3.6')).toBeNull();
    expect(testedElsewhere({ tested: 'RHOAI 3.6' }, 'rhoai 3.6')).toBeNull();
    expect(testedElsewhere({ tested: 'rhoai 3.5' }, 'rhoai 3.6')).toBe('RHOAI 3.5');
    expect(testedElsewhere({ tested: '' }, 'rhoai 3.6')).toBeNull();
  });

  it('names a platform the way a reader knows it', () => {
    expect(platformLabel('rhoai 3.5')).toBe('RHOAI 3.5');
    expect(platformLabel('RHOAI 3.6')).toBe('RHOAI 3.6');
    expect(platformLabel('vllm v0.31.0')).toBe('vLLM v0.31.0');
    // A platform the mapping does not know is shown as recorded, not guessed at.
    expect(platformLabel('sglang 0.5')).toBe('sglang 0.5');
    expect(platformLabel('  rhoai  3.5  ')).toBe('RHOAI 3.5');
    expect(platformLabel('')).toBe('');
    // A link can carry a platform id that reaches no mapping entry; it must not
    // reach the properties every object inherits either.
    expect(platformLabel('__proto__ 3.6')).toBe('__proto__ 3.6');
    expect(platformLabel('constructor 3.6')).toBe('constructor 3.6');
  });

  it('qualifies the figures with or without a sweep', () => {
    const base = {
      harness: 'g', profile: null, tested: '', path: null, sweep: [], run: 'r', hardware: 'h',
      throughput: 10, ttft: null, itl: null, concurrency: 4,
    };
    // The case the review caught: reference metrics, no sweep, unproven configuration.
    expect(runQualifiers({ ...base, completeness: 'unknown', attribution: 'other-platform; configuration: unproven' }, false))
      .toEqual(['Tested on a different platform', 'Exact configuration unverified']);
    expect(runQualifiers({ ...base, completeness: 'full-sweep', attribution: 'same-platform; configuration: proven' }, false))
      .toEqual(['Full sweep', 'same-platform; configuration: proven']);
    expect(runQualifiers({ ...base, completeness: 'smoke', attribution: 'other-platform; configuration: unproven' }, true))
      .toEqual(['smoke run', 'Exact configuration unverified']);
  });

  it('graphs only runs that are not smoke runs and have more than two points', () => {
    const points = (n: number) => Array.from({ length: n }, (_, i) => ({ concurrency: i + 1, throughput: 1, ttft: 1, itl: 1, failed: 0 }));
    expect(graphable({ completeness: 'full-sweep', sweep: points(3) })).toBe(true);
    expect(graphable({ completeness: 'full-sweep', sweep: points(2) })).toBe(false);
    expect(graphable({ completeness: 'smoke', sweep: points(5) })).toBe(false);
    expect(sortedSweep({ sweep: [{ ...points(1)[0], concurrency: 8 }, { ...points(1)[0], concurrency: 2 }] }).map(p => p.concurrency))
      .toEqual([2, 8]);
  });
});

describe('choosing hardware and models', () => {
  it('describes a class by its nodes, GPUs and product', () => {
    const c = { name: 'h200-8', product: 'NVIDIA-H200', gpus: 8, nodes: 2 };
    expect(classLabel(c, false)).toBe('2 nodes × 8 H200 GPUs');
    expect(classLabel({ ...c, nodes: 1 }, true)).toBe('1 node × 8 H200 GPUs · h200-8');
  });

  const cards = [
    { ...bareCard('glm-5.3'), name: 'GLM-5.3', family: 'GLM', hub: 'zai-org/GLM-5.3' },
    { ...bareCard('glm-5.3-flash'), name: 'GLM-5.3-Flash', family: 'GLM', hub: 'zai-org/GLM-5.3-Flash' },
    { ...bareCard('kimi-k3'), name: 'Kimi-K3', family: 'Kimi', hub: 'moonshotai/Kimi-K3' },
  ];

  it('searches the id, name, hub id and family', () => {
    expect(searchModels(cards, 'kimi').map(c => c.id)).toEqual(['kimi-k3']);
    expect(searchModels(cards, 'zai-org').map(c => c.id)).toEqual(['glm-5.3', 'glm-5.3-flash']);
    expect(searchModels(cards, 'GLM').length).toBe(2);
    expect(searchModels(cards, '').length).toBe(3);
  });

  it('picks the model a search points at on its own, and no other', () => {
    expect(searchTarget(cards, 'kimi')?.id).toBe('kimi-k3');
    expect(searchTarget(cards, 'glm')).toBeUndefined();
    // An exact name wins over a longer one that contains it.
    expect(searchTarget(cards, 'GLM-5.3')?.id).toBe('glm-5.3');
    expect(searchTarget(cards, 'zai-org/glm-5.3-flash')?.id).toBe('glm-5.3-flash');
  });

  it('does not take a card with no hub id for an exact match of an empty search', () => {
    // A model the options name but no card describes has no hub id.
    const mixed = [bareCard('mystery'), ...cards];

    expect(searchTarget(mixed, '')).toBeUndefined();
    expect(searchTarget(mixed, '   ')).toBeUndefined();
    // One card is still the one the search points at, and a real exact match still wins.
    expect(searchTarget([bareCard('mystery')], '')?.id).toBe('mystery');
    expect(searchTarget(mixed, 'mystery')?.id).toBe('mystery');
    expect(searchTarget(mixed, 'GLM-5.3')?.id).toBe('glm-5.3');
  });

  it('names a downloaded manifest safely', () => {
    expect(manifestFileName({ recipe: 'h200/x8 tp8:mtp3' })).toBe('h200-x8-tp8-mtp3.yaml');
  });
});
