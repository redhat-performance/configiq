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

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const fetchMock = vi.fn();
let served: (url: URL) => Response | Promise<Response>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
const render = async () => { await act(async () => root.render(<CatalogBrowser />)); await settle(); };
const queries = () => fetchMock.mock.calls.map(([url]) => Object.fromEntries(new URL(url as string, 'http://site').searchParams));
const buttons = (label: string) => [...host.querySelectorAll('button')].filter(node => node.textContent?.includes(label) || node.getAttribute('aria-label')?.includes(label));
const click = async (node: Element) => { await act(async () => (node as HTMLElement).click()); await settle(); };
const choose = async (id: string, value: string) => {
  await act(async () => {
    const select = document.getElementById(id) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
};

describe('browsing with no cluster', () => {
  it('lists the models and offers every GPU model and platform release in the catalog', async () => {
    await render();

    expect(host.textContent).toContain('Models (2)');
    expect([...(document.getElementById('recipe-gpu') as HTMLSelectElement).options].map(o => o.value)).toEqual(['', 'B200', 'H200']);
    expect([...(document.getElementById('recipe-platform') as HTMLSelectElement).options].map(o => o.value))
      .toEqual(['', 'rhoai 3.5', 'rhoai 3.6']);
    expect(queries()).toEqual([{}]);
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
    await choose('recipe-gpu', 'H200');
    await choose('recipe-platform', 'rhoai 3.6');

    expect(queries().at(-1)).toEqual({ model: 'chat', gpu: 'H200', platform: 'rhoai 3.6' });
    expect(host.textContent).toContain('chat-h200-tp8');
  });

  it('says so, with a way out, when the filters leave nothing', async () => {
    served = url => Response.json(url.searchParams.get('gpu')
      ? { ...two, cards: [], recipes: url.searchParams.get('model') ? [] : null }
      : two);
    await render();
    await choose('recipe-gpu', 'B200');

    expect(host.textContent).toContain('Models (0)');
    expect(host.textContent).toContain('No recipes match these filters. Choose Any to see more.');
  });

  it('searches the models it has, and opens the one a search points at on its own', async () => {
    await render();
    const search = host.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'other');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain('Models (1)');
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
    await choose('recipe-gpu', 'H200');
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
    await choose('recipe-gpu', 'H200');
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
    await choose('recipe-gpu', 'H200');

    expect(host.textContent).toContain('The recipes service timed out');
    expect(host.textContent).toContain('Models (2)');
  });
});
