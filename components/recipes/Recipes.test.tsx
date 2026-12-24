// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecipesRequestError } from '@/lib/embed/bridge';

const fixture = <T = Record<string, unknown>>(name: string): T => JSON.parse(
  readFileSync(join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8'),
) as T;

const settings = vi.hoisted(() => ({ recipesIncludeOlder: false, recipesIncludeNewer: false }));
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => settings }));

// The page reads its shared-view link through `useSearchParams`.
const navigation = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}));

const probe = vi.hoisted(() => ({
  capabilities: { recipes: { available: false, reason: null as string | null } },
  settled: true,
}));
vi.mock('@/lib/hooks/useCapabilities', () => ({ useCapabilityProbe: () => probe }));

vi.mock('./CatalogBrowser', () => ({ CatalogBrowser: () => <div data-testid="catalog-browser">catalog browser</div> }));

const embed = vi.hoisted(() => ({
  recipes: null as unknown,
  answered: true,
  framed: true,
  canDeploy: false,
  request: vi.fn(),
  requestRecipes: vi.fn(),
}));
// A new object every render, as the real provider's value is after each probe.
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => ({ ...embed }) }));

import Recipes from './Recipes';

type Op = { action: string; selection?: Record<string, string>; include?: string[] };
type Row = { entryId: string; deployable: boolean; newer: boolean; suggested: boolean; recipe: string };

const offer = (liveReview: boolean) => ({
  match: { available: true, reason: null },
  liveReview: liveReview
    ? { available: true, reason: null }
    : { available: false, reason: 'No inventory namespace is configured.' },
  deployableTargets: [{ platform: 'rhoai', version: '3.6' }],
});

