/**
 * Color-scheme vocabulary shared by the theme provider, the masthead toggle,
 * and the pre-paint boot script.
 *
 * The app stores the user's *preference* ("system" | "light" | "dark") and
 * derives the *resolved* scheme ("light" | "dark") from it. PatternFly dark
 * mode is a single class on the document element, so applying a scheme is the
 * only thing that touches the DOM.
 */

export type ColorScheme = "system" | "light" | "dark";
export type ResolvedColorScheme = "light" | "dark";

export const COLOR_SCHEMES: readonly ColorScheme[] = ["system", "light", "dark"];

/** localStorage key for the user's preference. */
export const COLOR_SCHEME_STORAGE_KEY = "configiq-color-scheme";

/** PatternFly's dark-theme class on the document element. */
export const DARK_THEME_CLASS = "pf-v6-theme-dark";

export function isColorScheme(value: unknown): value is ColorScheme {
  return value === "system" || value === "light" || value === "dark";
}

export function resolveColorScheme(
  scheme: ColorScheme,
  prefersDark: boolean,
): ResolvedColorScheme {
  if (scheme === "system") {
    return prefersDark ? "dark" : "light";
  }
  return scheme;
}

/** Read the stored preference without throwing in private-mode or SSR. */
export function readStoredColorScheme(): ColorScheme | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(COLOR_SCHEME_STORAGE_KEY);
    return isColorScheme(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function writeStoredColorScheme(scheme: ColorScheme): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, scheme);
  } catch {
    // Storage can be unavailable (private mode, blocked cookies). The
    // in-memory preference still works for this session.
  }
}

/**
 * Apply a resolved scheme to the document.
 *
 * `color-scheme` is set as well so native widgets (scrollbars, form controls)
 * follow the theme instead of staying light in dark mode.
 */
export function applyResolvedColorScheme(
  resolved: ResolvedColorScheme,
  root: HTMLElement = document.documentElement,
): void {
  root.classList.toggle(DARK_THEME_CLASS, resolved === "dark");
  root.style.colorScheme = resolved;
  root.dataset.theme = resolved;
}

/**
 * Inline script that runs before first paint so a stored dark preference does
 * not flash a light page. Keep in sync with `resolveColorScheme`; it is written
 * without imports because it must be a self-contained string.
 */
export const themeBootScript = `(function(){try{
var key=${JSON.stringify(COLOR_SCHEME_STORAGE_KEY)};
var darkClass=${JSON.stringify(DARK_THEME_CLASS)};
var stored=window.localStorage.getItem(key);
var scheme=(stored==="light"||stored==="dark"||stored==="system")?stored:"system";
var dark=scheme==="dark"||(scheme==="system"&&window.matchMedia("(prefers-color-scheme: dark)").matches);
var root=document.documentElement;
root.classList.toggle(darkClass,dark);
root.style.colorScheme=dark?"dark":"light";
root.dataset.theme=dark?"dark":"light";
}catch(e){}})();`;
