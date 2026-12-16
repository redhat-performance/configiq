// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHROME_REVEAL_MS, FramedNavigation } from './FramedNavigation';

const embed = vi.hoisted(() => ({ useEmbed: vi.fn() }));
vi.mock('@/contexts/EmbedContext', () => embed);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const navigate = vi.fn();

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  navigate.mockReset();
  window.history.replaceState({}, '', '/docs/user-scenarios');
  delete document.documentElement.dataset.consoleNav;
  delete document.documentElement.dataset.standaloneChrome;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  delete document.documentElement.dataset.consoleNav;
  delete document.documentElement.dataset.standaloneChrome;
});

async function show(paths: string[], answered = true) {
  embed.useEmbed.mockReturnValue({ paths, answered, navigate });
  await act(async () => root.render(<FramedNavigation />));
}

/** Click a link the page renders, the way a user click reaches the document. */
async function clickLink(href: string, init: MouseEventInit = {}) {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.textContent = href;
  document.body.append(anchor);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  await act(async () => { anchor.dispatchEvent(event); });
  anchor.remove();
  return event;
}

describe('framed navigation', () => {
  it('leaves a page without entries entirely alone', async () => {
    await show([]);
    const event = await clickLink('/predict');
    expect(navigate).not.toHaveBeenCalled();
    // The frame's own link handler still runs, so the page keeps working.
    expect(event.defaultPrevented).toBe(false);
  });

  it('claims nothing before the dashboard answers', async () => {
    await show([], false);
    // The pre-paint script already hid the chrome; an unanswered handshake is
    // not a reason to reveal it again.
    expect(document.documentElement.dataset.consoleNav).toBeUndefined();
    expect(document.documentElement.dataset.standaloneChrome).toBeUndefined();
  });

  it('gives the chrome back when the dashboard offers no entries', async () => {
    vi.useFakeTimers();
    await show(['/', '/predict']);
    expect(document.documentElement.dataset.consoleNav).toBe('1');
    expect(document.documentElement.dataset.standaloneChrome).toBeUndefined();
    // The console went quiet, or predates per-tool routes: the site's own
    // sidebar is the only way to reach another tool, so it comes back.
    await show([]);
    expect(document.documentElement.dataset.consoleNav).toBeUndefined();
    await act(async () => { vi.advanceTimersByTime(CHROME_REVEAL_MS); });
    expect(document.documentElement.dataset.standaloneChrome).toBe('1');
    // And an offer that arrives late takes it away again.
    await show(['/', '/predict']);
    expect(document.documentElement.dataset.standaloneChrome).toBeUndefined();
    expect(document.documentElement.dataset.consoleNav).toBe('1');
  });

  it('hands an advertised cross-tool link to the console', async () => {
    await show(['/', '/predict']);
    const event = await clickLink('/predict');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/predict');
    // The frame must not also navigate to the page the console is replacing.
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves a link to the page the frame is already showing alone', async () => {
    window.history.replaceState({}, '', '/docs');
    await show(['/', '/docs']);
    // The console route would not change, and neither would the frame.
    const event = await clickLink('/docs');
    expect(navigate).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('returns to the tool itself when the console is already on that entry', async () => {
    await show(['/', '/docs']);
    const event = await clickLink('/docs');
    // The console route would not change, so the frame navigates instead.
    expect(navigate).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('keeps page state, other origins, odd encodings and modified clicks in the frame', async () => {
    await show(['/', '/docs', '/predict']);
    for (const [href, init] of [
      ['/docs#section', {}],
      ['/docs?tab=built', {}],
      // An empty delimiter is still page state.
      ['/predict?', {}],
      ['/predict#', {}],
      ['#', {}],
      ['https://example.com/predict', {}],
      ['//example.com/predict', {}],
      ['/predict', { metaKey: true }],
      ['/predict', { button: 1 }],
      // A prefix that normalizes to an offered path is still a page link the
      // console never offered, and so is an encoded one.
      ['/unused/../predict', {}],
      ['/unused/%2e%2e/predict', {}],
      ['\\predict', {}],
      ['predict', {}],
    ] as [string, MouseEventInit][]) {
      await clickLink(href, init);
    }
    expect(navigate).not.toHaveBeenCalled();
  });
});