/** The service's real options, with more models alongside its own, for browsing. */
function manyModels() {
  const options = fixture<{ cards: Record<string, unknown>[]; models: string[] } & Record<string, unknown>>('options');
  const more = [
    ['glm-5.3', 'GLM-5.3', 'GLM', 'zai-org/GLM-5.3'],
    ['glm-5.3-flash', 'GLM-5.3-Flash', 'GLM', 'zai-org/GLM-5.3-Flash'],
    ['kimi-k3', 'Kimi-K3', 'Kimi', 'moonshotai/Kimi-K3'],
    ['nemotron', 'Nemotron', 'Nemotron', 'nvidia/Nemotron'],
  ].map(([id, name, family, hub]) => ({
    id, name, family, hub, recipes: 2, runs: 3, precision: ['fp8'], hardware: ['H200'],
  }));
  return { ...options, cards: [...options.cards, ...more], models: [...options.models, ...more.map(card => card.id)] };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let served: Record<string, (op: Op) => unknown>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  settings.recipesIncludeOlder = false;
  settings.recipesIncludeNewer = false;
  Object.assign(embed, { recipes: offer(true), answered: true, framed: true, canDeploy: true });
  Object.assign(probe, { settled: true });
  probe.capabilities.recipes = { available: false, reason: null };
  embed.request.mockReset().mockImplementation(async (op: { action: string }) => {
    if (op.action === 'projects') return { projects: ['team', 'elsewhere'] };
    throw new Error(`unexpected ${op.action}`);
  });
  served = {
    options: () => manyModels(),
    match: () => fixture('match'),
  };
  embed.requestRecipes.mockReset().mockImplementation(async (op: Op) => {
    const answer = served[op.action](op);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const render = async () => { await act(async () => { root.render(<Recipes />); }); };
const settle = async () => { await act(async () => { await Promise.resolve(); }); };
const nameOf = (node: Element) => node.getAttribute('aria-label') ?? node.textContent ?? '';
const buttons = (text: string | RegExp) => [...document.querySelectorAll('button, a')]
  .filter(node => (typeof text === 'string' ? nameOf(node) === text : text.test(nameOf(node))));
const click = async (node: Element) => { await act(async () => (node as HTMLElement).click()); };
const type = async (node: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const calls = (action: string) => embed.requestRecipes.mock.calls.map(([op]) => op as Op).filter(op => op.action === action);

async function openModel(label = 'View recipes for Chat') {
  await render();
  await settle();
  await click(buttons(label)[0]);
  await settle();
}

describe('which page it is', () => {
  const catalogOn = () => { probe.capabilities.recipes = { available: true, reason: null }; };

  it('browses the published catalog at once when not framed and the deployment has the service', async () => {
    Object.assign(embed, { recipes: null, framed: false });
    catalogOn();
    await render();

    expect(host.querySelector('[data-testid="catalog-browser"]')).not.toBeNull();
    expect(host.textContent).toContain('Choose a model to see the recipes published for it');
    expect(embed.requestRecipes).not.toHaveBeenCalled();
  });

  it('says there is nothing to browse, with the deployment\'s reason, when not framed and there is no service', async () => {
    Object.assign(embed, { recipes: null, framed: false });
    probe.capabilities.recipes = { available: false, reason: 'This deployment has no recipes service configured.' };
    await render();

    expect(host.querySelector('[data-testid="catalog-browser"]')).toBeNull();
    expect(host.textContent).toContain('Recipes are not available here');
    expect(host.textContent).toContain('This deployment has no recipes service configured.');
  });

  it('does not say anything until the capabilities have answered', async () => {
    Object.assign(embed, { recipes: null, framed: false });
    Object.assign(probe, { settled: false });
    catalogOn();
    await render();

    expect(host.querySelector('[data-testid="catalog-browser"]')).toBeNull();
    expect(host.textContent).toContain('Looking for the recipes service');
    expect(host.textContent).not.toContain('not available here');
  });

  it('gives a console time to offer matching before it falls back to the catalog', async () => {
    vi.useFakeTimers();
    Object.assign(embed, { recipes: null, framed: true });
    catalogOn();
    await render();

    expect(host.querySelector('[data-testid="catalog-browser"]')).toBeNull();
    expect(host.textContent).toContain('Looking for the recipes service');
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(host.querySelector('[data-testid="catalog-browser"]')).not.toBeNull();
    vi.useRealTimers();
  });

  it('matches to the cluster, not the catalog, whenever the console offered it', async () => {
    catalogOn();
    await openModel();

    expect(host.querySelector('[data-testid="catalog-browser"]')).toBeNull();
    expect(host.textContent).toContain('Approved hardware');
  });
});

describe('when the console has not offered recipes', () => {
  it('looks first, and says so only after giving the console time to offer', async () => {
    vi.useFakeTimers();
    embed.recipes = null;
    await render();

    expect(host.textContent).toContain('Looking for the recipes service');
    expect(host.textContent).not.toContain('not available here');
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(host.textContent).toContain('Recipes are not available here');
    expect(embed.requestRecipes).not.toHaveBeenCalled();
    // No control stands in for the missing service.
    expect(host.querySelector('input')).toBeNull();
  });

  it('shows the page as soon as the offer arrives, even after it had said it was unavailable', async () => {
    vi.useFakeTimers();
    embed.recipes = null;
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(host.textContent).toContain('not available here');

    embed.recipes = offer(true);
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.textContent).toContain('Models (');
  });

  it('keeps waiting while the console has not answered at all', async () => {
    vi.useFakeTimers();
    Object.assign(embed, { recipes: null, answered: false });
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    expect(host.textContent).toContain('Looking for the recipes service');
  });
});

describe('browsing', () => {
  it('lists the models with what the catalog knows of each', async () => {
    await render();
    await settle();

    expect(host.textContent).toContain('Models (5)');
    expect(host.textContent).toContain('GLM-5.3-Flash');
    expect(host.textContent).toContain('2 recipes · 3 benchmark runs');
    expect(calls('options')).toEqual([{ action: 'options', include: [] }]);
    // The only hardware class is chosen for the reader.
    expect((document.querySelector('#recipe-hardware') as HTMLSelectElement).value).toBe('h200-8');
  });

  it('filters while typing, on the name, the hub id and the family', async () => {
    await render();
    await settle();
    const search = document.querySelector('#recipe-model-search input, input[aria-label="Search models"]') as HTMLInputElement;

    await type(search, 'kimi');
    expect(host.textContent).toContain('Models (1)');
    await type(search, 'zai-org');
    expect(host.textContent).toContain('Models (2)');
    await type(search, 'GLM');
    expect(host.textContent).toContain('Models (2)');
    await type(search, 'nothing like this');
    expect(host.textContent).toContain('No models match');
  });

  it('asks for the releases the reader chose in Settings, and reloads when that changes', async () => {
    settings.recipesIncludeOlder = true;
    await render();
    await settle();
    expect(calls('options').at(-1)?.include).toEqual(['older']);

    settings.recipesIncludeNewer = true;
    await render();
    await settle();
    expect(calls('options').at(-1)?.include).toEqual(['older', 'newer']);
  });

  it('does not reload what it shows each time the console is probed again', async () => {
    await render();
    await settle();
    const before = calls('options').length;

    // Each probe replaces the context value, and with it the functions in it.
    // `vi.fn(mock)` returns the same mock, so these are wrappers that really are
    // new functions, forwarding to the mocks the baseline above was counted on.
    const original = { requestRecipes: embed.requestRecipes, request: embed.request };
    const optionsCalls = () => original.requestRecipes.mock.calls.filter(([op]) => (op as Op).action === 'options').length;
    try {
      embed.requestRecipes = ((op: Op) => original.requestRecipes(op)) as typeof embed.requestRecipes;
      embed.request = ((op: never) => original.request(op)) as typeof embed.request;
      expect(embed.requestRecipes).not.toBe(original.requestRecipes);
      expect(embed.request).not.toBe(original.request);
      embed.recipes = offer(true);
      await render();
      await settle();

      expect(optionsCalls()).toBe(before);
    } finally {
      Object.assign(embed, original);
    }
    expect(host.textContent).toContain('Models (5)');
  });

  it('says what is wrong when the options cannot be read, and tries again on request', async () => {
    served.options = () => new RecipesRequestError({ code: 'recipes_unavailable', message: 'The recipes service did not answer.' });
    await render();
    await settle();
    expect(host.textContent).toContain('Could not load recipes');
    expect(host.textContent).toContain('The recipes service did not answer.');

    served.options = () => manyModels();
    await click(buttons('Try again')[0]);
    await settle();
    expect(host.textContent).toContain('Models (5)');
  });
});

describe('matching', () => {
  it('sends the selection pinned to the revision the page read, and shows the recipes', async () => {
    await openModel();

    const [match] = calls('match');
    expect(match.selection).toMatchObject({
      model: 'chat', nodeType: 'h200-8', placement: '',
      revision: fixture<{ revision: string }>('options').revision,
    });
    expect(host.textContent).toContain('Recommended recipes (1)');
    expect(host.textContent).toContain('chat-h200-tp8');
    expect(host.textContent).toContain('Compatible');
  });

  it('turns a stale selection into a reload, not a broken page', async () => {
    served.match = () => new RecipesRequestError({ code: 'snapshot_changed', message: 'Hardware or recipe data changed.' });
    await openModel();

    expect(host.textContent).toContain('The approved hardware or the recipes changed');
    served.options = vi.fn(() => manyModels());
    await click(buttons('Reload')[0]);
    await settle();
    expect(served.options).toHaveBeenCalled();
    expect(host.textContent).not.toContain('The approved hardware or the recipes changed');
  });

  it('offers a way to size the checkpoint through the sizing page\'s own link', async () => {
    const rows = fixture<{ checkpoint: string }[]>('match');
    served.match = () => rows.map(row => ({ ...row, checkpoint: 'zai-org/GLM-5.3-Flash' }));
    await openModel();

    const link = buttons('Customize sizing')[0] as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/recommend?v=1&model=zai-org%2FGLM-5.3-Flash');
  });

  it('offers no sizing link for a checkpoint the sizing page would refuse', async () => {
    served.match = () => fixture<object[]>('match').map(row => ({ ...row, checkpoint: 'https://evil.example/x' }));
    await openModel();

    expect(buttons('Customize sizing')).toHaveLength(0);
  });

  it('offers the manifest as published, and no Deploy, for a recipe for a newer release', async () => {
    served.match = () => fixture<Row[]>('match').map(row => ({
      ...row, newer: true, deployable: false, sourceManifest: 'apiVersion: v1\nkind: Thing\n',
    }));
    await openModel();

    expect(host.textContent).toContain('Unsupported on this release');
    expect(buttons('Deploy')).toHaveLength(0);
    // No disabled button stands in for the one that is missing.
    expect(buttons(/Deploy/).filter(node => (node as HTMLButtonElement).disabled)).toHaveLength(0);
    const download = buttons(/Download source manifest/)[0] as HTMLAnchorElement;
    expect(download.getAttribute('href')).toContain(encodeURIComponent('kind: Thing'));
  });
});

describe('deploying', () => {
  it('offers Deploy for a deployable recipe when the user can create in a project the service covers', async () => {
    await openModel();

    expect(buttons('Deploy')).toHaveLength(1);
    // Only projects the service lists and this user may create in.
    const projects = [...(document.querySelector('#recipe-target-project') as HTMLSelectElement).options].map(o => o.value);
    expect(projects).toEqual(['team']);
  });

  it('offers no Deploy without live review, and says why', async () => {
    embed.recipes = offer(false);
    await openModel();

    expect(buttons('Deploy')).toHaveLength(0);
    expect(document.querySelector('#recipe-target-project')).toBeNull();
    expect(host.textContent).toContain('You can browse and download here, but not deploy');
    expect(host.textContent).toContain('No inventory namespace is configured.');
    expect(host.textContent).toContain('Download source manifest');
  });

  it('offers no Deploy to a user who cannot create anywhere', async () => {
    embed.canDeploy = false;
    await openModel();

    expect(buttons('Deploy')).toHaveLength(0);
    expect(embed.request).not.toHaveBeenCalled();
    expect(host.textContent).toContain('This console does not offer deployment to this page');
    expect(host.textContent).toContain('Download source manifest');
  });

  it('says so when the account can create in no project at all', async () => {
    embed.request.mockResolvedValue({ projects: [] });
    await openModel();

    expect(buttons('Deploy')).toHaveLength(0);
    expect(host.textContent).toContain('Your account cannot create deployments in any project');
    expect(host.textContent).not.toContain('Could not read which projects');
  });

  it('says so when the projects cannot be read, and does not call that "none"', async () => {
    embed.request.mockRejectedValue(new Error('The dashboard did not answer.'));
    await openModel();

    expect(buttons('Deploy')).toHaveLength(0);
    expect(host.textContent).toContain('Could not read which projects you can deploy to');
    expect(host.textContent).not.toContain('cannot create deployments in any project');
  });

  it('says it is still checking while the projects are being read, not that there are none', async () => {
    embed.request.mockReturnValue(new Promise(() => {}));
    await openModel();

    expect(host.textContent).toContain('Checking which projects you can deploy to');
    expect(host.textContent).not.toContain('cannot create deployments in any project');
    expect(buttons('Deploy')).toHaveLength(0);
  });

  it('shows none of these when deployment is available', async () => {
    await openModel();

    expect(buttons('Deploy').length).toBeGreaterThan(0);
    expect(host.textContent).not.toContain('does not offer deployment');
    expect(host.textContent).not.toContain('Checking which projects');
    expect(host.textContent).not.toContain('cannot create deployments');
  });

  it('says so when no project the service covers lets the user create', async () => {
    embed.request.mockResolvedValue({ projects: ['unrelated'] });
    await openModel();

    expect(buttons('Deploy')).toHaveLength(0);
    expect(host.textContent).toContain('No project this service covers lets you create deployments');
  });

  it('matches again for the project it ends up showing, when the project list arrives after the match', async () => {
    let release: (value: unknown) => void = () => {};
    embed.request.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    await openModel();

    // The first match went out before the list of projects was known.
    expect(calls('match').at(-1)?.selection?.project).toBe('');
    expect(buttons('Deploy')).toHaveLength(0);

    await act(async () => { release({ projects: ['team', 'elsewhere'] }); });
    await settle();
    await settle();

    // The rows on screen come from a match for the project the page shows.
    expect(calls('match')).toHaveLength(2);
    expect(calls('match').at(-1)?.selection?.project).toBe('team');
    expect(buttons('Deploy').length).toBeGreaterThan(0);
  });

  it('does not match again when the project did not change under the rows', async () => {
    await openModel();
    await settle();

    expect(calls('match')).toHaveLength(1);
  });

  it('keeps an open deployment dialog when the console stops offering recipes, and lets nothing new start', async () => {
    await openModel();
    await click(buttons('Deploy')[0]);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // A probe that is not answered withdraws the offer.
    embed.recipes = null;
    await render();
    await settle();

    // The dialog, with whatever it says about an attempted submission, is still there.
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deploy chat-h200-tp8');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deployment is no longer available here.');
    // The page behind it is out of sight and offers nothing.
    expect((host.querySelector('[data-recipes-page]') as HTMLElement).style.display).toBe('none');
    expect(host.textContent).toContain('Looking for the recipes service');
    const create = [...document.querySelectorAll('button')].find(node => node.textContent === 'Review deployment');
    expect(create?.hasAttribute('disabled')).toBe(true);

    // Closing it takes the hidden page with it.
    await click([...document.querySelectorAll('button')].find(node => node.textContent === 'Close') as HTMLButtonElement);
    expect(host.querySelector('[data-recipes-page]')).toBeNull();
  });

  it('shows the page as before when the offer is still there', async () => {
    await openModel();
    expect((host.querySelector('[data-recipes-page]') as HTMLElement).style.display).toBe('contents');
  });

  it('opens the deployment dialog for the recipe, in the project the reader chose', async () => {
    await openModel();
    await click(buttons('Deploy')[0]);

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Deploy chat-h200-tp8');
    expect((document.querySelector('#recipe-project') as HTMLSelectElement).value).toBe('team');
  });
});
