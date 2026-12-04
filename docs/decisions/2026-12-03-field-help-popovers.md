# ADR: Field explanations live in "?" popovers

**Date**: 2026-12-03
**Status**: Accepted

## Context

The sizing and prediction pages are dense: several inputs, computed values, and
resolved defaults share one card. Explanatory prose under each control competed
with the value it described, pushed the next control down the page, and went
stale because it was not attached to the label that owned it. Some controls
already repeated their resolved default in that prose even though the control
could show the default directly.

The same shape appeared on other pages: a paragraph under a field explaining a
default, a range, a formula, or which value the service would choose.

## Decision

**A field's explanation belongs in a "?" popover beside its label, not in a
persistent paragraph below or beside the control.**

- Every field whose meaning, default, units, valid range, formula, or computed
  basis is not obvious gets a `?` affordance next to its label.
- Use `Term` for reusable domain vocabulary. Its text comes from
  `lib/help/glossary.ts`, so one definition serves every page.
- Use `FieldHelp` (`components/ui/FieldHelp.tsx`) for page-specific or dynamic
  help: the current default, a control's states, a range, a formula, or how the
  displayed number was derived.
- The visible control carries the answer. A resolved default appears in the
  option label, for example `Simulator default (roce-200g)`, and a computed
  number stays in the value position.
- When help text moves into a popover, delete the persistent prose. Do not
  leave both.
- One `?` per field. Do not stack a glossary `Term` and a `FieldHelp` on the
  same label.

### What stays visible

These are diagnostics, not field explanations, and must remain readable without
opening a popover:

- validation errors and the reason a control is invalid;
- empty, unavailable, loading, and "not reported by the service" states;
- the reason a control is disabled;
- provenance and status such as which simulator or measured run produced a
  result;
- section descriptions and methodology footnotes that explain a group of
  fields or a report;
- actionable hints such as "Get a token at huggingface.co" or "Request
  testing", and autocomplete suggestions that help operate a control.

## Consequences

- Cards are shorter and the values are easier to scan. Help is opt-in and
  attached to the label that owns it.
- Defaults shown in an option label cannot drift from the value the control
  will use, because both come from the same catalog field.
- Help that names a dynamic default stays correct when the catalog changes,
  because `FieldHelp` receives the current value instead of a hard-coded
  sentence.
- Tests that asserted on removed helper prose must assert on the control's
  value or option label instead.

## Implementation

- `components/ui/FieldHelp.tsx` renders the shared "?" trigger and popover.
- `Term` in `app/predict/performanceHelpers.tsx` remains the glossary popover.
- First applications: `/recommend` demand, concurrency, computed capacity and
  demand values, and inter-node fabric; `/predict` assumption fields and
  inter-node fabric; Settings version; Compare model, runtime configuration,
  serving backend, and fabric; Hybrid Savings model.
- `docs/DESIGN_SYSTEM.md` links this pattern from the UI guidance.
