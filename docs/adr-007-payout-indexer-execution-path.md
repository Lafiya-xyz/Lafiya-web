# ADR-007: Payout indexer execution path — inline leased pass, no queue

**Date:** 2026-12-23
**Status:** Accepted
**Issue:** [#1156 — Unify the payout indexer route and fix queue consumption that skips unprocessed batches](https://github.com/Lafiya-xyz/Lafiya-web/issues/1156)

---

## Context

The payout indexer was part-way between running inline and running from a
queue, and neither path worked:

- `app/api/internal/payout-indexer/route.ts` exported `POST` twice. The
  first handler built an indexer and returned nothing. The second called
  an undefined `buildIndexer`, read a nonexistent `config.cronSecret`,
  imported the missing `@/lib/queue/pgmq`, and compared the cron secret
  with `!==` instead of the constant-time helper.
- The queue consumer enqueued a batch keyed by the *current* cursor and
  then treated `checkpoint === cursor` as "already processed", archiving
  it. That condition is true exactly when the batch has **not** run, so
  new work was thrown away unread.
- The message kind (`attestations` / `payments`) was ignored: the consumer
  called `runOnce()`, which processes both streams, so one kind could
  move the other kind's cursor.
- No queue client, consumer route/worker, visibility-extension wiring, or
  dead-letter destination exists anywhere in the repo.
- Ledger maxima passed through `Number()` before returning to `BigInt`,
  rounding checkpoints beyond `Number.MAX_SAFE_INTEGER`.

Meanwhile the inline path is real and documented: the scheduler invokes
the route, the pass runs under the `payout-indexer` job lease, cursors in
`stellar_indexer_cursors` advance only after a page has been applied, and
the apply functions are idempotent, so replaying a page after a crash
changes nothing (see `docs/chw-payout-indexer.md`).

## Decision

**One execution path: the inline leased pass.** The scheduler invokes
`POST /api/internal/payout-indexer`; the route authenticates with the
constant-time bearer check (current + previous secret during rotation)
and runs one `PayoutIndexer.runOnce()` pass, returning a JSON-safe
summary. A failed run logs the error and returns HTTP 500 without
internal detail; the next scheduled invocation retries from the
unchanged cursor.

Concretely:

1. The route exports exactly one handler per method. The half-wired queue
   handler and the dead queue abstraction (`IndexerQueue`,
   `enqueueBatch`, `consumeBatch`) are removed rather than completed.
2. "Processed" is defined by cursor advancement: a stream's cursor is
   saved only after every event in its fetched page has been applied.
   Equality with a batch's starting cursor means *not yet processed*,
   never the opposite. A crash after applying events and before saving
   the cursor replays the page; idempotent applies make redelivery a
   no-op, so every ledger range is processed at least once and evidence
   is never duplicated.
3. A run may be scoped to one kind (`runOnce("payments")` /
   `runOnce("attestations")`); a scoped run does not read the other
   source and cannot move the other stream's cursor. The unscoped run
   processes payments first, then attestations, as before.
4. Ledger arithmetic stays in `bigint` (`maxLedger`); no `Number()`
   round-trip.
5. Poison-batch handling without a queue: a page that always fails
   leaves its cursor unmoved, returns a visible HTTP 500, and is logged
   on every scheduled retry. It blocks only its own stream's progress —
   which is the safe failure mode for a settlement ledger — and is
   visible to operators instead of being silently archived. There is no
   dead-letter queue because there is no queue.

Revisit this decision if a single pass regularly approaches the
serverless function timeout or if catch-up volume outgrows one leased
runner. At that point the queue path must be built whole — client,
consumer entry point, visibility extension during long work, a real
dead-letter destination, explicit per-batch start cursors with
"processed" defined as the stored checkpoint being strictly beyond the
start (compared by cursor ordering, not string equality) — and this ADR
superseded, not half-merged alongside the inline path.

## Consequences

**Positive:**

- The route compiles and type-checks; one handler, constant-time auth,
  no references to missing modules or config.
- No ledger range can be skipped by an equality check on an unprocessed
  batch, and no kind can move the other kind's cursor.
- At-least-once processing with harmless replay, using only mechanisms
  that already exist (lease, cursor-after-apply, idempotent applies).
- Failure is loud (HTTP 500 + log + unmoved cursor) rather than a
  silently archived message.

**Negative / accepted risks:**

- Long catch-up runs are bounded by the serverless function timeout;
  the scheduler must invoke often enough to stay inside the RPC
  provider's retention window (already required and documented).
- A poison page stalls its stream until an operator intervenes; there
  is no automatic dead-lettering. Accepted: stalling visibly is safer
  than skipping settlement evidence.
- Pages are fetched per stream immediately before applying that stream
  instead of both up front; ordering of applies is unchanged.
