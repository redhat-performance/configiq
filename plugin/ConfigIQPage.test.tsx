// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ConfigIQPage from './ConfigIQPage';

/**
 * The frame fills the console's page area.
 *
 * A viewport-based height — the viewport minus an assumed amount of console
 * chrome — leaves a strip of the console's own surface showing below the frame
 * whenever the real chrome differs from the guess. The page therefore asks its
 * container for the space instead of estimating it, and the frame takes what the
 * wrapper has.
 */
describe('ConfigIQPage', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('CONFIGIQ_URL', 'https://configiq.example');
    // Kept detached: happy-dom only tries to load a frame that joins a document,
    // and this test reads attributes rather than the framed page.
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('fills its page area instead of guessing the viewport height', () => {
    act(() => root.render(<ConfigIQPage />));

    const wrapper = host.firstElementChild;
    const frame = wrapper?.querySelector('iframe');
    expect(wrapper).toBeInstanceOf(HTMLDivElement);
    expect(frame).toBeInstanceOf(HTMLIFrameElement);
    expect((wrapper as HTMLDivElement).style.height).toBe('100%');
    expect((frame as HTMLIFrameElement).style.height).toBe('');
    expect((frame as HTMLIFrameElement).style.flex).toBe('1 1 auto');
    expect((frame as HTMLIFrameElement).style.minHeight).toBe('0');
    expect((frame as HTMLIFrameElement).style.background).toBe('transparent');
  });
});
