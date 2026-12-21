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
