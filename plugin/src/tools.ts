/**
 * The pages this plugin adds to the console's navigation.
 *
 * One entry per site path, in the order the console shows them. The console
 * route is derived from the site path rather than written twice, so a link, its
 * route and the path the dashboard advertises to the framed site cannot drift
 * apart: adding a tool adds all three.
 */
export interface ConfigiqTool {
  /**
   * The console's navigation label.
   *
   * Usually the site page's own title, but the landing page is "Overview" here:
   * the console already has a Home, and two entries called Home in one sidebar
   * would point at different places.
   */
  label: string;
  /** Relative console path, also the site path for framed tools. */
  path: string;
  native?: boolean;
}

/** Every console route for this plugin lives under one prefix. */
export const CONSOLE_BASE = '/configiq';

export const TOOLS: readonly ConfigiqTool[] = [
  { label: 'Overview', path: '/' },
  { label: 'Recipes', path: '/recipes', native: true },
  { label: 'Recommend sizing', path: '/recommend' },
  { label: 'Predict performance', path: '/predict' },
  { label: 'KV cache calculator', path: '/kv-cache' },
  { label: 'Saved results', path: '/compare' },
  { label: 'Simulator scorecard', path: '/validation/scorecard' },
  { label: 'Hybrid savings', path: '/hybrid-savings' },
  { label: 'GPU explorer', path: '/gpu-explorer' },
  { label: 'Settings', path: '/settings' },
  { label: 'Cost sources', path: '/sources' },
  { label: 'Documentation', path: '/docs' },
];

// Only real site routes belong in the iframe navigation offer.
export const FRAME_ENTRIES = TOOLS.filter(tool => !tool.native).map(tool => tool.path);

/** The site path the plugin shows when nothing more specific applies. */
export const HOME: ConfigiqTool = TOOLS[0]!;

/** The console route that renders one site path. */
export function consolePath(path: string): string {
  return path === '/' ? CONSOLE_BASE : `${CONSOLE_BASE}${path}`;
}

/** The site path a console route renders, recovered from the mounted URL. */
export function sitePath(pathname: string): string {
  if (!pathname.startsWith(CONSOLE_BASE)) return HOME.path;
  const rest = pathname.slice(CONSOLE_BASE.length);
  if (rest === '' || rest === '/') return HOME.path;
  return rest.endsWith('/') ? rest.slice(0, -1) : rest;
}

/** The tool for a site path, or the home page for one that has no entry. */
export function toolFor(path: string): ConfigiqTool {
  return TOOLS.find(tool => tool.path === path) ?? HOME;
}

/**
 * Whether the console already shows `path`'s entry.
 *
 * A page can link back to the tool it belongs to after visiting a page the
 * console has no entry for — the site's own home page offers a few. The console
 * is still on that entry, so pushing its route again would remount nothing and
 * would leave the frame on the page it is trying to leave; the frame has to
 * return to the tool itself instead.
 */
export function isCurrentEntry(path: string, pathname: string): boolean {
  return consolePath(path) === pathname;
}
