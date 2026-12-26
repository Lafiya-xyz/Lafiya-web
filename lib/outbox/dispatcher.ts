/**
 * Transactional outbox dispatcher (issue #624).
 *
 * Polls the `outbox` table for pending rows, calls the registered idempotent
 * handler for each, and marks rows dispatched.  Uses `claim_outbox_batch`
 * (FOR UPDATE SKIP LOCKED) so multiple concurrent dispatcher instances are
 * safe — each row is processed by exactly one worker per poll cycle.
 *
 * Delivery guarantee: at-least-once.  Handlers MUST be idempotent.
 * A row whose handler throws is left with `dispatched_at = null` and an
 * incremented `attempts` counter so it will be retried on the next poll.
 *
 * ## Schema registry (issue #790)
 * Every event type with a registered schema is validated and upcasted before
 * dispatch. A row whose payload has an unknown version is not retried — it
 * is sent to dead-letter (the handler throws with reason "dead-letter").
 *
 * ## Lag observability
 * `getOutboxLag()` returns the age of the oldest undispatched row so a
 * monitoring probe can alert on processing delays (satisfies the "lag is
 * observable" acceptance criterion).
 *
 * ## Usage (e.g. from a Next.js Route Handler or a Supabase Edge Function)
 *
 * ```ts
 * import { runDispatchCycle, HANDLERS } from "@/lib/outbox/dispatcher";
 * await runDispatchCycle(HANDLERS);
 * ```
 */

import "server-only";

import { createWorkloadClient } from "@/lib/supabase/workload";
import { logError, logInfo, logWarn } from "@/lib/logging/logger";
import { invalidateAttestationCache } from "@/lib/stellar/attestation-cache-invalidation";
import { parseInboxPayload } from "@/lib/notifications/inbox";
import { handleErasureRequested } from "@/lib/privacy/erasure";
import {
  assertDocumentedEvent,
  isDocumentedEvent,
} from "@/lib/events/registry";
import {
  isWorkflowOwnedStep,
  signalWorkflowStep,
} from "@/lib/chw-protocol/workflow";
import type { OutboxHandler, OutboxHandlerRegistry, OutboxRow } from "./types";
import { upcastPayload, validateOutboxPayload } from "./types";

// ─── Built-in handlers ──────────────────────────────────────────────────────

/**
 * Handler for `record_revision:record_saved`.
 * Invalidates the attestation cache for the commitment recorded in the
 * outbox payload. This replaces the former direct call from within
 * save_record_revision so the invalidation only fires for committed writes.
 *
 * Privacy: only the commitment (an opaque HMAC hash) is present in the
 * payload — no PHI, no user IDs, no capability tokens.
 */
const handleRecordSaved: OutboxHandler = async (row) => {
  const key = `${row.aggregate}:${row.event_type}`;
  const upcast = upcastPayload(key, row.payload);
  if (!upcast.ok) {
    logWarn(
      `outbox: ${key} payload failed upcast (${upcast.reason}) — sending to dead-letter`,
      { outbox_id: row.id, reason: upcast.reason },
    );
    throw new Error(`dead-letter: ${upcast.reason}`);
  }

  const commitment = upcast.payload["commitment"];
  if (typeof commitment !== "string" || !/^[0-9a-f]{64}$/.test(commitment)) {
    logWarn("outbox: record_saved payload missing valid commitment — skipping", {
      outbox_id: row.id,
    });
    return;
  }
  await invalidateAttestationCache(commitment, "new_attestation");
};

/**
 * Default handler registry.  Register additional handlers here as new
 * event types are introduced (e.g. notification dispatch, webhook fan-out).
 *
 * Key format: `${aggregate}:${event_type}`
 */
/**
 * Persists a PHI-free inbox notification (issue #764). Idempotent per
 * event_key: record_user_notification ignores duplicates on retry.
 */
const handleUserNotification: OutboxHandler = async (row) => {
  const payload = parseInboxPayload(row.payload);
  if (!payload) {
    logWarn("outbox: user_notification payload invalid — skipping", {
      outbox_id: row.id,
    });
    return;
  }
  const admin = createWorkloadClient("outbox_dispatcher");
  const { error } = await (admin as any).rpc("record_user_notification", {
    p_card_public_id: payload.card_public_id,
    p_type: payload.type,
    p_body_key: payload.body_key,
    p_event_key: payload.event_key,
  });
  if (error) throw error;
};

