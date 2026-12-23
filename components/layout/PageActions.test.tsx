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
let wide = true;
let onBreakpoint: (() => void) | null = null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  report = null;
  wide = true;
  onBreakpoint = null;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: ObserverCallback) { report = callback; }
    observe() {}
    disconnect() { report = null; }
  });
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return wide; },
    addEventListener: (_type: string, listener: () => void) => { onBreakpoint = listener; },
    removeEventListener: () => { onBreakpoint = null; },
  }));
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

  it('keeps keyboard focus on the tour button when the group pins', async () => {
    await renderActions();
    const before = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent === 'Take a tour')!;
    before.focus();
    expect(document.activeElement).toBe(before);

    await act(async () => report?.([{ intersectionRatio: 0.9 }]));

    const after = container.querySelector<HTMLButtonElement>('button[aria-label="Take a tour"]')!;
    expect(after).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it('closes an open tour tooltip when the group unpins', async () => {
    vi.useFakeTimers();
    try {
      await renderActions();
      await act(async () => report?.([{ intersectionRatio: 0.9 }]));
      const tour = container.querySelector<HTMLButtonElement>('button[aria-label="Take a tour"]')!;

      await act(async () => {
        tour.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

      await act(async () => report?.([{ intersectionRatio: 1 }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(container.textContent).toContain('Take a tour');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not report pinned below the sticky breakpoint', async () => {
    wide = false;
    await renderActions();

    expect(report).toBeNull();
    expect(container.textContent).toContain('Take a tour');
  });

  it('clears pinned when the viewport narrows below the breakpoint', async () => {
    await renderActions();
    await act(async () => report?.([{ intersectionRatio: 0.9 }]));
    expect(container.textContent).not.toContain('Take a tour');

    wide = false;
    await act(async () => onBreakpoint?.());

    expect(container.textContent).toContain('Take a tour');
  });

  it('renders without IntersectionObserver', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    await renderActions();

    expect(container.textContent).toContain('Take a tour');
  });
});
