import React, { useEffect, useRef, useState } from 'react';
import { attachConfigiqAdapter } from './src/adapter';
import { createDeploymentOperations } from './src/operations';
import { bundlePublicPath, resolveSiteUrl } from './src/site-url';
import { sizingSearch } from './src/sizing-intent';
import {
  HOME, FRAME_ENTRIES, consolePath, isCurrentEntry, sitePath, toolFor, type ConfigiqTool,
} from './src/tools';

// Recipes runs in the dashboard origin, separate from the framed site's storage.
const RecipeSettings = React.lazy(() => import('./RecipeSettings'));

/** The site this bundle frames, as far as this page knows. */
type FramedSite =
  | { state: 'loading' }
  | { state: 'ready'; url: string }
  | { state: 'unreadable'; reason: string };

/** The tool whose route mounted this page. */
function mountedTool(): ConfigiqTool {
  if (typeof window === 'undefined') return HOME;
  const tool = toolFor(sitePath(window.location.pathname));
  return tool.path === '/recommend'
    ? { ...tool, path: tool.path + sizingSearch(window.location.search) }
    : tool;
}

/**
 * One tool page: the site, at that tool's path.
 *
 * Overview puts the dashboard-only Recipes entry before the site's tools.
 * The adapter is attached to the frame so the site can ask for
 * deployment operations, and so a cross-tool link inside the page moves the
 * console instead of leaving it behind.
 *
 * The same bundle is installed for every deployment, so the site's address is
 * read from `site.json` beside the bundle before the frame is rendered. An
 * unreadable file is shown rather than guessed at: framing the wrong site
 * inside a console that can deploy is worse than an empty page.
 */
export default function ConfigIQPage() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [tool, setTool] = useState<ConfigiqTool>(mountedTool);
  const [site, setSite] = useState<FramedSite>({ state: 'loading' });

  // The console keys each route element by its own entry, so mounting already
  // reads the right tool. The listener keeps the frame honest for anything that
  // changes the location without a remount, such as the browser's back button.
  useEffect(() => {
    const sync = () => setTool(mountedTool());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  useEffect(() => {
    let live = true;
    resolveSiteUrl(bundlePublicPath()).then(
      url => { if (live) setSite({ state: 'ready', url }); },
      (error: unknown) => {
        if (!live) return;
        setSite({
          state: 'unreadable',
          reason: error instanceof Error ? error.message : 'The plugin could not read its site configuration.',
        });
      },
    );
    return () => { live = false; };
  }, []);

  const siteUrl = site.state === 'ready' ? site.url : null;

  useEffect(() => {
    const node = frame.current;
    if (!node || !siteUrl) return;
    /**
     * Move the console to another ConfigIQ page.
     *
     * The dashboard owns the router, so this is the same navigation a click in
     * its own navigation performs: push the URL, then tell the router the
     * location changed. The routed page is what renders the new tool, so the
     * frame is never navigated behind the console's back — unless the console is
     * already on that entry, where only the frame can move.
     */
    const navigate = (path: string) => {
      if (isCurrentEntry(path, window.location.pathname)) {
        // An in-frame visit to a page the console has no entry for, then a link
        // back to the tool: no route would remount, so return the frame itself.
        node.src = `${siteUrl}${path}`;
        return;
      }
      const target = consolePath(path);
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    };
    const operations = createDeploymentOperations();
    const detach = attachConfigiqAdapter({
      frame: node,
      configiqOrigin: siteUrl,
      getCapabilities: operations.capabilities,
      execute: operations.execute,
      entries: FRAME_ENTRIES,
      onNavigate: navigate,
    });
    return () => { detach(); operations.dispose(); };
  }, [siteUrl]);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        // The console's page area owns the height. Growing as a flex item also
        // fills it when the route is laid out as a flex child, and the
        // percentage covers a host that gives it a definite height instead.
        flex: '1 1 auto',
        height: '100%',
        minHeight: 480,
      }}
    >
      {tool.path === HOME.path && (
        <a
          className="pf-v6-c-card pf-m-compact pf-m-clickable"
          href={consolePath('/recipes')}
          style={{ margin: '16px 24px 0', flexShrink: 0 }}
        >
          <span className="pf-v6-c-card__title">
            <span className="pf-v6-c-card__title-text">Recipes</span>
          </span>
          <span className="pf-v6-c-card__body">Browse deployment recipes for your cluster.</span>
        </a>
      )}
      {tool.path === '/settings' && (
        <React.Suspense fallback={null}><RecipeSettings /></React.Suspense>
      )}
      {siteUrl && !tool.native ? (
        <iframe
          ref={frame}
          title={`ConfigIQ — ${tool.label}`}
          src={`${siteUrl}${tool.path}`}
          referrerPolicy="no-referrer"
          allow="clipboard-write"
          style={{
            display: 'block',
            width: '100%',
            flex: '1 1 auto',
            minHeight: 0,
            border: 0,
            // No fill of its own: the host surface shows until the framed site paints,
            // which is the right colour in either host theme.
            background: 'transparent',
          }}
        />
      ) : site.state === 'unreadable' ? (
        <div
          role="alert"
          style={{
            margin: 'auto',
            maxWidth: 560,
            padding: 24,
            textAlign: 'center',
            fontFamily: 'var(--pf-t--global--font--family--body, "Red Hat Text", sans-serif)',
            color: 'var(--pf-t--global--text--color--regular, #151515)',
          }}
        >
          <p style={{ fontSize: 16, fontWeight: 600, margin: '0 0 8px' }}>
            ConfigIQ could not load its site address.
          </p>
          <p style={{ fontSize: 14, margin: 0, color: 'var(--pf-t--global--text--color--subtle, #3c3f42)' }}>
            {site.reason}
          </p>
        </div>
      ) : null}
    </div>
  );
}
