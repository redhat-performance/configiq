// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ costingsEnabled: false }));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ costingsEnabled: settings.costingsEnabled }),
}));

import HomePage from './page';
import { HybridSavingsIcon } from '@/components/layout/tool-icons';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
