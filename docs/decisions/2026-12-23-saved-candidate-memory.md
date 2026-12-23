# ADR: Complete a saved sweep candidate's memory when the results are opened

**Date**: 2026-12-23
**Status**: Accepted
**Amends**: [2026-11-30-unified-save-actions.md](2026-11-30-unified-save-actions.md),
[2026-11-20-comparison-set.md](2026-11-20-comparison-set.md)

## Context

Saving a row from the Pareto table writes a `candidate` entry. A sweep reports
the limits a candidate was evaluated with, its latency, and its objectives, but
no memory block, so the entry recorded the four memory figures as null and the
Saved results page showed no memory for it. The sweep carries no memory in
either simulator: the AISim candidate record has none, and the BLIS candidate
ledger does not attach the pool memory it can compute. Asking the sweep for it
would mean sizing every candidate of every sweep, to serve the few a reader
saves.

The entry does keep what a memory estimate needs: the evaluated `engine`
section, the model, the system, the simulator, and the workload it was swept at.

## Decision

**Memory is completed just in time, the way costs are.** Saving still records
what the sweep reported. When the saved results page opens, each candidate that
kept its engine and has no memory is sized from that engine, and the answer is
written back to the stored set.

- **The service reads the limits.** `POST /memory` accepts an `engine` section
  and the `role` to size, plus the workload's `isl` and `osl`. It reads the
  pool's parallelism, quantization, batch and context limits, and memory
  fraction from the role, so the browser forwards what it saved and translates
  nothing. A sizing field beside `engine`, a different model, or a limit the
  section leaves unstated (`tensor_parallel_size`, `max_num_seqs`, and a context
  window with no `isl + osl` to fall back on) is a 422. The answer names the
  `simulator` and `role`, and `kv_per_request_bytes` is `kv_size_per_token_bytes`
  times `isl + osl`.
- **One request per role.** An aggregated candidate asks once. A disaggregated
  one asks for `prefill` and `decode`, and the saved figure is the larger
  per-GPU value, the convention the service uses for a sizing result's headline.
  If any role cannot be answered the candidate stays unavailable: half a
  deployment's memory would read as all of it.
- **The requested simulator answers or nothing does.** The saved row names the
  simulator that measured it. An answer from another simulator or for another
  role is refused with the reason, never accepted in its place.
- **Two figures, not four.** Weight memory and KV cache per request are filled.
  KV cache used and total VRAM need a resident load the sweep does not report,
  and a sizing result leaves total VRAM unstated too, so both stay unavailable.
- **Same shape as cost backfill.** A request goes through the same-origin
  `/api/memory/engine` proxy. The page re-reads storage and fills only a figure
  that is still missing, matched by entry id, so a result another tab removed
  does not come back and a figure already saved is never replaced. Each
  candidate is asked about once per visit; the column says "Estimating…" and,
  after a refusal, "Not estimated" with the reason on focus or hover.
- **Identity.** A candidate's memory is left out of its deduplication key, as
  cost is, and saving the same row again keeps the memory it was completed with.
  A result's identity is unchanged.

No schema change is needed: the figures were already nullable.

**Privacy.** The set is still stored only in the browser, and the service keeps
nothing. But the page now sends a saved sweep candidate's model, GPU system,
simulator, workload, and engine limits (and its model config, when it kept one)
to the same-origin memory proxy, and from there to the AISimulators service, so
the page and the ADR it amends no longer say "nothing is sent". The page's
subtitle says so. Nothing identifying the reader, and no credential, is part of
the request.

## Consequences

- A candidate saved before this change is completed the next time the page opens
  if it kept an engine; one saved without an engine stays unavailable.
- Opening the page costs one memory estimate per unsized candidate, once per
  visit, and a refused one is asked again on the next visit.
- The browser adds no sizing formula and no simulator branch; which limits a
  simulator can state is the service's to document.
