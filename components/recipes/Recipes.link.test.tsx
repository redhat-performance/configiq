// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page reads its shared view through `useSearchParams`. Tests mount it
// directly, so supply the current window search rather than the app router.
const navigation = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ recipesIncludeOlder: false, recipesIncludeNewer: false }),
}));

vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilityProbe: () => ({
    capabilities: { recipes: { available: true, reason: null } },
    settled: true,
  }),
}));

// Standalone and no console offer, so the page browses the published catalog.
const embed = vi.hoisted(() => ({ recipes: null, answered: true, framed: false, canDeploy: false }));
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => ({ ...embed }) }));

// The systems catalog the GPU options are described by.
vi.mock('@/lib/hooks/useCatalog', () => ({
  useCatalog: () => ({
    gpuOptions: [
      {
        systemId: 'h200_sxm', label: 'NVIDIA H200', vendor: 'nvidia', architecture: 'hopper',
        vramGb: 141, bandwidthTbps: 4.8, tflopsBf16: 989, tdpWatts: 700, gpusPerNode: 8,
      },
    ],
  }),
}));

const fixture = <T,>(name: string): T => JSON.parse(
  readFileSync(join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8'),
) as T;

const clipboard = vi.hoisted(() => ({ text: '' }));
const fetchMock = vi.fn();
let served: (url: URL) => Response | Promise<Response>;

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  clipboard.text = '';
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => { clipboard.text = text; }) },
  });
  served = () => Response.json(fixture('catalog'));
  fetchMock.mockReset().mockImplementation(async (input: string) => served(new URL(input, 'http://site')));
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState({}, '', '/recipes');
  vi.unstubAllGlobals();
});

async function mountAt(search: string) {
  window.history.replaceState({}, '', `/recipes${search}`);
  navigation.search = window.location.search;
  await act(async () => {
    root.render(<RecipesPage />);
    await Promise.resolve();
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

/** A link opened in the page that is already mounted, as a pasted URL is. */
async function navigate(search: string) {
  window.history.replaceState({}, '', `/recipes${search}`);
  navigation.search = window.location.search;
  await act(async () => {
    root.render(<RecipesPage />);
    await Promise.resolve();
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

const queries = () => fetchMock.mock.calls
  .map(([url]) => new URL(url as string, 'http://site'))
  .map(url => Object.fromEntries(url.searchParams));

async function copyLink(): Promise<URL> {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.textContent?.includes('Copy link'));
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
  expect(clipboard.text).not.toBe('');
  return new URL(clipboard.text);
}

/** Reopen the copied link as a fresh page, the way a recipient would. */
async function remountAt(search: string) {
  await act(async () => root.unmount());
  root = createRoot(container);
  await mountAt(search);
}

const { default: RecipesPage } = await import('./Recipes');

describe('Recipes shared views', () => {
  it('applies the catalog filters a link names', async () => {
    await mountAt('?v=1&model=chat&gpu=H200&platform=rhoai+3.6');

    expect(queries().at(-1)).toEqual({ model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' });
    expect(container.textContent).toContain('chat-h200-tp8');
  });

  it('shows the GPU filter a link spells with different casing', async () => {
    // The catalog matches accelerators without regard to case, so the link
    // filters the recipes; the control must say which GPU that is, while the
    // request carries the value exactly as the link wrote it.
    await mountAt('?v=1&gpu=h200');

    expect(queries().at(-1)).toEqual({ gpu: 'h200' });
    const toggle = container.querySelectorAll('.pf-v6-c-menu-toggle')[1];
    expect(toggle.textContent).toContain('NVIDIA H200');
    expect(toggle.textContent).toContain('141 GB');
  });

  it('round-trips the filters the reader narrowed by', async () => {
    await mountAt('?v=1&model=chat&gpu=H200&platform=rhoai+3.6');

    const url = await copyLink();
    expect(url.pathname).toBe('/recipes');
    expect(url.searchParams.get('model')).toBe('chat');
    expect(url.searchParams.get('gpu')).toBe('H200');
    expect(url.searchParams.get('platform')).toBe('rhoai 3.6');

    await remountAt(url.search);
    expect(queries().at(-1)).toEqual({ model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' });
    expect(container.textContent).toContain('chat-h200-tp8');
  });

  it('drops a filter a link does not name, and starts from the whole catalog', async () => {
    await mountAt('');

    const url = await copyLink();
    expect(url.searchParams.get('model')).toBeNull();
    expect(url.searchParams.get('gpu')).toBeNull();
    expect(url.searchParams.get('platform')).toBeNull();
    expect(container.textContent).toContain('Models (');
  });

  it('clears a filter a link does not name, so a cleared filter round-trips', async () => {
    // The reader narrowed by model and GPU, then cleared the model and copied
    // the link. Reopening that link in the page that is already mounted must
    // clear the model, not keep the view's old one.
    await mountAt('?v=1&model=chat&gpu=H200');
    await navigate('?v=1&gpu=H200');

    expect(queries().at(-1)).toEqual({ gpu: 'H200' });
    expect(container.textContent).toContain('Models (');
    expect(container.textContent).not.toContain('chat-h200-tp8');
  });

  it('reports parameters a link carries that the view does not know', async () => {
    await mountAt('?v=1&entry=chat-h200-tp8');

    expect(container.textContent).toContain('Ignored unknown parameter "entry".');
  });

  it('offers no link in the cluster-matching view, where nothing is shareable', async () => {
    Object.assign(embed, {
      recipes: { match: { available: true, reason: null }, liveReview: { available: false, reason: 'x' }, deployableTargets: [] },
    });
    await mountAt('?v=1&model=chat');

    const button = Array.from(container.querySelectorAll('button'))
      .find(candidate => candidate.textContent?.includes('Copy link'));
    expect(button).toBeUndefined();
    expect(queries()).toEqual([]);
  });
});
