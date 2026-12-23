// @vitest-environment happy-dom
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Recipe } from '@/shared/embed-protocol/recipes';

import { RecipeCard } from './RecipeCard';

const recipe: Recipe = {
  entryId: 'one', newer: false, sourceSha: null, path: null, precision: 'fp8', model: 'chat', recipe: 'h200-chat',
  checkpoint: 'org/chat', platform: 'rhoai 3.6', maturity: 'validated', scope: 'single-node',
  decision: 'indeterminate', suggested: false, deployable: false,
  reasons: [{ role: 'worker', code: 'missing_binding', message: 'Missing mapping.' }],
  configuration: 'tp: 8', servingArgs: '', sourceManifest: null, defaults: null, notes: '', benchmarks: [],
};
const run = {
  profile: null, harness: 'guidellm', completeness: 'full-sweep', tested: 'rhoai 3.6', path: null, sweep: [],
  run: 'a', hardware: 'nvidia-h200-x8', attribution: 'same-platform; configuration: proven',
  throughput: 10, ttft: null, itl: null, concurrency: 64,
};
const point = (concurrency: number) => ({ concurrency, throughput: 10, ttft: 1, itl: 1, failed: 0 });
const html = (over: Partial<Recipe>, props: Partial<React.ComponentProps<typeof RecipeCard>> = {}) =>
  renderToStaticMarkup(<RecipeCard recipe={{ ...recipe, ...over }} {...props} />);

describe('what a recipe offers', () => {
  it('offers Deploy only for a recipe the service says is deployable, when the caller can deploy', () => {
    const eligible = { suggested: true, deployable: true, decision: 'compatible' as const, reasons: [] };

    expect(html(eligible, { onDeploy: () => {} })).toContain('>Deploy<');
    expect(html(eligible)).not.toContain('>Deploy<');
    expect(html({ ...eligible, deployable: false }, { onDeploy: () => {} })).not.toContain('>Deploy<');
    expect(html({ ...eligible, suggested: false }, { onDeploy: () => {} })).not.toContain('>Deploy<');
  });

  it('says why a recipe cannot be used, and offers sizing but never deployment', () => {
    const output = html({}, { customizeHref: '/recommend?v=1&model=org%2Fchat', onDeploy: () => {} });

    expect(output).toContain('Missing mapping.');
    expect(output).toContain('worker: ');
    expect(output).toContain('Customize sizing');
    expect(output).not.toContain('>Deploy<');
  });

  it('never invents a sizing link', () => {
    expect(html({})).not.toContain('Customize sizing');
  });

  it('gives a recipe for a newer release no Deploy at all, only the verified manifest as published', () => {
    const yaml = 'kind: LLMInferenceService\nmetadata:\n  name: chat\n';
    const newer = { newer: true, suggested: true, deployable: true, decision: 'compatible' as const };

    const output = html({ ...newer, sourceManifest: yaml }, { onDeploy: () => {} });
    expect(output).toContain('requires a newer release'.replace('requires a', 'is for a'));
    expect(output).not.toContain('>Deploy<');
    expect(output).not.toMatch(/<button[^>]*disabled[^>]*>[^<]*Deploy/);
    expect(output).toContain(`data:application/yaml;charset=utf-8,${encodeURIComponent(yaml)}`);
    expect(output).toContain('download="h200-chat.yaml"');
    expect(html(newer)).toContain('No verified source manifest is available.');
  });

  it('links pinned evidence, and refuses a path that leaves the models tree', () => {
    const sha = 'a'.repeat(40);
    const good = html({ sourceSha: sha, path: 'models/chat/recipe.yaml' });
    const bad = html({ sourceSha: sha, path: 'models/../private' });

    expect(good).toContain(`https://github.com/openshift-psap/inference-playbooks/blob/${sha}/models/chat/recipe.yaml`);
    expect(bad).not.toContain('inference-playbooks');
    expect(bad).not.toContain('private');
  });
});

describe('benchmarks', () => {
  it('shows the platform once, unless the run used another', () => {
    const same = html({ benchmarks: [run] });
    expect(same.match(/rhoai 3\.6/gi)).toHaveLength(1);
    expect(same).toContain('8 × H200 · Reference concurrency: 64');
    expect(html({ benchmarks: [{ ...run, tested: 'rhoai 3.5' }] })).toContain('Tested on RHOAI 3.5');
  });

  it('labels each run by its own workload and leaves unknown context unspecified', () => {
    const output = html({ benchmarks: [
      { ...run, run: 'a', harness: 'guidellm', profile: 'IP-8k/1k' },
      { ...run, run: 'b', harness: 'aiperf', profile: 'aiperf-agentx-128k' },
      { ...run, run: 'c', harness: 'aiperf', profile: 'aiperf-agentx-1m' },
      { ...run, run: 'd', harness: 'aiperf', profile: null },
    ] });

    expect(output).toContain('GuideLLM 8k/1k');
    expect(output).toContain('AIPerf Agentx - 128k Context');
    expect(output).toContain('AIPerf Agentx - 1M Context');
    expect(output).toContain('>AIPerf</span>');
  });

  it('qualifies a run whether or not it has a sweep', () => {
    // The finding on the draft: reference figures, no sweep, an unproven
    // configuration, and nothing saying so.
    const output = html({ benchmarks: [{ ...run, attribution: 'other-platform; configuration: unproven', sweep: [] }] });

    expect(output).toContain('Exact configuration unverified');
    expect(output).toContain('Tested on a different platform');
    expect(output).not.toContain('Measurements by concurrency');
  });

  it('draws a graph for a real sweep, never for a smoke run or a short one', () => {
    const sweep = [1, 2, 4].map(point);
    // The accordion has an icon of its own, so look for the chart by its name.
    const chart = 'Output tokens/s by concurrency';

    expect(html({ benchmarks: [{ ...run, sweep }] })).toContain(chart);
    expect(html({ benchmarks: [{ ...run, completeness: 'smoke', sweep }] })).not.toContain(chart);
    expect(html({ benchmarks: [{ ...run, sweep: [1, 2].map(point) }] })).not.toContain(chart);
    // The table stays either way.
    expect(html({ benchmarks: [{ ...run, completeness: 'smoke', sweep }] })).toContain('Measurements by concurrency (3)');
  });

  it('says so when a recipe has no published results', () => {
    expect(html({})).toContain('No benchmark results published for this recipe.');
  });
});
