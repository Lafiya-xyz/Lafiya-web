---
title: "Durable execution for long-running workflows"
status: accepted
date: 2026-12-22
supersedes: []
superseded-by: []
areas: [workflows, jobs, outbox]
---

# ADR-0010: Durable execution for long-running workflows

## Status

Accepted. Records the approach already in the code (issues #694 and #970). It
documents current behaviour and does not select a new engine.

## Context

Multi-step processes such as the CHW verification visit lifecycle, payouts and
record merges can span function restarts, retries and competing invocations.
Modelling each one as ad hoc state columns plus cron jobs plus outbox events
makes the ordering and the failure handling hard to reason about.

## Decision

1. **Explicit state machine.** Each workflow is a pure, side-effect-free model
   of allowed commands and transitions. The verification intent model in
   `lib/chw-protocol/workflow.ts` is the reference. Terminal states are
   absorbing, and invariants such as "no double settlement" are checked after
   every transition. Ordered steps and compensable steps are listed as
   constants, and `runVerificationWorkflow` drives them.
2. **Leased execution.** A workflow runs under a time-bound lease in
   `public.job_leases` (`lib/jobs/lease.ts`, `runWorkflowWithLease`). A crashed
   runner's lease expires, and the next invocation takes it over and resumes
   from the last checkpoint.
3. **Idempotent activities.** Each side effect runs through an activity that may
   be retried. Idempotency comes from `lib/idempotency`, and writes are keyed on
   the workflow and step.
4. **Compensation.** Steps with external side effects are marked compensable.
   Compensation runs in reverse order.

## Alternatives considered

- **Cron plus state columns.** Rejected: partial progress is spread across
  tables and cannot be replayed safely.
- **Adopting an external workflow engine now.** Deferred: no engine is selected
  in the repository. The lease and idempotency primitives above are sufficient
  for the current workloads.

## Consequences

- Delivery is at-least-once, so every activity and outbox handler must be
  idempotent.
- Activities must take time and randomness as inputs so replays are
  deterministic.
- AGENTS.md requires a restart test for each new workflow. The verification
  workflow does not yet have one, and this is the gap to close first.
- Changing the engine or the lease semantics needs a new ADR that supersedes
  this one.
