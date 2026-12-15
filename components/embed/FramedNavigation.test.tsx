// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FramedNavigation } from './FramedNavigation';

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
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.consoleNav;
});

async function show(paths: string[]) {
  embed.useEmbed.mockReturnValue({ paths, navigate });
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
    expect(document.documentElement.dataset.consoleNav).toBeUndefined();
    const event = await clickLink('/predict');
    expect(navigate).not.toHaveBeenCalled();
    // The frame's own link handler still runs, so the page keeps working.
    expect(event.defaultPrevented).toBe(false);
  });

  it('renders content only once the dashboard advertises an entry', async () => {
    await show(['/', '/predict']);
    expect(document.documentElement.dataset.consoleNav).toBe('1');
    // A console that stops answering gives the site its chrome back.
    await show([]);
    expect(document.documentElement.dataset.consoleNav).toBeUndefined();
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
