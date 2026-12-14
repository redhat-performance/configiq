# Issue draft: version-scoped parallelism and deployment compatibility metadata

Status: deferred follow-up; not published because GitHub issues are disabled on
`thameem-abbas/configiq`.

## Problem

The [parallelism review matrix](rhoai-parallelism-matrix.yaml) captures desired
support and specific verification results. Parallelism support, configuration
constraints and deployment mappings can change between serving-runtime,
simulator and RHOAI/KServe versions. A decision in the current matrix must not
become an unconditional compatibility claim for every release.

## Proposed direction

Extend the reviewed matrix into a version-scoped metadata store. Storage format,
hosting and lookup API are future design decisions; this issue does not require
a database or a new service.

Metadata should distinguish:

- Serving backend and version, including product build/image identity where
  upstream version alone is insufficient.
- RHOAI/KServe release, resource API version and relevant template/configuration
  identity. A resource API version alone does not identify controller behavior.
- Simulator implementation/version and the backend versions/layouts it models.
- Model architecture and expert-field applicability.
- Parallelism combination, numeric constraints, placement/topology requirements
  and the corresponding resource/argument mapping.
- Desired product support, adapter implementation status, runtime compatibility
  and verification status as separate facts.
- Evidence source, verification date and tested scope.

## Acceptance criteria

- [ ] Existing matrix IDs, user decisions, notes and scenario evidence can be
      preserved when introducing version-scoped records.
- [ ] The same combination can be supported in one version and unsupported or
      unknown in another without overwriting historical evidence.
- [ ] Exact versions/builds and explicitly justified version ranges are
      representable, with documented precedence and conflict handling.
- [ ] Unmatched versions return unknown; they do not silently inherit the latest
      record or a nearby version's support.
- [ ] Numeric constraints and model-specific applicability are recorded alongside
      combination-level support.
- [ ] Lookups return the matched scope and evidence, not just a boolean.
- [ ] Simulator capability validation remains owned by AISimulators; cluster
      discovery and resource mapping remain owned by the dashboard adapter.
      The UI consumes resolved metadata rather than duplicating version rules.
- [ ] Tests cover version-dependent differences, unknown versions, conflicting
      records and preservation of existing review decisions.

## Related discussion

Coordinate with the pending [runtime image/version alignment decision](embedded-deployment.md#team-decision-pending-align-evaluated-and-deployed-vllm-versions).
This metadata could support that decision, but does not settle whether the
cluster runtime or an existing recommendation should drive image selection.

## Scope

Track this as a future extension. Continue reviewing the current matrix without
treating its approvals as proof of universal, cross-version runtime support.
