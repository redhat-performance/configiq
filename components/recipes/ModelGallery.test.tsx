// @vitest-environment happy-dom
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { bareCard } from '@/lib/recipes/format';

import { ModelGallery, ModelHeading } from './ModelGallery';

const card = {
  id: 'glm', name: 'GLM-5.3', family: 'GLM', hub: 'zai-org/GLM-5.3', recipes: 2, runs: 1,
  precision: ['fp8'], hardware: ['H200'],
};

describe('the model gallery', () => {
  it('counts recipes and runs, in the singular where it should', () => {
    const html = renderToStaticMarkup(<ModelGallery cards={[card, { ...card, id: 'b', recipes: 1, runs: 0 }]} disabled={false} onSelect={() => {}} />);

    expect(html).toContain('2 recipes · 1 benchmark run');
    expect(html).toContain('1 recipe · No benchmarks yet');
    expect(html).toContain('H200');
    expect(html).toContain('fp8');
  });

  it('links a model card only for a well-formed repository', () => {
    expect(renderToStaticMarkup(<ModelHeading model={card} />)).toContain('https://huggingface.co/zai-org/GLM-5.3');
    expect(renderToStaticMarkup(<ModelHeading model={{ ...card, hub: 'https://evil.example/x' }} />)).not.toContain('<a ');
    expect(renderToStaticMarkup(<ModelHeading model={bareCard('x')} />)).not.toContain('<a ');
  });

  it('cannot start a search until hardware is chosen', () => {
    const html = renderToStaticMarkup(<ModelGallery cards={[card]} disabled onSelect={() => {}} />);
    expect(html).toMatch(/<button[^>]*disabled[^>]*aria-label="View recipes for GLM-5.3"|aria-label="View recipes for GLM-5.3"[^>]*disabled/);
  });
});
