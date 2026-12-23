/**
 * Where the framed site lives.
 *
 * One bundle is built and published to every deployment, so it cannot name a
 * site at build time. The chart mounts `site.json` beside the bundle, and this
 * module reads that file through the same path the browser used to load the
 * remote itself: the dashboard proxies `/_mf/<remote>/` to the plugin Service,
 * so `site.json` sits next to `remoteEntry.js` without a second host and
 * without a build per site.
 *
 * The value is an exact HTTPS origin. A path, query, credentials or a plain
 * HTTP URL is rejected: the frame's origin is what the embed protocol compares
 * byte for byte, and the dashboard is already served over HTTPS.
 */

import { recipesServiceFrom, type RecipesService } from './recipes';

declare const __webpack_public_path__: string | undefined;

export const SITE_CONFIG_FILE = 'site.json';

interface SiteConfig {
  url?: unknown;
  recipes?: unknown;
}

/** The path this bundle was loaded from, as webpack recorded it. */
export function bundlePublicPath(): string {
  // `output.publicPath: 'auto'` resolves this from the script the dashboard
  // loaded, so it stays on the dashboard origin. Outside webpack — a unit test,
  // a server render — the name is simply not defined.
  return typeof __webpack_public_path__ === 'string' ? __webpack_public_path__ : '';
}

/** An exact HTTPS origin, or null when the value is anything else. */
export function validSiteUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    return url.origin === value ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The file's URL, beside the bundle.
 *
 * Webpack sets the public path from the script the dashboard loaded, so the
 * request stays on the dashboard origin and is proxied to the plugin Service.
 */
export function siteConfigUrl(publicPath: string): string {
  if (!publicPath) {
    throw new Error(
      'The plugin bundle has no public path, so it cannot find site.json beside itself.',
    );
  }
  // Webpack's automatic path already ends in a slash; a caller that trimmed it
  // would otherwise land one directory up.
  const base = publicPath.endsWith('/') ? publicPath : `${publicPath}/`;
  return new URL(SITE_CONFIG_FILE, base).toString();
}

/** What `site.json` tells this bundle: the site it frames, and optionally where recipes run. */
export interface SiteSettings {
  url: string;
  /** The recipes service's namespace and name, validated, or null when absent or malformed. */
  recipes: RecipesService | null;
}

/** Read and validate the site this bundle should frame. */
export async function resolveSiteUrl(
  publicPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  return (await resolveSiteSettings(publicPath, fetchImpl)).url;
}

/**
 * The same file, with the optional recipes block. A malformed block is ignored,
 * because a page that cannot trust it is a page without recipes, not a page that
 * cannot frame its site.
 */
export async function resolveSiteSettings(
  publicPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SiteSettings> {
  const url = siteConfigUrl(publicPath);
  const response = await fetchImpl(url, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`The site configuration at ${url} returned ${response.status}.`);
  }
  const body = (await response.json()) as SiteConfig;
  const site = validSiteUrl(body.url);
  if (!site) {
    throw new Error(
      `The site configuration at ${url} does not name an exact HTTPS origin.`,
    );
  }
  return { url: site, recipes: recipesServiceFrom(body.recipes) };
}
