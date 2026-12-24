// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogBrowse } from '@/lib/recipes/catalog';

import { CatalogBrowser } from './CatalogBrowser';

const fixture = <T,>(name: string): T => JSON.parse(
  readFileSync(join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8'),
) as T;

const index = fixture<CatalogBrowse>('catalog-index');
const detail = fixture<CatalogBrowse>('catalog');
// Two models and two accelerators, built from the service's own answer.
const two: CatalogBrowse = {
  ...index,
  cards: [
    ...index.cards,
    { ...index.cards[0], id: 'other', name: 'Other', family: 'Other', hub: 'org/other', hardware: ['B200'] },
  ],
  gpus: ['B200', 'H200'],
  platforms: ['rhoai 3.5', 'rhoai 3.6'],
};

// The systems catalog the GPU options are described by.
const catalog = vi.hoisted(() => ({
  gpuOptions: [
    {
      systemId: 'h200_sxm', label: 'NVIDIA H200', vendor: 'nvidia', architecture: 'hopper',
      vramGb: 141, bandwidthTbps: 4.8, tflopsBf16: 989, tdpWatts: 700, gpusPerNode: 8,
    },
    {
      systemId: 'b200_sxm', label: 'NVIDIA B200', vendor: 'nvidia', architecture: 'blackwell',
      vramGb: 192, bandwidthTbps: 8, tflopsBf16: 2250, tdpWatts: 1000, gpusPerNode: 8,
    },
  ],
}));
vi.mock('@/lib/hooks/useCatalog', () => ({ useCatalog: () => catalog }));

vi.mock('@/lib/app-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/app-config')>();
  return {
    ...actual,
    getAppConfig: () => ({ ...actual.getAppConfig(), suggestedModelNames: [], modelRequestUrl: '' }),
  };
});

type Filters = { model: string; gpu: string; platform: string };

/** The filters as the page that owns them last rendered them. */
const state: Filters = { model: '', gpu: '', platform: '' };

