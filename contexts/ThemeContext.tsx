"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  applyResolvedColorScheme,
  DARK_THEME_CLASS,
  readStoredColorScheme,
  resolveColorScheme,
  writeStoredColorScheme,
  type ColorScheme,
  type ResolvedColorScheme,
} from "@/lib/theme/color-scheme";

interface ThemeContextValue {
  /** The user's stored preference. */
  scheme: ColorScheme;
  /** What that preference resolves to right now. */
  resolvedScheme: ResolvedColorScheme;
  /** Change the preference. No-op when the host owns the theme. */
  setScheme: (scheme: ColorScheme) => void;
  /** False when the app is embedded and the host decides the color scheme. */
  canControlTheme: boolean;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

/**
 * Own the color scheme for the document.
 *
 * When ConfigIQ runs standalone it reads/writes the stored preference and
 * applies `pf-v6-theme-dark` itself. When embedded in a host such as the RHOAI
 * dashboard, pass `ownTheme={false}`: the provider then mirrors the host's
 * class instead of applying one, and the masthead hides its toggle. Keeping
 * that switch here means the host integration never has to own (or fight over)
 * the class or the control.
 */
export function ThemeProvider({
  children,
  ownTheme = true,
}: {
  children: React.ReactNode;
  ownTheme?: boolean;
}) {
  const [scheme, setSchemeState] = useState<ColorScheme>("system");
  const [resolvedScheme, setResolvedScheme] =
    useState<ResolvedColorScheme>("light");
  // The stored preference has to be read before the first class write, or a
  // stored light preference on a dark OS would let this effect apply the OS
  // value over what the boot script already painted.
  const [storedReady, setStoredReady] = useState(false);

  // Pick up a stored preference after hydration. The boot script has already
  // applied it, so this only aligns the toggle's selected segment.
  useEffect(() => {
    if (ownTheme) {
      const stored = readStoredColorScheme();
      if (stored) setSchemeState(stored);
    }
    setStoredReady(true);
  }, [ownTheme]);

  // Standalone: apply the preference and follow the OS while on "system".
  useEffect(() => {
    if (!ownTheme || !storedReady || typeof window === "undefined") return;

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => {
      const next = resolveColorScheme(scheme, media.matches);
      setResolvedScheme(next);
      applyResolvedColorScheme(next);
    };

    update();
    if (scheme !== "system") return;

    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [scheme, storedReady, ownTheme]);

  // Embedded: mirror whatever the host put on the document element.
  useEffect(() => {
    if (ownTheme || typeof document === "undefined") return;

    const root = document.documentElement;
    const read = () =>
      setResolvedScheme(
        root.classList.contains(DARK_THEME_CLASS) ? "dark" : "light",
      );

    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [ownTheme]);

  const setScheme = useCallback(
    (next: ColorScheme) => {
      if (!ownTheme) return;
      setSchemeState(next);
      writeStoredColorScheme(next);
    },
    [ownTheme],
  );

  const value = useMemo(
    () => ({ scheme, resolvedScheme, setScheme, canControlTheme: ownTheme }),
    [scheme, resolvedScheme, setScheme, ownTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used inside a ThemeProvider");
  }
  return context;
}
