// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ costingsEnabled: false }));

const embed = vi.hoisted(() => ({ recipes: null as object | null }));

vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => ({ recipes: embed.recipes }) }));

const capabilities = vi.hoisted(() => ({
  costings: { available: true, reason: null as string | null },
  recipes: { available: false, reason: null as string | null },
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ costingsEnabled: settings.costingsEnabled }),
}));

vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ costings: capabilities.costings, recipes: capabilities.recipes }),
}));

import HomePage from './page';
import { HybridSavingsIcon } from '@/components/layout/tool-icons';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  settings.costingsEnabled = false;
  embed.recipes = null;
  // The default mirrors the unknown answer: every service counts as available.
  capabilities.costings = { available: true, reason: null };
  capabilities.recipes = { available: false, reason: null };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(<HomePage />));
}

function cardTitles(): string[] {
  return [...host.querySelectorAll('.pf-v6-c-card__title-text')].map(
    (title) => title.textContent?.trim() ?? '',
  );
}

describe('home page tools', () => {
  it('orders core tools to match the sidebar', async () => {
    await render();

    expect(cardTitles()).toEqual([
      'Recommend sizing',
      'Predict performance',
      'KV cache calculator',
      'Hybrid savings',
      'GPU explorer',
    ]);
  });

  it('adds Recipes right after Recommend sizing when the console offered recipes', async () => {
    embed.recipes = { match: { available: true, reason: null } };
    await render();

    expect(cardTitles()).toEqual([
      'Recommend sizing',
      'Recipes',
      'Predict performance',
      'KV cache calculator',
      'Hybrid savings',
      'GPU explorer',
    ]);
    expect(host.querySelector('a[href="/recipes"]')).not.toBeNull();
  });

  it('adds Recipes when this deployment has a recipes service to browse, framed or not', async () => {
    capabilities.recipes = { available: true, reason: null };
    await render();

    expect(cardTitles().slice(0, 2)).toEqual(['Recommend sizing', 'Recipes']);
    expect(host.querySelector('a[href="/recipes"]')).not.toBeNull();
  });

  it('keeps costings tools in sidebar order when they are enabled', async () => {
    settings.costingsEnabled = true;
    await render();

    expect(cardTitles()).toEqual([
      'Recommend sizing',
      'Predict performance',
      'KV cache calculator',
      'Hybrid savings',
      'GPU explorer',
      'Cluster cost',
      'Routing economics',
    ]);
  });

  it('hides Hybrid savings when this deployment has no pricing service', async () => {
    capabilities.costings = {
      available: false,
      reason: 'This deployment has no pricing service configured.',
    };
    await render();

    // The page compares priced options; offering it here would open an empty
    // comparison. Hiding it is not a capability claim, so nothing stands in its
    // place — the reason belongs to Settings, which shows it.
    expect(cardTitles()).toEqual([
      'Recommend sizing',
      'Predict performance',
      'KV cache calculator',
      'GPU explorer',
    ]);
    expect(host.querySelector('a[href="/hybrid-savings"]')).toBeNull();
  });

  it('hides Hybrid savings even when the costings preference is saved on', async () => {
    // The preference says what the reader wants, not what this deployment has.
    settings.costingsEnabled = true;
    capabilities.costings = { available: false, reason: null };
    await render();

    expect(cardTitles()).not.toContain('Hybrid savings');
  });

  it('heads the page with the shared page-title ramp', async () => {
    await render();

    const headings = host.querySelectorAll('h1');
    expect(headings).toHaveLength(1);
    expect(headings[0].textContent).toBe('ConfigIQ');
    // The class lives in theme.css, so every page's h1 resolves to one size.
    expect(headings[0].className).toBe('gc-page-title');
  });

  it('carries the project mark as a decorative image', async () => {
    await render();

    const logo = host.querySelector<HTMLImageElement>('[data-testid="overview-logo"]');
    expect(logo?.getAttribute('src')).toBe('/config-iq-logo.svg');
    // The title beside it already names the project, so the mark is decorative.
    expect(logo?.getAttribute('alt')).toBe('');
    expect(logo?.getAttribute('aria-hidden')).toBe('true');
  });

  it('uses the same Hybrid savings icon as the sidebar', async () => {
    await render();

    const card = [...host.querySelectorAll('.pf-v6-c-card')].find(
      (element) => element.querySelector('.pf-v6-c-card__title-text')?.textContent?.trim() === 'Hybrid savings',
    );
    const cardIcon = card?.querySelector('.pf-v6-c-card__title-text svg');

    const iconHost = document.createElement('div');
    const iconRoot = createRoot(iconHost);
    await act(async () => iconRoot.render(<HybridSavingsIcon />));
    const expectedIcon = iconHost.querySelector('svg');

    expect(cardIcon?.outerHTML).toBe(expectedIcon?.outerHTML);

    await act(async () => iconRoot.unmount());
  });
});
