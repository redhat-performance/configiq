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
}));

const settings = vi.hoisted(() => ({ costingsEnabled: false }));

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ costingsEnabled: settings.costingsEnabled }),
}));

vi.mock('@/lib/hooks/useCatalog', () => ({
  useCatalog: () => ({ simulators: [] }),
}));

vi.mock('@/lib/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ costings: capabilities.costings }),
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
  settings.costingsEnabled = false;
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
