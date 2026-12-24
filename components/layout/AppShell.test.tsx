// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The console's own navigation, and which entries it may advertise.
 *
 * A page that reads a service this deployment does not run is not offered: the
 * reader would land on an empty comparison with no way to fill it. An
 * unanswered capability probe counts as available, so a degraded read must not
 * empty the navigation.
 */

const capabilities = vi.hoisted(() => ({
  costings: { available: true, reason: null as string | null },
  recipes: { available: false, reason: null as string | null },
}));

const settings = vi.hoisted(() => ({ costingsEnabled: false }));

/**
 * What the embed context would report. Standalone that is no paths and no
 * plugin identity; a dashboard offers a path and announces its bundle.
 */
const embed = vi.hoisted(() => ({
  paths: [] as string[],
  pluginVersion: null as string | null,
  recipes: null as object | null,
}));

const catalog = vi.hoisted(() => ({
  simulators: [] as Array<{
    id: string;
    label: string;
    version: string | null;
    revision: string | null;
  }>,
}));

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ costingsEnabled: settings.costingsEnabled }),
}));

vi.mock('@/contexts/EmbedContext', () => ({
  useEmbed: () => ({
    paths: embed.paths,
    pluginVersion: embed.pluginVersion,
    recipes: embed.recipes,
    answered: true,
    canDeploy: false,
    request: async () => { throw new Error('unavailable in this test'); },
    navigate: () => {},
  }),
}));

vi.mock('@/lib/hooks/useCatalog', () => ({
  useCatalog: () => ({ simulators: catalog.simulators }),
}));

vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ costings: capabilities.costings, recipes: capabilities.recipes }),
}));

vi.mock('@/lib/version', () => ({
  getVersionString: () => 'test',
  getShortCommit: () => 'deadbee',
}));

vi.mock('@/components/help/PageTourProvider', () => ({
  PageTourProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/help/HelpMenu', () => ({ HelpMenu: () => null }));

// The theme control is chrome, not navigation; AppShell only asks whether the
// console owns the scheme.
vi.mock('@/contexts/ThemeContext', () => ({
  useTheme: () => ({
    scheme: 'system',
    resolvedScheme: 'light',
    setScheme: () => {},
    canControlTheme: true,
  }),
}));

vi.mock('@/components/layout/ThemeToggle', () => ({ ThemeToggle: () => null }));

import { AppShell } from './AppShell';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  capabilities.costings = { available: true, reason: null };
  capabilities.recipes = { available: false, reason: null };
  settings.costingsEnabled = false;
  embed.paths = [];
  embed.pluginVersion = null;
  embed.recipes = null;
  catalog.simulators = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(<AppShell><div /></AppShell>));
}

function navLabels(): string[] {
  const nav = host.querySelector('nav[aria-label="Main navigation"]');
  return [...(nav?.querySelectorAll('a') ?? [])].map(
    (link) => link.querySelector('span')?.textContent?.trim() ?? '',
  );
}

describe('sidebar tools', () => {
  it('offers Hybrid savings when this deployment has a pricing service', async () => {
    await render();

    expect(navLabels()).toContain('Hybrid savings');
  });

  it('hides Hybrid savings when this deployment has none', async () => {
    capabilities.costings = {
      available: false,
      reason: 'This deployment has no pricing service configured.',
    };
    await render();

    // The page it opens reads prices from that service; there is nothing here
    // that could evaluate the workload instead. Settings carries the reason.
    expect(navLabels()).not.toContain('Hybrid savings');
    expect(navLabels()).toContain('GPU explorer');
  });
});

describe('Recipes in the sidebar', () => {
  const offer = { match: { available: true, reason: null }, liveReview: { available: false, reason: 'x' }, deployableTargets: [] };

  it('is offered only when the console said it has recipes, and right after Recommend sizing', async () => {
    embed.recipes = offer;
    await render();

    const labels = navLabels();
    expect(labels).toContain('Recipes');
    expect(labels.indexOf('Recipes')).toBe(labels.indexOf('Recommend sizing') + 1);
  });

  it('is offered when this deployment has a recipes service to browse, with no console at all', async () => {
    capabilities.recipes = { available: true, reason: null };
    await render();

    const labels = navLabels();
    expect(labels.indexOf('Recipes')).toBe(labels.indexOf('Recommend sizing') + 1);
    expect(host.querySelector('a[href="/recipes"]')).not.toBeNull();
  });

  it('is not a link to nowhere anywhere else', async () => {
    await render();

    expect(navLabels()).not.toContain('Recipes');
    expect(host.querySelector('a[href="/recipes"]')).toBeNull();
  });
});

describe('version footer', () => {
  it('keeps the site version in the sidebar, with no plugin line standalone', async () => {
    await render();

    expect(host.querySelector('[data-testid="version-strip"]')).toBeNull();
    expect(host.querySelector('[data-testid="version-footer"]')?.textContent)
      .toContain('ConfigIQ test · deadbee');
    expect(host.textContent).not.toContain('Plugin');
  });

  it('adds the plugin version to the sidebar footer when one was announced', async () => {
    // A framed page whose console offers no path gets its own chrome back,
    // footer included; the bundle it runs is still worth naming.
    embed.pluginVersion = '0.3.0';
    await render();

    expect(host.querySelector('[data-testid="version-footer"]')?.textContent)
      .toContain('Plugin 0.3.0');
  });

  it('draws the compact strip only once the console routes the page', async () => {
    embed.pluginVersion = '0.3.0';
    await render();

    // No offered path: the dashboard is not owning navigation, so the sidebar
    // (and its footer) is the one that shows, and a second strip would repeat it.
    expect(host.querySelector('[data-testid="version-strip"]')).toBeNull();

    embed.paths = ['/'];
    catalog.simulators = [{
      id: 'aisim', label: 'AISim', version: '1.2.3', revision: 'abcdef1234',
    }];
    await render();

    const strip = host.querySelector('[data-testid="version-strip"]');
    expect(strip?.textContent).toContain('ConfigIQ test · deadbee');
    expect(strip?.textContent).toContain('Plugin 0.3.0');
    expect(strip?.textContent).toContain('AISim 1.2.3 · abcdef1');
  });
});
