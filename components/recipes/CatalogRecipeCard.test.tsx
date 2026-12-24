// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogRecipe } from '@/lib/recipes/catalog';

import { CatalogRecipeCard } from './CatalogRecipeCard';

const recipe: CatalogRecipe = {
  entryId: '["chat","h200-chat","rhoai","3.6"]', sourceSha: 'a'.repeat(40), path: 'models/chat/recipe.yaml',
  precision: 'fp8', model: 'chat', recipe: 'h200-chat', checkpoint: 'org/chat', platform: 'rhoai 3.6', gpu: 'H200',
  maturity: 'validated', scope: 'single-node', configuration: 'tp: 8', servingArgs: '- flag: --dtype', notes: '',
  benchmarks: [], manifest: { available: true, reason: null },
};
const html = (overrides: Partial<CatalogRecipe> = {}, customizeHref?: string) =>
  renderToStaticMarkup(<CatalogRecipeCard recipe={{ ...recipe, ...overrides }} customizeHref={customizeHref} />);


describe('a recipe as published', () => {
  it('says what it is and what it was written for, and claims nothing about any hardware', () => {
    const output = html();

    expect(output).toContain('h200-chat');
    expect(output).toContain('H200');
    expect(output).toContain('org/chat · RHOAI 3.6 · validated · single-node · fp8');
    for (const claim of ['Compatible', 'Recommended', 'Deploy', 'Unsupported', 'approved hardware']) {
      expect(output, claim).not.toContain(claim);
    }
  });

  it('offers Download, named for the recipe, as a plain link to the same-origin download', () => {
    const output = html();

    expect(output).toContain('Download manifest');
    expect(output).toContain('aria-label="Download manifest for h200-chat"');
    expect(output).toContain('title="Download manifest for h200-chat"');
    expect(output).toContain(`href="/api/recipes/manifest?entryId=${encodeURIComponent(recipe.entryId)}"`);
    expect(output).toMatch(/<a [^>]*download/);
  });

  it('says why a manifest is withheld, with no control that cannot work', () => {
    const output = html({ manifest: { available: false, reason: 'The recipe\'s image is a private pre-release placeholder.' } });

    expect(output).toContain('private pre-release placeholder');
    expect(output).not.toContain('Download manifest');
    expect(output).not.toContain('Source manifest');
  });

  it('never invents a sizing link, and offers one only when it is given', () => {
    expect(html()).not.toContain('Customize sizing');
    expect(html({}, '/recommend?v=1&model=org%2Fchat')).toContain('Customize sizing');
  });

  it('shows the details it has and none it lacks', () => {
    const output = html({ notes: '', servingArgs: '' });

    expect(output).toContain('Configuration');
    expect(output).not.toContain('Serving arguments');
    expect(output).not.toContain('>Notes<');
  });
});

describe('reading the manifest', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const fetchMock = vi.fn();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const open = async () => {
    await act(async () => root.render(<CatalogRecipeCard recipe={recipe} />));
    const toggle = [...host.querySelectorAll('button')].find(node => node.textContent?.includes('Source manifest'))!;
    await act(async () => toggle.click());
    await act(async () => { await Promise.resolve(); });
  };

  it('does not fetch it until the reader opens it, and then fetches it once', async () => {
    fetchMock.mockResolvedValue(new Response('apiVersion: serving.kserve.io/v1alpha2\n', { status: 200 }));
    await act(async () => root.render(<CatalogRecipeCard recipe={recipe} />));
    expect(fetchMock).not.toHaveBeenCalled();

    await open();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('apiVersion: serving.kserve.io/v1alpha2');
  });

  it('says so when it cannot be read, and shows nothing as the manifest', async () => {
    fetchMock.mockResolvedValue(Response.json({ code: 'manifest_unavailable', message: 'Withheld.' }, { status: 409 }));

    await open();

    expect(host.textContent).toContain('Withheld.');

    // A failed read does not make the preview dead: closing and reopening the
    // accordion tries again, and so does the Try again link.
    fetchMock.mockResolvedValue(new Response('apiVersion: serving.kserve.io/v1alpha2\n', { status: 200 }));
    const toggle = [...host.querySelectorAll('button')].find(node => node.textContent?.includes('Source manifest'))!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('apiVersion: serving.kserve.io/v1alpha2');

    // A successful read is kept: reopening does not fetch again.
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    expect(host.querySelector('pre')?.textContent ?? '').not.toContain('apiVersion');
  });
});
