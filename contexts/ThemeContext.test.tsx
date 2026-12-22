// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider, useTheme } from "@/contexts/ThemeContext";
import {
  COLOR_SCHEME_STORAGE_KEY,
  DARK_THEME_CLASS,
  isColorScheme,
  resolveColorScheme,
} from "@/lib/theme/color-scheme";

describe("color-scheme helpers", () => {
  it("resolves the stored preference against the OS setting", () => {
    expect(resolveColorScheme("light", true)).toBe("light");
    expect(resolveColorScheme("dark", false)).toBe("dark");
    expect(resolveColorScheme("system", true)).toBe("dark");
    expect(resolveColorScheme("system", false)).toBe("light");
  });

  it("only accepts known preferences", () => {
    expect(isColorScheme("system")).toBe(true);
    expect(isColorScheme("dark")).toBe(true);
    expect(isColorScheme("solarized")).toBe(false);
    expect(isColorScheme(null)).toBe(false);
  });
});

describe("ThemeProvider", () => {
  let dark = false;
  let listeners: Array<() => void> = [];

  beforeEach(() => {
    dark = false;
    listeners = [];
    window.localStorage.clear();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("data-theme");

    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        get matches() {
          return dark;
        },
        media: "(prefers-color-scheme: dark)",
        addEventListener: (_event: string, listener: () => void) => {
          listeners.push(listener);
        },
        removeEventListener: (_event: string, listener: () => void) => {
          listeners = listeners.filter((entry) => entry !== listener);
        },
      })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mount(ownTheme = true) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    function Probe() {
      const { scheme, resolvedScheme, setScheme, canControlTheme } = useTheme();
      return (
        <button
          type="button"
          data-scheme={scheme}
          data-resolved={resolvedScheme}
          data-can-control={String(canControlTheme)}
          onClick={() => setScheme(scheme === "dark" ? "light" : "dark")}
        />
      );
    }

    act(() => {
      root.render(
        <ThemeProvider ownTheme={ownTheme}>
          <Probe />
        </ThemeProvider>,
      );
    });

    return { host, root, button: () => host.querySelector("button")! };
  }

  it("applies and persists an explicit preference", () => {
    const { root, button } = mount();
    expect(button().dataset.canControl).toBe("true");

    act(() => button().click());

    expect(button().dataset.scheme).toBe("dark");
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(true);
    expect(window.localStorage.getItem(COLOR_SCHEME_STORAGE_KEY)).toBe("dark");

    act(() => root.unmount());
  });

  it("follows the OS while the preference is system", () => {
    const { root, button } = mount();
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(false);

    dark = true;
    act(() => listeners.forEach((listener) => listener()));

    expect(button().dataset.resolved).toBe("dark");
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(true);

    act(() => root.unmount());
  });

  it("does not apply the OS scheme over a stored preference", () => {
    window.localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, "light");
    dark = true;
    const proto = Object.getPrototypeOf(document.documentElement.classList);
    const toggle = vi.spyOn(proto, "toggle");

    const { root, button } = mount();

    const darkWrites = toggle.mock.calls.filter(
      (call) => call[0] === DARK_THEME_CLASS && call[1] === true,
    );
    expect(darkWrites).toEqual([]);
    expect(button().dataset.scheme).toBe("light");
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(false);

    toggle.mockRestore();
    act(() => root.unmount());
  });

  it("mirrors a host theme instead of owning the class when embedded", () => {
    document.documentElement.classList.add(DARK_THEME_CLASS);
    const { root, button } = mount(false);

    expect(button().dataset.canControl).toBe("false");

    act(() => button().click());
    expect(button().dataset.scheme).toBe("system");
    expect(window.localStorage.getItem(COLOR_SCHEME_STORAGE_KEY)).toBeNull();

    act(() => root.unmount());
  });
});