export const HANDLERS: OutboxHandlerRegistry = new Map<string, OutboxHandler>([
  ["record_revision:record_saved", handleRecordSaved],
  ["user_notification:security_event", handleUserNotification],
  ["subject:erasure_requested", handleErasureRequested],
]);

/**
 * Event types emitted by the built-in handlers above.  Each must be present
 * in the event registry (and therefore in the generated AsyncAPI catalog,
 * issue #971) with producer/consumer metadata.  Kept in sync with HANDLERS
 * by the `outbox:handlers-documented` CI check.
 */
export const BUILT_IN_EVENT_TYPES = [
  "record_revision:record_saved",
  "user_notification:security_event",
  "subject:erasure_requested",
] as const;

// ─── Dispatcher core ────────────────────────────────────────────────────────

/**
 * Runs one poll cycle: claims up to `batchSize` pending outbox rows,
 * dispatches each to its registered handler, and acknowledges successes.
 *
 * Before calling the handler, the payload is validated and upcasted to the
 * current schema version. Rows with unknown versions go to dead-letter and
 * will not be retried (they remain in the queue with incremented attempts
 * until a manual intervention or a dead-letter sweep clears them).
 *
 * @returns The number of rows successfully dispatched in this cycle.
 */
export async function runDispatchCycle(
  handlers: OutboxHandlerRegistry = HANDLERS,
  batchSize = 50,
): Promise<number> {
  const admin = createWorkloadClient("outbox_dispatcher");

  // Claim a batch atomically (FOR UPDATE SKIP LOCKED via the SQL helper).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rows, error: claimError } = await (admin as any).rpc(
    "claim_outbox_batch",
    { p_batch_size: batchSize },
  );

  if (claimError) {
    logError("outbox: failed to claim batch", claimError);
    stats.durationMs = Date.now() - startedAt;
    return stats;
  }

  if (!rows || rows.length === 0) {
    stats.durationMs = Date.now() - startedAt;
    return stats;
  }

  logInfo("outbox: dispatching batch", { count: rows.length });

  stats.claimed = rows.length;

  for (const row of rows as OutboxRow[]) {
    const key = `${row.aggregate}:${row.event_type}`;

    // Issue #971: reject event types that are not in the documented catalog.
    // An undocumented type is a programming error, not a transient failure —
    // acknowledge it so it does not clog the queue, but log loudly.
    if (!isDocumentedEvent(key)) {
      logError(
        "outbox: undocumented event type — acknowledging (add it to the event registry)",
        new Error(`undocumented event type: ${key}`),
        { key, outbox_id: row.id },
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (admin as any).rpc("ack_outbox_row", { p_id: row.id });
      continue;
    }

    // Issue #970: when a durable workflow owns this step, hand the event to
    // the workflow engine instead of running the handler inline.  The
    // workflow performs the (idempotent) activity and its own retries; the
    // outbox row is acknowledged once the signal is accepted.
    if (isWorkflowOwnedStep(key)) {
      try {
        await signalWorkflowStep(key, row);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (admin as any).rpc("ack_outbox_row", { p_id: row.id });
        dispatched++;
      } catch (err) {
        logError("outbox: workflow signal failed — row will be retried", err, {
          key,
          outbox_id: row.id,
          attempts: row.attempts,
        });
      }
      continue;
    }

    const handler = handlers.get(key);

    if (!handler) {
      logWarn("outbox: no handler registered — acknowledging to avoid retry loop", {
        key,
        outbox_id: row.id,
      });
      // Acknowledge unknown event types so they don't clog the queue.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (admin as any).rpc("ack_outbox_row", { p_id: row.id });
      stats.dispatched++;
      stats.latenciesMs.push(latencyMs(row));
      continue;
    }

    try {
      await handler(row);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (admin as any).rpc("ack_outbox_row", { p_id: row.id });
      stats.dispatched++;
      stats.latenciesMs.push(latencyMs(row));
    } catch (err) {
      stats.failed++;
      // Leave dispatched_at = null; attempts was already incremented by
      // claim_outbox_batch, providing natural back-pressure visibility.
      logError("outbox: handler threw — row will be retried", err, {
        key,
        outbox_id: row.id,
        attempts: row.attempts,
      });
    }
  }

  return dispatched;
}

