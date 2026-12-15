'use client';

import { useEffect } from 'react';
import { useEmbed } from '@/contexts/EmbedContext';
import { sitePathSchema } from '../../shared/embed-protocol/protocol';

/**
 * Let the dashboard own the chrome and the navigation, when it has one to own.
 *
 * The console offers the site paths it has an entry for. With entries, the site
 * renders its content and nothing else, and a cross-tool link is handed to the
 * console so its route — not the frame — moves. Without entries (a bundle that
 * predates this, or a console that listed none), the site keeps its own
 * masthead and sidebar: framing alone must not take away the only way to reach
 * another page.
 *
 * Nothing here grants anything: deployment controls are gated by the pinned
 * capability handshake, and this only reacts to a path the dashboard offered.
 */
export function FramedNavigation() {
  const { paths, navigate } = useEmbed();

  // Presentation only, and only while the console has entries. It is an
  // attribute rather than a prop so the stylesheet owns the layout, and it is
  // removed again if the console stops answering.
  useEffect(() => {
    const root = document.documentElement;
    if (paths.length === 0) {
      delete root.dataset.consoleNav;
      return;
    }
    root.dataset.consoleNav = '1';
    return () => { delete root.dataset.consoleNav; };
  }, [paths]);

  useEffect(() => {
    if (paths.length === 0) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target !== '' && anchor.target !== '_self') return;
      if (anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href') ?? '';
      // The same rule the console and the site use for a site path, applied to
      // the attribute rather than a parsed URL: parsing first would normalize
      // `/x/../predict` into an offered path, and a scheme, host, backslash or
      // page state (including a bare `?` or `#`) is not a console route either.
      const path = sitePathSchema.safeParse(href);
      if (!path.success) return;
      if (!paths.includes(path.data)) return;
      // Already showing that page: the click needs nothing from the console.
      if (window.location.pathname === path.data) return;
      // Already inside this tool, on a page with no entry of its own: the
      // console is on the same entry, so moving it would be a no-op and the
      // frame must return to the tool's own page itself.
      if (window.location.pathname.startsWith(`${path.data}/`)) return;
      // Capture: Next's own link handler runs on the anchor, and must not also
      // navigate the frame the dashboard is about to replace.
      event.preventDefault();
      event.stopPropagation();
      navigate(path.data);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [paths, navigate]);

  return null;
}
