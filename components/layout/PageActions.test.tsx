// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageActions } from './PageActions';
import { TourButton } from '@/components/help/TourButton';
import { PageTourContext, type PageTourContextValue } from '@/components/help/PageTourProvider';
import { HELP_TOURS } from '@/lib/help/tours';

type ObserverCallback = (entries: Array<{ intersectionRatio: number }>) => void;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let report: ObserverCallback | null = null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  report = null;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: ObserverCallback) { report = callback; }
    observe() {}
    disconnect() {}
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const tourValue: PageTourContextValue = {
  tour: HELP_TOURS[0],
  showTour: false,
  startTour: () => {},
  completeTour: () => {},
};

function renderActions() {
  return act(async () => {
    root.render(
      <PageTourContext.Provider value={tourValue}>
        <PageActions>
          <button type="button">Save result</button>
          <TourButton />
        </PageActions>
      </PageTourContext.Provider>,
    );
  });
}

describe('PageActions', () => {
  it('groups its children under one named region', async () => {
    await renderActions();

    const group = container.querySelector('[role="group"]');
    expect(group?.getAttribute('aria-label')).toBe('Page actions');
    expect(group?.textContent).toContain('Save result');
  });

  it('keeps the tour label until the group is pinned, then shrinks only the tour', async () => {
    await renderActions();
    expect(container.textContent).toContain('Take a tour');

    await act(async () => report?.([{ intersectionRatio: 0.9 }]));

    expect(container.textContent).not.toContain('Take a tour');
    expect(container.querySelector('button[aria-label="Take a tour"]')).not.toBeNull();
    expect(container.textContent).toContain('Save result');

    await act(async () => report?.([{ intersectionRatio: 1 }]));
    expect(container.textContent).toContain('Take a tour');
  });

  it('renders without IntersectionObserver', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    await renderActions();

    expect(container.textContent).toContain('Take a tour');
  });
});