// ─── Write-time validation ───────────────────────────────────────────────────

/**
 * Validate a payload before inserting an outbox row.  Call this in the same
 * transaction as the INSERT so an invalid payload is rejected before commit.
 *
 * Throws with a descriptive message if validation fails.
 */
export function assertValidOutboxPayload(
  aggregate: string,
  event_type: string,
  payload: Record<string, unknown>,
): void {
  const key = `${aggregate}:${event_type}`;
  // Issue #971: every emitted event type must be documented in the registry
  // (and thus the AsyncAPI catalog) before it can be written to the outbox.
  assertDocumentedEvent(key);
  const result = validateOutboxPayload(key, payload);
  if (!result.ok) {
    throw new Error(
      `outbox: invalid payload for ${key}: ${result.error}`,
    );
  }
}

// ─── Observability ──────────────────────────────────────────────────────────

export interface OutboxLag {
  /** Age in milliseconds of the oldest undispatched row, or null if the queue is empty. */
  lagMs: number | null;
  /** Total number of undispatched rows. */
  pendingCount: number;
}

/**
 * Returns the lag of the outbox queue so a monitoring probe can alert when
 * rows are not being consumed within an acceptable window.
 *
 * Uses the `outbox_dispatcher` workload role because `outbox` is not
 * accessible to the authenticated role (internal infrastructure table).
 */
export async function getOutboxLag(): Promise<OutboxLag> {
  const admin = createWorkloadClient("outbox_dispatcher");

  const { data, error } = await admin
    .from("outbox")
    .select("created_at")
    .is("dispatched_at", null)
    .order("created_at", { ascending: true })
    .limit(1000); // cap scan for safety

  if (error) {
    logError("outbox: failed to query lag", error);
    return { lagMs: null, pendingCount: 0 };
  }

  if (!data || data.length === 0) {
    return { lagMs: 0, pendingCount: 0 };
  }

  const oldest = new Date(data[0].created_at).getTime();
  return {
    lagMs: Date.now() - oldest,
    pendingCount: data.length,
  };
}

// Re-export validateOutboxPayload for use by write-side callers.
export { validateOutboxPayload };

// ─── LISTEN/NOTIFY wake-up (issue #1076) ────────────────────────────────────

/** Channel the `outbox_notify_insert` trigger publishes on. */
export const OUTBOX_NOTIFY_CHANNEL = "outbox_new";

/**
 * Coalesces bursts of NOTIFY wake-ups into a single dispatch cycle.
 *
 * The trigger fires one notification per inserted row; a burst of 500 rows
 * must not start 500 dispatch cycles.  `schedule()` records that work is
 * pending and runs `run` at most once per `coalesceMs` window, always
 * re-running if another notification arrived while a cycle was in flight.
 *
 * The scheduled poll (`/api/outbox/dispatch`, every minute) stays in place as
 * the fallback: if the listener is not running or dies, nothing is lost —
 * the poll drains the queue on its next tick.
 */
export function createOutboxWakeCoalescer(
  run: () => Promise<unknown> = () => runDispatchCycle(),
  coalesceMs = 250,
): { schedule: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let pending = false;
  let stopped = false;

  const fire = async () => {
    timer = null;
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await run();
    } catch (err) {
      logError("outbox: wake-triggered dispatch cycle failed", err);
    } finally {
      running = false;
      if (pending && !stopped) {
        pending = false;
        schedule();
      }
    }
  };

  const schedule = () => {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    if (timer) return;
    timer = setTimeout(() => void fire(), coalesceMs);
  };

  return {
    schedule,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * Subscribes to the `outbox_new` NOTIFY channel through Supabase Realtime and
 * wakes the dispatcher on each insert.  Returns an unsubscribe function.
 *
 * Uses the least-privilege `outbox_dispatcher` workload client (issue #887),
 * so the listener holds no elevated credentials and consumes one Realtime
 * connection — well inside the pool budget.
 */
export function listenForOutboxInserts(
  onWake: () => void,
): () => void {
  const admin = createWorkloadClient("outbox_dispatcher");
  const channel = admin
    .channel("outbox-dispatcher-wake")
    .on(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      "postgres_changes" as any,
      { event: "INSERT", schema: "public", table: "outbox" },
      () => onWake(),
    )
    .subscribe();

  return () => {
    void admin.removeChannel(channel);
  };
}
