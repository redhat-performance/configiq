# ADR: Cost a fixed deployment from complete offers

**Date**: 2026-12-22
**Status**: Accepted
**Amends**: [2026-11-20-comparison-set.md](2026-11-20-comparison-set.md)

## Context

Hybrid Savings prices hardware from complete offers: whole rented instances and
whole purchased servers, with a billing policy and a stated set of assumptions.
Predict, Recommend and Saved results priced the same hardware differently: one
GPU rate times the GPU count times 730 hours, and a per-GPU hardware price over
sixty months. That ignored whole units (a 3-GPU replica on an 8-GPU instance
was billed as 3/8 of it), ignored chassis, installation, power and maintenance,
and used a catalogue that did not cover every system a simulator can size. One
configuration had two prices depending on the page, and a saved row carried no
record of which method produced its figure.

## Decision

**One fixed-deployment costing, built on the Hybrid engine's arithmetic.**
`lib/deployment-cost/` prices a deployment a result already sized (replicas of a
given width, running all month) on two paths: the cheapest eligible rental
offer, billed in whole instances, and the cheapest compatible complete server,
bought in whole servers. The whole-unit layout and the owned capital, maintenance
and power arithmetic live in `primitives.ts` and are imported by the Hybrid
engine, so a change to either formula reaches both. A parity test prices the
same configuration through both and fails if they disagree.

**Two scopes.** Hardware-scope items (rented compute; depreciation, cost of
capital, installation, maintenance, power, rack and facilities) are the monthly
cost a result page shows. Platform-scope items (people, implementation, shared
infrastructure) are the same for any deployment size and stay out of that
figure. They are reported separately, so a total never folds them in silently,
and the page says its figure is hardware only and points to Hybrid savings.

**A missing price is a reason, not a zero.** A path with no offer, no offer
that can host one replica, or a GPU whose board power the simulator does not
state (electricity cannot be costed) is reported as unavailable with its reason.

**Five years means sixty months.** The five-year figure is the hardware-scope
total over a 60-month analysis, so a purchase whose life is shorter pays for its
replacement. The monthly figure uses the shared analysis period.

**Saved entries record how they were priced.** `costBasis` is an additive field:
the offer, the whole units, the price source and date, and the assumptions the
hardware figure depends on. An entry saved before it existed has figures and no
basis, and is read as a legacy per-GPU estimate: labelled as such, never
presented as a whole-unit price, and repriced only when the reader asks
(`Recompute with current prices`). Completion of an entry that carries no figure
at all is automatic and records its basis. The schema version is unchanged:
adding a field is additive, and an older build ignores it.

**Board power comes from the selected simulator's catalogue.** The catalogue is
the declared hardware fact; the pricing service does not carry a second copy.

## Consequences

- Recommend, Predict, a Pareto candidate and a saved result price one
  configuration the same way Hybrid savings does.
- A replica wider than any listed instance, or a system with no offer, now says
  so instead of showing a plausible per-GPU number.
- Pages that still read the per-GPU catalogue (cluster cost, GPU explorer,
  routing economics) are unchanged by this decision.
- The pricing service needs an offer for every system a simulator can size, or
  an explicit statement that none exists; coverage is tested against each
  simulator's system list.
