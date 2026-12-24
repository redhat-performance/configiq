# ADR: One save action for header and frontier rows

**Date**: 2026-11-30
**Status**: Accepted
**Amends**: [2026-11-30-pareto-actions.md](2026-11-30-pareto-actions.md),
[2026-11-20-comparison-set.md](2026-11-20-comparison-set.md)

## Context

The first pass at page-level actions after a Pareto sweep made Deploy follow the
frontier table's selection, but left Save on a separate path. The header saved
the sizing recommendation that ran beside the sweep, while a sweep row had no
real save action: its table control copied a replay command. That split produced
three problems:

- The two actions beside each other acted on different things. Deploy opened the
  selected row; Save ignored it.
- A candidate the sweep measured could not be kept. The comparison set was the
  one place to hold several configurations side by side, and the sweep is
  exactly the page that produces several.
- The table's replay-copy control looked like a save (bookmark silhouette) but
  wrote a shell command to the clipboard. The Debug panel already owns replay,
  so the table carried a second, weaker copy.

The comparison schema held one entry kind, a full sizing or prediction result.
A sweep candidate has no sizing goal, no memory block, and no resident
concurrency the response reports, so pretending it was a result would have
meant fabricating fields.

## Decision

**Save and Deploy share one gate and one target.**

- Both actions read `actionGateBlockedReason`, so they refuse for the same
  reasons while a calculation runs, before anything has run, or after the form
  moved away from the result.
- Both then read the frontier table: the selected projected row acts on the
  sizing result, and a row the sweep measured acts on that candidate. Outside a
  sweep, both act on the displayed result.
- The header and the row controls use the same resolver and the same per-row
  block function, so they cannot disagree about the target, the enabled state,
  the reason string, or the accessible name.
- The header Save uses the same bookmark/check/error icons as the row control.
  The row variant is icon-only because the table is dense; its tooltip and live
  region carry the text the header shows.

**A candidate is a second comparison entry kind, not a fabricated result.** The
entry union is discriminated by `kind`:

- `result` keeps the existing sizing/prediction shape, including its goal, mode,
  and full workload.
- `candidate` records the sweep identifier, the mode the sweep reported
  verbatim, and the workload the sweep was submitted for. Its concurrency is
  `null`, because the sweep chooses its own load and does not report it.

Both kinds share identity, topology, figures, and an optional deployment. A
candidate records only values the sweep reported: latency, throughput, per-GPU
and per-user objectives, the precision named by the evaluated engine roles, and
cost from `used_gpus × cloud rate` / hardware price through the existing
`comparisonCost`. Memory figures stay null rather than being inferred. A
candidate that did not report a GPU count or was not feasible is refused, with
the reason on the control.

**The schema moves to version 2.** Version 1 documents stay readable: every
entry is a result, so the upgrade adds the discriminator in memory and writes
version 2 on the next save. A build that predates the new kind refuses version 2
and names the version it can read, rather than misreading one kind as another.
A candidate's deduplication identity includes its candidate identifier, because
one sweep link can measure many configurations; result identity is unchanged.

**The table drops replay-copy.** The Debug panel still shows the commands and
input files behind the sweep. The frontier table now carries a real Save
control, matching the header action, and Deploy remains its own column.

**A saved sweep link names no topology the run did not report.** A sweep can
omit the serving mode and let the service resolve the deployment even while the
form has a mode pinned. The saved link therefore drops `servingMode`, `fabric`,
and the per-pool context limits when the submitted request named no mode. A
plain sizing run that named a mode keeps it.

## Consequences

- Saving several candidates from one sweep produces several comparison columns,
  each priced from its own GPU count and identified as a sweep candidate.
- The saved-results table and CSV export read the same metric list, so both show
  a `Source` row and, for candidates, the sweep identifier. Unreported figures
  render as unavailable rather than borrowing the sizing target.
- Replaying a saved candidate is not part of the comparison set; it remains the
  Debug panel's job, as the comparison set already declined to store replay
  artifacts.
- Adding a third entry kind is additive only if existing readers can keep
  ignoring it; changing the meaning of an existing field still requires a
  version bump and a migration.

## Amendment (2026-12-23)

A candidate's memory figures are no longer permanently null. They stay null when
the row is saved, because the sweep reports none, and the saved results page
completes the weights and per-request KV from the engine the row kept. See
[2026-12-23-saved-candidate-memory.md](2026-12-23-saved-candidate-memory.md).
