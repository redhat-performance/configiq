import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import RecipeCard from './RecipeCard';
import type { RecipeResult } from './src/recipe-types';

// The dashboard supplies PatternFly and its CSS. Keep the server-rendered
// assertions focused on labels, links and action gating.
vi.mock('@patternfly/react-core', () => {
  const box = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
  function Button({ children, href }: React.PropsWithChildren<{ href?: string }>) {
    return href ? <a href={href}>{children}</a> : <button>{children}</button>;
  }
  return {
    Button, Accordion: box, AccordionContent: box, AccordionItem: box, AccordionToggle: box,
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