/** Mounts the browser the way the page does: the filters live in the parent. */
function Harness() {
  const [filters, setFilters] = React.useState<Filters>(state);
  state.model = filters.model;
  state.gpu = filters.gpu;
  state.platform = filters.platform;
  return (
    <CatalogBrowser
      model={filters.model}
      gpu={filters.gpu}
      platform={filters.platform}
      onModelChange={model => setFilters(current => ({ ...current, model }))}
      onGpuChange={gpu => setFilters(current => ({ ...current, gpu }))}
      onPlatformChange={platform => setFilters(current => ({ ...current, platform }))}
    />
  );
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const fetchMock = vi.fn();
let served: (url: URL) => Response | Promise<Response>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.model = '';
  state.gpu = '';
  state.platform = '';
  fetchMock.mockReset().mockImplementation(async (input: string) => served(new URL(input, 'http://site')));
  served = url => Response.json(url.searchParams.get('model') ? { ...two, recipes: detail.recipes } : two);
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

const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const render = async () => { await act(async () => root.render(<Harness />)); await settle(); };
const queries = () => fetchMock.mock.calls.map(([url]) => Object.fromEntries(new URL(url as string, 'http://site').searchParams));
const buttons = (label: string) => [...host.querySelectorAll('button')].filter(node => node.textContent?.includes(label) || node.getAttribute('aria-label')?.includes(label));
const click = async (node: Element) => { await act(async () => (node as HTMLElement).click()); await settle(); };

/** The three select toggles, in form order: model, GPU system, platform release. */
const toggles = () => [...host.querySelectorAll<HTMLButtonElement>('.pf-v6-c-menu-toggle')];

/** One menu row, wherever PatternFly mounted the open menu, by its text. */
function menuItem(text: string): HTMLElement {
  const node = [...document.querySelectorAll<HTMLElement>('.pf-v6-c-menu__item')]
    .find(item => item.textContent?.includes(text));
  if (!node) throw new Error(`no menu item contains "${text}"`);
  return node;
}

const openGpu = async () => { await click(toggles()[1]); };
const openPlatform = async () => { await click(toggles()[2]); };

/** Types into the model combobox, the way a browser delivers keystrokes. */
async function type(text: string) {
  const input = host.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (!input) throw new Error('model combobox input not rendered');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('browsing with no cluster', () => {
  it('lists the models, and offers the GPU systems and platform releases by name', async () => {
    await render();

    expect(host.textContent).toContain('Models (2)');
    await openGpu();
    expect([...document.querySelectorAll('.pf-v6-c-menu__item')].map(item => item.textContent))
      .toEqual(expect.arrayContaining(['Any', 'NVIDIA H200141 GB', 'NVIDIA B200192 GB']));
    await act(async () => { (toggles()[1] as HTMLElement).click(); }); // close again
    await openPlatform();
    expect([...document.querySelectorAll('.pf-v6-c-menu__item')].map(item => item.textContent))
      .toEqual(expect.arrayContaining(['Any', 'RHOAI 3.5', 'RHOAI 3.6']));
    expect(queries()).toEqual([{}]);
  });

  it('carries the usual help popups beside each filter', async () => {
    await render();

    for (const label of ['Model', 'GPU system', 'Platform release']) {
      expect(host.querySelector(`[aria-label="Help for ${label}"]`), label).not.toBeNull();
    }
  });

  it('never shows hardware to approve, a project, a match or a deploy control', async () => {
    await render();
    await click(buttons('View recipes for Chat')[0]);

    for (const text of ['Approved hardware', 'Target project', 'Find recipes', 'Placement', 'Deploy', 'Compatible']) {
      expect(host.textContent, text).not.toContain(text);
    }
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows a model\'s recipes, as published, with Download, when one is chosen', async () => {
    await render();
    await click(buttons('View recipes for Chat')[0]);

    expect(queries().at(-1)).toEqual({ model: 'chat' });
    expect(host.textContent).toContain('Recipes (1)');
    expect(host.textContent).toContain('chat-h200-tp8');
    expect(host.querySelector('a[aria-label="Download manifest for chat-h200-tp8"]')).not.toBeNull();
    expect(host.textContent).toContain('Customize sizing');
  });

  it('asks again with the filter the reader chose, and keeps the model they are looking at', async () => {
    await render();
    await click(buttons('View recipes for Chat')[0]);
    await openGpu();
    await click(menuItem('NVIDIA H200'));
    await openPlatform();
    await click(menuItem('RHOAI 3.6'));

    expect(queries().at(-1)).toEqual({ model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' });
    expect(host.textContent).toContain('chat-h200-tp8');
  });

  it('says so, with a way out, when the filters leave nothing', async () => {
    served = url => Response.json(url.searchParams.get('gpu')
      ? { ...two, cards: [], recipes: url.searchParams.get('model') ? [] : null }
      : two);
    await render();
    await openGpu();
    await click(menuItem('NVIDIA B200'));

    expect(host.textContent).toContain('Models (0)');
    expect(host.textContent).toContain('No recipes match these filters. Choose Any to see more.');
  });

  it('searches the models it has, and opens the one a search points at on its own', async () => {
    await render();
    const search = host.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => { search.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    await type('other');
    await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle();

    expect(queries().at(-1)).toEqual({ model: 'other' });
  });

  it('hides the recipes while a new GPU filter is awaited, and after it fails', async () => {
    let release: (response: Response) => void = () => {};
    served = url => url.searchParams.has('gpu')
      ? new Promise<Response>(resolve => { release = resolve; })
      : Response.json({ ...two, recipes: detail.recipes });
    await render();
    await click(buttons('View recipes for Chat')[0]);
    expect(host.textContent).toContain('chat-h200-tp8');

    // Changing the GPU filter leaves the old recipes off screen while it runs.
    await openGpu();
    await click(menuItem('NVIDIA H200'));
    expect(host.textContent).not.toContain('chat-h200-tp8');

    // And after it fails: the error is shown, not stale rows with a Download.
    await act(async () => { release(Response.json({ code: 'AIMANIFESTS_TIMEOUT', message: 'The recipes service timed out' }, { status: 504 })); });
    await settle();
    expect(host.textContent).toContain('The recipes service timed out');
    expect(host.textContent).not.toContain('chat-h200-tp8');
    expect(host.querySelector('a[aria-label^="Download manifest for"]')).toBeNull();
  });

  it('shows the recipes again once the answer for the current filters arrives', async () => {
    let release: (response: Response) => void = () => {};
    served = url => url.searchParams.has('gpu')
      ? new Promise<Response>(resolve => { release = resolve; })
      : Response.json({ ...two, recipes: detail.recipes });
    await render();
    await click(buttons('View recipes for Chat')[0]);
    await openGpu();
    await click(menuItem('NVIDIA H200'));
    await act(async () => { release(Response.json({ ...two, recipes: detail.recipes })); });
    await settle();

    expect(host.textContent).toContain('chat-h200-tp8');
  });

  it('never shows one model\'s recipes under another while the next answer is awaited', async () => {
    let release: (response: Response) => void = () => {};
    await render();
    served = url => url.searchParams.get('model') === 'other'
      ? new Promise<Response>(resolve => { release = resolve; })
      : Response.json({ ...two, recipes: detail.recipes });
    await click(buttons('View recipes for Chat')[0]);
    expect(host.textContent).toContain('chat-h200-tp8');

    await click(buttons('All models')[0]);
    await click(buttons('View recipes for Other')[0]);

    expect(host.textContent).not.toContain('chat-h200-tp8');
    expect(host.textContent).toContain('Updating');
    await act(async () => { release(Response.json({ ...two, recipes: [] })); });
    await settle();
    expect(host.textContent).toContain('No recipe for this model matches these filters');
  });
});

describe('when it cannot read the catalog', () => {
  it('says what went wrong, and tries again on request', async () => {
    served = () => Response.json({ code: 'AIMANIFESTS_UNAVAILABLE', message: 'The recipes service is unreachable' }, { status: 502 });
    await render();

    expect(host.textContent).toContain('Could not load recipes');
    expect(host.textContent).toContain('The recipes service is unreachable');

    served = () => Response.json(two);
    await click(buttons('Try again')[0]);
    expect(host.textContent).toContain('Models (2)');
  });

  it('says so when the service answers with something it cannot read, not an empty catalog', async () => {
    served = () => Response.json({ cards: 'none' });
    await render();

    expect(host.textContent).toContain('Could not load recipes');
    expect(host.textContent).toContain('something unexpected');
    expect(host.textContent).not.toContain('Models (');
  });

  it('keeps what it has and says so when a later answer fails', async () => {
    await render();
    served = () => Response.json({ code: 'AIMANIFESTS_TIMEOUT', message: 'The recipes service timed out' }, { status: 504 });
    await openGpu();
    await click(menuItem('NVIDIA H200'));

    expect(host.textContent).toContain('The recipes service timed out');
    expect(host.textContent).toContain('Models (2)');
  });

  it('offers a way out when a chosen model is not in the catalog', async () => {
    served = url => url.searchParams.get('model')
      ? Response.json({ code: 'invalid_request', message: 'That model is not in the catalog.' }, { status: 400 })
      : Response.json(two);
    state.model = 'not-a-model';
    await render();

    expect(host.textContent).toContain('Could not load recipes');
    expect(host.textContent).toContain('That model is not in the catalog.');
    expect(buttons('Try again')).toHaveLength(1);

    // Trying again would ask the same question; clearing the model is the way out.
    await click(buttons('Clear model')[0]);
    expect(queries().at(-1)).toEqual({});
    expect(host.textContent).toContain('Models (2)');
  });

  it('offers no clear-model action when no model was chosen', async () => {
    served = () => Response.json({ code: 'AIMANIFESTS_UNAVAILABLE', message: 'The recipes service is unreachable' }, { status: 502 });
    await render();

    expect(host.textContent).toContain('Could not load recipes');
    expect(buttons('Clear model')).toHaveLength(0);
  });
});
