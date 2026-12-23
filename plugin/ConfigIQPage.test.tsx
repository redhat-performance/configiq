// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ resolveSiteUrl: vi.fn() }));

vi.mock('./src/site-url', () => ({
  bundlePublicPath: () => 'https://dashboard.example/_mf/configiq/',
  resolveSiteUrl: mocks.resolveSiteUrl,
}));

import ConfigIQPage from './ConfigIQPage';

/**
 * The frame fills the console's page area, and frames the site the bundle was
 * told to frame rather than one compiled into it.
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

  const render = async () => {
    await act(async () => root.render(<ConfigIQPage />));
  };

  beforeEach(() => {
    mocks.resolveSiteUrl.mockReset();
    mocks.resolveSiteUrl.mockResolvedValue('https://configiq.example');
    // Kept detached: happy-dom only tries to load a frame that joins a document,
    // and this test reads attributes rather than the framed page.
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    window.history.replaceState({}, '', '/');
  });

  it('fills its page area instead of guessing the viewport height', async () => {
    await render();

    const wrapper = host.firstElementChild as HTMLDivElement;
    const frame = wrapper?.querySelector('iframe') as HTMLIFrameElement;
    expect(wrapper).toBeInstanceOf(HTMLDivElement);
    expect(frame).toBeInstanceOf(HTMLIFrameElement);

    // The wrapper is the column that asks its container for the space, with a
    // floor so a very short pane still shows a usable frame.
    expect(wrapper.style.display).toBe('flex');
    expect(wrapper.style.flexDirection).toBe('column');
    expect(wrapper.style.flex).toBe('1 1 auto');
    expect(wrapper.style.height).toBe('100%');
    expect(wrapper.style.minHeight).toBe('480px');

    // The frame takes the rest of the wrapper and never imposes its own height.
    expect(frame.style.height).toBe('');
    expect(frame.style.flex).toBe('1 1 auto');
    expect(frame.style.minHeight).toBe('0');
    expect(frame.style.background).toBe('transparent');
  });

  it('puts native Recipes before the framed tools on Overview without a handshake', async () => {
    window.history.replaceState({}, '', '/configiq');
    await render();

    const [first, frame] = host.querySelectorAll('a, iframe');
    expect(first?.getAttribute('href')).toBe('/configiq/recipes');
    expect(first?.textContent).toContain('Recipes');
    expect(frame?.getAttribute('src')).toBe('https://configiq.example/');
  });

  it('frames the resolved site at the mounted tool path', async () => {
    window.history.replaceState({}, '', '/configiq/predict');
    await render();

    const frame = host.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.src).toBe('https://configiq.example/predict');
    expect(host.querySelector('a[href="/configiq/recipes"]')).toBeNull();
    // Read beside the bundle, never compiled in: one image serves every install.
    expect(mocks.resolveSiteUrl).toHaveBeenCalledWith('https://dashboard.example/_mf/configiq/');
  });

  it('says why it cannot frame anything instead of guessing a site', async () => {
    window.history.replaceState({}, '', '/configiq/');
    mocks.resolveSiteUrl.mockRejectedValue(new Error('The site configuration at https://dashboard.example/_mf/configiq/site.json returned 404.'));
    await render();

    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('a[href="/configiq/recipes"]')).not.toBeNull();
    const alert = host.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain('could not load its site address');
    expect(alert.textContent).toContain('returned 404');
  });
});
