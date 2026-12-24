// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const embed = vi.hoisted(() => ({ pluginVersion: null as string | null }));

const catalog = vi.hoisted(() => ({
  simulators: [] as Array<{
    id: string;
    label: string;
    version: string | null;
    revision: string | null;
  }>,
  isLoading: false,
  error: null as string | null,
}));

vi.mock('@/contexts/EmbedContext', () => ({
  useEmbed: () => ({ pluginVersion: embed.pluginVersion }),
}));

vi.mock('@/lib/hooks/useCatalog', () => ({
  useCatalog: () => ({
    simulators: catalog.simulators,
    isLoading: catalog.isLoading,
    error: catalog.error,
  }),
}));

vi.mock('@/lib/version', () => ({
  getVersionString: () => 'v0.5.4',
  getShortCommit: () => '40bb0f1',
}));

import { VersionsPanel } from './VersionsPanel';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  embed.pluginVersion = null;
  catalog.simulators = [];
  catalog.isLoading = false;
  catalog.error = null;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(<VersionsPanel />));
}

describe('VersionsPanel', () => {
  it('lists the site and each simulator with its short revision', async () => {
    catalog.simulators = [
      { id: 'aisim', label: 'AISim', version: 'v0.15.0', revision: '5be17f8dead' },
      { id: 'blis', label: 'BLIS', version: null, revision: null },
    ];
    await render();

    expect(host.querySelector('h2')?.textContent).toBe('Versions');
    expect(host.textContent).toContain('ConfigIQv0.5.4 · 40bb0f1');
    expect(host.textContent).toContain('AISimv0.15.0 · 5be17f8');
    expect(host.textContent).toContain('BLISversion unavailable');
    expect(host.textContent).not.toContain('Plugin');
  });

  it('adds the plugin version when the dashboard announced one', async () => {
    embed.pluginVersion = '0.4.0';
    await render();

    expect(host.textContent).toContain('Plugin0.4.0');
  });

  it('explains loading, failed loads, and an empty catalog', async () => {
    catalog.isLoading = true;
    await render();
    expect(host.textContent).toContain('Loading simulator versions…');

    catalog.isLoading = false;
    catalog.error = 'Catalog fetch failed (503)';
    await render();
    expect(host.textContent).toContain('Could not load simulator versions: Catalog fetch failed (503)');
    expect(host.textContent).not.toContain('No simulators reported by the server.');

    catalog.error = null;
    await render();
    expect(host.textContent).toContain('No simulators reported by the server.');
  });
});
