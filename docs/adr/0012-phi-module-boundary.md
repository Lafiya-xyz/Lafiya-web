---
title: "PHI isolation behind lib/phi/"
status: accepted
date: 2026-12-22
supersedes: []
superseded-by: []
areas: [phi, records, exports]
---

# ADR-0012: PHI isolation behind `lib/phi/`

## Status

Accepted. Records the boundary introduced for issue #972. Migrating the existing
direct readers is still in progress (see Consequences).

## Context

PHI columns were read from many places: profile pages, record rendering, PDF
generation and export routes. Each reader decided for itself which fields to
return, so a wide `select` could expose more than a given purpose needs.

## Decision

1. **Single reader.** `lib/phi/` is the only module that reads PHI tables and
   columns. Everything else consumes purpose-specific projections exported from
   `lib/phi/index.ts`: `emergencyEnvelope`, `exportBundle`, `pdfData`,
   `passContent` and `chwVerificationView`.
2. **Projections, not widening.** A new purpose gets a new projection. An
   existing projection is not widened for a new caller.
3. **Wildcard selects are banned.** The ESLint rule `local/no-wildcard-phi-select`
   rejects wildcard selects on `profiles`, `record_revisions` and
   `profile_secrets`.
4. **Ownership.** Changes under `lib/phi/`, or to a projection's shape, need a
   PHI reviewer.

## Alternatives considered

- **Column-level policies only.** Rejected: they do not stop application code
  from returning whole rows to the wrong caller.
- **Per-module discipline with review only.** Rejected: it does not scale and
  leaves no mechanical check.

## Consequences

- The import boundary that AGENTS.md describes is not yet a lint rule. The ESLint
  configuration has only the wildcard-select rule. Adding an
  import-restriction rule for `lib/phi/` is the next step.
- `lib/phi/README.md`, which the module header refers to for review rules, does
  not exist yet.
- Profile pages, `lib/records`, `lib/pdf` and export routes still read PHI
  directly. They move to projections incrementally.
- Projection changes need mapping tests, including tests that the fields which
  must be omitted are omitted.
