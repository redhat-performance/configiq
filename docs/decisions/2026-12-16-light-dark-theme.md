# Light, dark, and system color schemes

- **Date**: 2026-12-16
- **Status**: Accepted

## Context

ConfigIQ shipped with a dark masthead and sidebar over a light console. The
console itself had no theme switch, so users who work in a dark environment
either used a browser extension or accepted a bright page. The RHOAI dashboard
already solves this with a segmented System / Light / Dark toggle in the
masthead, and ConfigIQ is expected to sit inside that dashboard as a community
plugin later.

The light theme also had inconsistent surfaces. PatternFly's `Page` draws a
white inset container over a gray page frame. `AppShell` painted the frame gray
while several tool pages painted their `PageSection` gray, so the white
container interior turned gray and the white stopped at content height on
pages that left sections transparent. `--gc-bg-2` and friends were referenced
everywhere and defined nowhere, so literal fallbacks decided the result.

## Decision

### One canvas, white highlights

- The page canvas is `--gc-bg-2`; cards, tiles, and popovers are `--gc-bg`.
- `Page` uses `isContentFilled`; the page main container paints the canvas and
  the last section grows to fill the pane.
- `PageSection` is transparent app-wide. Pages cannot repaint the canvas.
- The PF inset container is flattened (no margins, border, radius, or shadow) so
  the canvas reaches the pane edges, including when embedded.
- `theme.css` defines the surface, border, and chart tokens once, in both
  schemes.

### System / Light / Dark

- A `ToggleGroup` with desktop, sun, and moon icons sits in the masthead,
  matching the RHOAI dashboard.
- The stored preference is `system`, `light`, or `dark` in `localStorage`
  (`configiq-color-scheme`). `system` follows `prefers-color-scheme` live.
- An inline boot script applies the resolved scheme (`pf-v6-theme-dark` on
  `<html>`, plus `color-scheme`) before first paint.
- `ThemeProvider` owns the preference and the DOM class. `theme.css` re-points
  `--gc-*` and the PF text/link tokens under `.pf-v6-theme-dark`.
- The dark masthead and sidebar stay dark in both schemes. They are chrome, and
  the theme only changes console surfaces.

### Embedding

`ThemeProvider` takes `ownTheme` (default `true`). With `ownTheme={false}` it
mirrors the host document's class through a `MutationObserver`, ignores
`setScheme`, and `ThemeToggle` renders nothing. `AppShell` adds `gc-embedded`,
which makes the page fill its pane (`height: 100%`) instead of the viewport.
The host integration therefore never fights over the class or the control.

A framed document also changes surfaces, not just scheme. The console's page
area is PatternFly's primary surface, and its own pages draw on the secondary
one with cards lifted to the primary one. Painting ConfigIQ's standalone canvas
inside that area made the frame a slightly different shade from the dashboard
around it, and a viewport-estimated frame height left a strip of the console's
surface showing below it. So `theme.css` re-points the `--gc-*` surfaces under
`html[data-framed]` to the PF secondary/primary tokens, and the plugin fills the
console's page area (`height: 100%`) instead of guessing the chrome height.

The boot script still applies the local scheme on every document, because it
runs in server-rendered HTML and cannot see the `ownTheme` prop. An embedded
host that passes `ownTheme={false}` should therefore set the framed document's
theme class before paint (for example through the embed protocol) so the first
frame matches; until it does, the frame follows the local stored/OS preference
until the host changes the class.

## Consequences

- Dark mode works by changing tokens, not by branching in components. New UI
  must use `--gc-*` tokens and transparent sections.
- Raw hex surfaces are a bug: they will stay light in dark mode. Use
  `--gc-bg`, `--gc-bg-2`, `--gc-border`, and the status tokens.
- Charts need tokenized axes, grids, and label colors; raw `#151515` or `#fff`
  in SVG is only acceptable on intentionally dark tiles (flip-card backs).
- Filled controls keep the strong brand blue (`--gc-link-fill`) with white
  labels; `--gc-link` is the pale dark-mode text/link color and is not a
  background for white text.
- The preference is per browser, not per account.
- The boot script duplicates the resolution rule. Keep it in sync with
  `resolveColorScheme` in `lib/theme/color-scheme.ts` when the vocabulary
  changes.
