---
title: "Domain event catalog published as AsyncAPI"
status: accepted
date: 2026-12-22
supersedes: []
superseded-by: []
areas: [outbox, webhooks, docs]
---

# ADR-0011: Domain event catalog published as AsyncAPI

## Status

Accepted. Records the catalog and outbox contract already in the code (issues
#624 and #790). Catalog generation and CI validation are not implemented yet
(see Consequences).

## Context

Domain events leave the platform through the transactional outbox and partner
webhooks. Consumers need to know each event's payload, its versions and the
classification of each field. Without a published catalog, the outbox and
webhook payloads drift apart silently.

## Decision

1. **Registry in code.** Event types and versioned payload schemas are defined
   in `lib/outbox/types.ts` using Zod. Each version is ordered and contiguous,
   and an upcaster migrates a payload from one version to the next. The
   dispatcher validates and upcasts each row before dispatch. A row with an
   unknown version goes to dead-letter.
2. **Catalog as AsyncAPI 3.0.** The human-readable catalog is
   `docs/api/asyncapi.yaml`. It documents every event type, its channel and
   its payload schema.
3. **Per-field classification.** Each payload field carries an
   `x-phi-classification` of `none`, `identifier`, `phi` or `sensitive`.
   Consumers of `phi` or `sensitive` fields must apply the matching controls.
4. **Opaque payloads.** Outbox payloads hold identifiers and commitments only,
   never PHI or capability tokens (see ADR-0012).

## Alternatives considered

- **Undocumented events.** Rejected: partners cannot integrate against them.
- **Generating the catalog from code at build time.** Not yet in place. The
  catalog is maintained by hand for now.

## Consequences

- Adding an event means updating the registry and the AsyncAPI document in the
  same change, and the schema registry test must pass.
- The catalog states that CI fails on an undocumented event type. The repository
  has no generator script and no such CI check yet. Until they exist, reviewers
  check the catalog by hand.
- The dispatcher imports `@/lib/events/registry`, which is not present in the
  repository. That module must exist before the dispatcher can build.
- Adding a PHI field to a payload requires a PHI reviewer (see ADR-0012).
