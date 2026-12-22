# ADR: Page width follows the app shell

**Date**: 2026-11-30
**Status**: Accepted

## Context

Page-level widths had drifted into four different values: eight tool pages
repeated `max-width: 1920px`, Settings capped its form at `860px`, Cost sources
at `900px`, and the documentation at `1180px`. The numbers looked like a layout
system but were copied per page, so every new page had to choose another one.
Settings is the clearest example: it was narrow next to the tools, and the
"fix" was to replace `860px` with a ninth copy of `1920px`.

The values also conflated two different intents:

- **Fill the available width.** A block element already does this. Adding
  `max-width: 1920px` changes nothing at a 1920px viewport, where the content
  area is already narrower than 1920px after the navigation. The cap only binds
  on ultra-wide displays, so most of the time it is "no maximum" written as a
  magic number.
- **Keep a readable measure.** Prose and forms benefit from a line-length cap.
  That is a property of the content column, not of the page shell.

Because the width lived on the page root, making a header use the full card
meant overriding it with positional selectors such as `.sectionHead > div`,
which tied a style to markup order. The page root was doing two jobs — outer
width and inner layout — and doing neither explicitly.

## Decision

**A page root fills the app shell and owns padding, not width.** No page module
sets a pixel `max-width` on its page root. The shell (viewport minus the
navigation) is the only outer bound; normal block layout is the width rule.
`100%` is the explicit form when a width must be stated; `100vw` is not, because
it ignores the sidebar and the scrollbar.

**Readable measures belong to content, not pages.** If a paragraph, form, or
table needs a shorter line, set the measure on that element (`ch` is preferred)
or use an inner grid. Do not reintroduce a page-level column.

**There are no page-specific width exceptions.** Documentation, Cost sources,
and Settings follow the same rule as the sizing tools. If full-width prose
proves hard to read, the remedy is a measure on the prose column, decided and
reviewed on its own, not a hidden page cap.

**A global cap, if one is ever wanted, is one token.** An ultra-wide maximum
would be defined once in `app/globals.css` and referenced by every page. A
literal repeated in page modules is not a system rule.

**The rule is enforced.** `lib/page-width.test.ts` reads every
`app/**/*.module.css` and fails if a `.page` rule declares a pixel
`max-width`. The ADR is the rationale; the test is what keeps it true.

## Consequences

- Every page shares one content width, so a new page makes no width decision
  and cannot drift to a new number.
- The pages use the space the shell gives them on wide displays. If an
  individual content block becomes hard to scan, that shows up as a content
  measure in review rather than a page cap.
- Ultra-wide screens are intentionally unconstrained at the page level. That is
  a deliberate trade for consistency; the token escape hatch exists if the
  product later wants a shared maximum.
- Positional selectors used only to undo a page cap (`.sectionHead > div`,
  `.assumptionsHead > div`) are replaced by named classes, so the markup can
  change without silently changing the layout.

## Alternatives considered

- **Keep `1920px` on every page.** Rejected: it is a repeated number with no
  stated intent, it mostly does nothing, and it already produced four different
  values. Consistency by copy is not consistency.
- **Use `width: 100vw` everywhere.** Rejected: the viewport includes the
  navigation and the scrollbar, so pages overflow or sit under the sidebar.
- **Define one `1920px` token and keep the cap.** Rejected as the default: the
  intent is to fill the shell, and a cap is a different decision. The token
  remains available if a shared ultra-wide maximum is wanted later.
- **Keep per-page caps.** Rejected: this is the status quo that drifted.
