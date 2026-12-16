import React, { useEffect, useRef, useState } from 'react';
import { attachConfigiqAdapter } from './src/adapter';
import { createDeploymentOperations } from './src/operations';
import {
  HOME, TOOLS, consolePath, isCurrentEntry, sitePath, toolFor, type ConfigiqTool,
} from './src/tools';

declare const CONFIGIQ_URL: string;

/** The tool whose route mounted this page. */
function mountedTool(): ConfigiqTool {
  if (typeof window === 'undefined') return HOME;
  return toolFor(sitePath(window.location.pathname));
}

/**
 * One tool page: the site, at that tool's path.
 *
 * The console supplies the title and the navigation, so this renders only the
 * frame. The adapter is attached to the frame so the site can ask for
 * deployment operations, and so a cross-tool link inside the page moves the
 * console instead of leaving it behind.
 */
export default function ConfigIQPage() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [tool, setTool] = useState<ConfigiqTool>(mountedTool);

  // The console keys each route element by its own entry, so mounting already
  // reads the right tool. The listener keeps the frame honest for anything that
  // changes the location without a remount, such as the browser's back button.
  useEffect(() => {
    const sync = () => setTool(mountedTool());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  useEffect(() => {
    const node = frame.current;
    if (!node) return;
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
        node.src = `${CONFIGIQ_URL}${path}`;
        return;
      }
      const target = consolePath(path);
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    };
    const operations = createDeploymentOperations();
    const detach = attachConfigiqAdapter({
      frame: node,
      configiqOrigin: new URL(CONFIGIQ_URL).origin,
      getCapabilities: operations.capabilities,
      execute: operations.execute,
      entries: TOOLS.map(entry => entry.path),
      onNavigate: navigate,
    });
    return () => { detach(); operations.dispose(); };
  }, []);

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
      <iframe
        ref={frame}
        title={`ConfigIQ — ${tool.label}`}
        src={`${CONFIGIQ_URL}${tool.path}`}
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
    </div>
  );
}
