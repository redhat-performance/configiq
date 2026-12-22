# ADR: Page-level actions after a Pareto sweep

**Date**: 2026-11-30
**Status**: Amended by
[2026-11-30-unified-save-actions.md](2026-11-30-unified-save-actions.md)

## Context

The Recommend page has two page-level actions beside a result: **Save result**
snapshots it into the comparison set, and **Deploy artifact** renders a
deployment bundle from it (see
[2026-11-25-deployment-artifacts.md](2026-11-25-deployment-artifacts.md)).
Both were gated on a single displayed result, so a Pareto sweep — which
deliberately shows many results — disabled both and explained that "a sweep is
not a single result; run Calculate." That is accurate but unhelpful: the sweep
does have a configuration worth deploying and a result worth saving, and making
the user re-run a plain calculation to reach them throws away the sweep they
just paid for.

The sweep response is not one result. It is:

- a **sizing recommendation** that ran beside the frontier, with its own full
  `RecommendResult` and its own debug record (a search and a memory estimate,
  neither tagged with a candidate); and
- a list of **sweep candidates**, each an evaluated configuration with its own
  `engine` limits and its own candidate-tagged debug invocation.

The frontier table already showed both, having collated the recommendation onto
the sweep as a projected row. The page-level actions did not read that table, so
they could not name or deploy anything from it.

## Decision

**The page-level actions read the frontier table, not the "one result" guard.**

- **Deploy** acts on the row the frontier panel selects. The panel already
  auto-selects the sizing recommendation on first render and moves the
  selection when the user clicks a row; the page subscribes to that selection
  and resolves the target from it. The control names the configuration in its
  accessible label (`Deploy … for candidate-003`), so it never deploys something
  the table is not showing. A sweep row deploys at the load the sweep measured,
  which the page does not know, so it reports no concurrency rather than
  claiming the sizing target; the projected recommendation deploys at the
  sizing target it was measured at.
- **Save** snapshots the **sizing recommendation**, which is a complete result
  (link, goal, memory, precision), and names it (`Save result for the sizing
  recommendation`). A sweep row is not a complete result — it has no goal or
  memory block — so it is not offered as a comparison entry.
- **The projected row's table Save** copies the sizing run: the sizing record's
  non-candidate invocations (its search and its memory estimate) with their
  input files, labelled "Sizing run command". The sweep's per-candidate
  commands stay attached to the rows that measured them; the projected row has
  no candidate-tagged command, so it saves the run it actually came from.
- The frontend stays simulator-generic: these decisions read reported candidate
  status, engine limits, and debug records, never the simulator's identity.

No service, API, request-shape, or link-contract change is needed; the sweep
already reports everything these actions read.

## Consequences

- Both page-level actions are usable immediately after a sweep finishes, with
  the sizing recommendation selected, without a second calculation.
- The actions follow the table's selection, so what the header acts on is
  always visible in the row it names. There is one resolution function and one
  per-row reason function for deploy, so a row's table control and the header
  cannot disagree about why it is unavailable.
- Saving a **selected sweep row** into the comparison set is not supported yet:
  a candidate is a different shape than a `RecommendResult`. That needs a second
  comparison-entry shape (a schema-version bump, a storage backfill, and
  compare-table/CSV handling) and is a follow-up, not a silent widening of the
  existing snapshot.
- A sweep row the sweep could not measure stays undeployable with the reason
  the sweep reported, rather than being rendered from guessed limits.

## Amendment (2026-11-30)

Save no longer keeps the sizing recommendation alone. It follows the same
frontier selection as Deploy: the projected row saves the sizing result, and a
row the sweep measured saves that candidate as a second comparison entry kind.
The table's replay-copy control is gone; a real Save column replaces it and the
Debug panel keeps replay. See
[2026-11-30-unified-save-actions.md](2026-11-30-unified-save-actions.md) for the
entry shape, the schema-v2 migration, and the saved-link topology rule.
