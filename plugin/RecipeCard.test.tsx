import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import RecipeCard from './RecipeCard';
import type { RecipeResult } from './src/recipe-types';

// The dashboard supplies PatternFly and its CSS. Keep the server-rendered
// assertions focused on labels, links and action gating.
vi.mock('@patternfly/react-core', () => {
  const box = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
  function Button({ children, href, isDisabled }: React.PropsWithChildren<{ href?: string; isDisabled?: boolean }>) {
    return href ? <a href={href}>{children}</a> : <button disabled={isDisabled}>{children}</button>;
  }
  return {
    Button, Alert: box, Accordion: box, AccordionContent: box, AccordionItem: box, AccordionToggle: box,
    Card: box, CardBody: box, CardTitle: box, Label: box,
  };
});

const recipe: RecipeResult = {
  entryId: 'one', recipe: 'h200-chat', model: 'chat', checkpoint: 'org/chat',
  platform: 'rhoai 3.6', scope: 'single-node', maturity: 'validated',
  decision: 'indeterminate', suggested: false, deployable: false,
  reasons: [{ role: 'worker', code: 'missing_binding', message: 'Missing mapping.' }],
  configuration: 'tp: 8', servingArgs: '', notes: '', benchmarks: [],
};
it('only offers verified source YAML and disables deployment for newer targets', () => {
  const newer = { ...recipe, newer: true, suggested: true, deployable: true, decision: 'compatible' as const };
  const yaml = 'kind: LLMInferenceService\nmetadata:\n  name: chat\n';
  const html = renderToStaticMarkup(<RecipeCard recipe={{ ...newer, sourceManifest: yaml }} onReview={() => {}} />);
  expect(html).toContain('requires a newer version');
  expect(html).toContain('disabled="">Quick deploy');
  expect(html).toContain(`data:application/yaml;charset=utf-8,${encodeURIComponent(yaml)}`);
  expect(renderToStaticMarkup(<RecipeCard recipe={newer} onReview={() => {}} />)).not.toContain('Download YAML');
});
it('shows the platform once unless the benchmark used a different one', () => {
  const render = (tested: string) => renderToStaticMarkup(<RecipeCard recipe={{
    ...recipe, benchmarks: [{ tested, run: 'a', hardware: 'nvidia-h200-x8', attribution: 'same-platform',
      concurrency: 64, throughput: 10, ttft: null, itl: null }],
  }} onReview={() => {}} />);
  const html = render('RHOAI 3.6');
  expect(html.match(/rhoai 3\.6/gi)).toHaveLength(1);
  expect(html).toContain('8 × H200 · Reference concurrency: 64');
  expect(render('rhoai 3.5')).toContain('Tested on RHOAI 3.5');
});

it('labels each run by its own workload and leaves unknown context unspecified', () => {
  const base = { hardware: 'h200', attribution: 'same-platform', concurrency: 4, throughput: 4, ttft: null, itl: null };
  const html = renderToStaticMarkup(<RecipeCard recipe={{ ...recipe, benchmarks: [
    { ...base, run: 'a', harness: 'guidellm', profile: 'IP-8k/1k' },
    { ...base, run: 'b', harness: 'aiperf', profile: 'aiperf-agentx-128k' },
    { ...base, run: 'c', harness: 'aiperf', profile: 'aiperf-agentx-1m' },
    { ...base, run: 'd', harness: 'aiperf', profile: null },
  ] }} onReview={() => {}} />);
  expect(html).toContain('GuideLLM 8k/1k');
  expect(html).toContain('AIPerf Agentx - 128k Context');
  expect(html).toContain('AIPerf Agentx - 1M Context');
  expect(html).toContain('>AIPerf</button>');
});
it('explains an unavailable recipe and offers sizing but not deployment', () => {
  const html = renderToStaticMarkup(<RecipeCard recipe={recipe} customize="/configiq/recommend?model=org%2Fchat" onReview={() => {}} />);
  expect(html).toContain('Missing mapping.');
  expect(html).toContain('h200-chat');
  expect(html).toContain('Customize');
  expect(html).not.toContain('Quick deploy');
});
it('offers review for an eligible recipe and never invents a sizing link', () => {
  const html = renderToStaticMarkup(<RecipeCard recipe={{ ...recipe, suggested: true, deployable: true, decision: 'compatible', reasons: [] }} onReview={() => {}} />);
  expect(html).toContain('Quick deploy');
  expect(html).not.toContain('href=');
});

it('links pinned Playbooks evidence, suppresses traversal and keeps smoke data out of graphs', () => {
  const sha = 'a'.repeat(40);
  const metrics = { throughput: 10, ttft: null, itl: 1 };
  const html = renderToStaticMarkup(<RecipeCard recipe={{
    ...recipe, sourceSha: sha, path: 'models/../private',
    benchmarks: [{
      ...metrics, run: 'one', hardware: 'h200', attribution: 'other-platform; configuration: unproven',
      completeness: 'smoke', path: 'models/chat/result.json', concurrency: 4,
      sweep: [1, 2, 4].map(concurrency => ({ concurrency, ...metrics })),
    }],
  }} onReview={() => {}} />);
  expect(html).toContain(`https://github.com/openshift-psap/inference-playbooks/blob/${sha}/models/chat/result.json`);
  expect(html).not.toContain('private');
  expect(html).toContain('Tested on a different platform');
  expect(html).toContain('Measurements by concurrency');
  expect(html).not.toContain('<svg');
});
