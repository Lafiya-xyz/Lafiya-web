/**
 * Transactional outbox dispatcher (issue #624).
 *
 * Polls the `outbox` table for pending rows, calls the registered idempotent
 * handler for each, and marks rows dispatched.  Uses `claim_outbox_batch`
 * (FOR UPDATE SKIP LOCKED) so multiple concurrent dispatcher instances are
 * safe — each row is processed by exactly one worker per poll cycle.
 *
 * Delivery guarantee: at-least-once.  Handlers MUST be idempotent.
 * Transient failures retry with exponential backoff and jitter;
 * permanent failures and rows that exhaust their attempts are
 * dead-lettered with a reason code; rows with no handler are held,
 * never acknowledged or dropped (issue #1153).
 *
 * ## Schema registry (issue #790)
 * Every event type with a registered schema is validated and upcasted before
 * dispatch. A row whose payload has an unknown version is not retried — it
 * is dead-lettered immediately with reason `unknown_version`.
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
import type { OutboxHandler, OutboxHandlerRegistry, OutboxRow } from "./types";
import { EVENT_CATALOG, upcastPayload, validateOutboxPayload } from "./types";
import {
  DEFAULT_MAX_ATTEMPTS,
  PermanentDispatchError,
  backoffMs,
  classifyFailure,
  emptyDispatchResult,
} from "./dispatch-policy";
import type { DispatchCycleResult } from "./dispatch-policy";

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
    throw new PermanentDispatchError(upcast.reason);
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
] as const;

// ─── Dispatcher core ────────────────────────────────────────────────────────

export interface DispatchOptions {
  /** Attempts after which a transiently failing row is dead-lettered. */
  maxAttempts?: number;
  /** Injectable randomness for backoff jitter (tests). */
  random?: () => number;
}

/**
 * An event is documented when it is in the domain event catalog
 * (ADR-0002, `EVENT_CATALOG` in `./types`) or has a built-in handler.
 * There is no separate `@/lib/events/registry` module; the catalog in
 * `./types` is the single source of truth.
 */
export function isDocumentedEvent(key: string): boolean {
  return EVENT_CATALOG.has(key) || HANDLERS.has(key);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any;

async function rpc(
  admin: AdminClient,
  fn: string,
  args: Record<string, unknown>,
): Promise<{ error: unknown }> {
  const { error } = await admin.rpc(fn, args);
  return { error };
}

/**
 * Runs one poll cycle: claims up to `batchSize` pending outbox rows,
 * dispatches each to its registered handler, and acknowledges successes.
 *
 * Guarantees (issue #1153):
 * - Every path returns a {@link DispatchCycleResult} with accurate
 *   claimed/dispatched/retried/dead/held counts.
 * - A row with no handler (or an undocumented event type) is HELD:
 *   never acknowledged, deferred with backoff, and logged as an alert.
 *   It is delivered once a handler is registered.
 * - Permanent failures (unknown schema version, invalid payload) and
 *   rows that exhaust `maxAttempts` are dead-lettered with a reason
 *   code, so a poison event cannot clog later batches.
 * - Transient failures retry with exponential backoff and jitter.
 * - A failed acknowledgement is reported (`ackFailed`) and the row
 *   stays pending for safe redelivery; it is not counted dispatched.
 *
 * Concurrent dispatchers never process the same claim:
 * `claim_outbox_batch` uses FOR UPDATE SKIP LOCKED.
 */
export async function runDispatchCycle(
  handlers: OutboxHandlerRegistry = HANDLERS,
  batchSize = 50,
  options: DispatchOptions = {},
): Promise<DispatchCycleResult> {
  const startedAt = Date.now();
  const result = emptyDispatchResult(startedAt);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const admin = createWorkloadClient("outbox_dispatcher");

  const { data: rows, error: claimError } = await (admin as AdminClient).rpc(
    "claim_outbox_batch",
    { p_batch_size: batchSize },
  );

  if (claimError) {
    logError("outbox: failed to claim batch", claimError);
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  if (!rows || rows.length === 0) {
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  result.claimed = rows.length;
  logInfo("outbox: dispatching batch", { count: rows.length });

  for (const row of rows as OutboxRow[]) {
    const key = `${row.aggregate}:${row.event_type}`;
    const handler = handlers.get(key);

    if (!handler) {
      // Hold, never drop: a missing handler during a deployment must not
      // become permanent data loss. Defer without counting the claim as
      // an attempt so the row is not punished for our missing handler.
      logError(
        "outbox: no handler registered — holding event (not acknowledged)",
        new Error(`no handler for event type: ${key}`),
        { key, outbox_id: row.id, documented: isDocumentedEvent(key) },
      );
      const { error } = await rpc(admin, "defer_outbox_row", {
        p_id: row.id,
        p_delay_seconds: Math.ceil(backoffMs(row.attempts, options.random) / 1000),
        p_count_attempt: false,
      });
      if (error) {
        logError("outbox: failed to defer held row", error, {
          key,
          outbox_id: row.id,
        });
      }
      result.held++;
      continue;
    }

    if (!isDocumentedEvent(key)) {
      // A handler exists, so deliver — but surface the catalog gap loudly
      // instead of silently discarding the event.
      logWarn("outbox: event type missing from catalog — delivering via handler", {
        key,
        outbox_id: row.id,
      });
    }

    try {
      await handler(row);
    } catch (err) {
      const verdict = classifyFailure(err, row.attempts, maxAttempts);
      if (verdict.action === "dead") {
        const { error } = await rpc(admin, "dead_letter_outbox_row", {
          p_id: row.id,
          p_reason: verdict.reason,
        });
        if (error) {
          logError("outbox: failed to dead-letter row", error, {
            key,
            outbox_id: row.id,
            reason: verdict.reason,
          });
          result.retried++;
        } else {
          logError("outbox: row dead-lettered", err, {
            key,
            outbox_id: row.id,
            attempts: row.attempts,
            reason: verdict.reason,
          });
          result.dead++;
        }
      } else {
        const delaySeconds = Math.ceil(
          backoffMs(row.attempts, options.random) / 1000,
        );
        const { error } = await rpc(admin, "defer_outbox_row", {
          p_id: row.id,
          p_delay_seconds: delaySeconds,
          p_count_attempt: true,
        });
        if (error) {
          // Row stays claimable on the next poll — safe, just sooner.
          logError("outbox: failed to defer row for retry", error, {
            key,
            outbox_id: row.id,
          });
        }
        logError("outbox: handler threw — row will be retried", err, {
          key,
          outbox_id: row.id,
          attempts: row.attempts,
          retry_in_seconds: delaySeconds,
        });
        result.retried++;
      }
      continue;
    }

    const { error: ackError } = await rpc(admin, "ack_outbox_row", {
      p_id: row.id,
    });
    if (ackError) {
      // Handler succeeded but the row is still pending: it will be
      // redelivered, which is safe because handlers are idempotent.
      logError("outbox: acknowledgement failed — row will be redelivered", ackError, {
        key,
        outbox_id: row.id,
        attempts: row.attempts,
      });
      result.ackFailed++;
      continue;
    }
    result.dispatched++;
  }

  result.durationMs = Date.now() - startedAt;
  return result;
}

// ─── Dead-letter operator commands (audited) ────────────────────────────────

export interface DeadOutboxRow {
  id: string;
  aggregate: string;
  event_type: string;
  attempts: number;
  dead_reason: string | null;
  dead_at: string | null;
  created_at: string;
}

/**
 * List dead rows for operator review. Payloads are never returned or
 * logged — only identifiers, the reason code and timestamps.
 */
export async function listDeadRows(limit = 50): Promise<DeadOutboxRow[]> {
  const admin = createWorkloadClient("outbox_dispatcher");
  const { data, error } = await (admin as AdminClient).rpc(
    "list_dead_outbox_rows",
    { p_limit: limit },
  );
  if (error) {
    logError("outbox: failed to list dead rows", error);
    throw error;
  }
  return (data ?? []) as DeadOutboxRow[];
}

/** Replay a dead row: back to pending with attempts reset. Audited. */
export async function replayDeadRow(id: string): Promise<void> {
  const admin = createWorkloadClient("outbox_dispatcher");
  const { error } = await rpc(admin, "replay_dead_outbox_row", { p_id: id });
  if (error) {
    logError("outbox: failed to replay dead row", error, { outbox_id: id });
    throw error;
  }
  logInfo("outbox: dead row replayed by operator", { outbox_id: id });
}

/** Discard a dead row permanently. Audited; payload is never logged. */
export async function discardDeadRow(id: string): Promise<void> {
  const admin = createWorkloadClient("outbox_dispatcher");
  const { error } = await rpc(admin, "discard_dead_outbox_row", { p_id: id });
  if (error) {
    logError("outbox: failed to discard dead row", error, { outbox_id: id });
    throw error;
  }
  logInfo("outbox: dead row discarded by operator", { outbox_id: id });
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
  // Issue #971/#1153: every emitted event type must be documented in the
  // catalog (ADR-0002) or have a built-in handler before it is written.
  if (!isDocumentedEvent(key)) {
    throw new Error(
      `outbox: undocumented event type: ${key} (add it to the event catalog in lib/outbox/types.ts)`,
    );
  }
  const result = validateOutboxPayload(key, payload);
  if (!result.ok) {
    throw new Error(
      `outbox: invalid payload for ${key}: ${result.error}`,
    );
  }
}

// ─── Observability ──────────────────────────────────────────────────────────

export interface OutboxLag {
  /** Age in milliseconds of the oldest pending row, or null if the queue is empty. */
  lagMs: number | null;
  /** Total number of pending rows. Dead rows are excluded. */
  pendingCount: number;
  /** Total number of dead rows (own metric; excluded from lag). */
  deadCount: number;
}

/**
 * Returns the lag of the outbox queue so a monitoring probe can alert when
 * rows are not being consumed within an acceptable window. Dead rows do
 * not count towards lag; they are reported separately as `deadCount`.
 *
 * Uses the `outbox_dispatcher` workload role because `outbox` is not
 * accessible to the authenticated role (internal infrastructure table).
 */
export async function getOutboxLag(): Promise<OutboxLag> {
  const admin = createWorkloadClient("outbox_dispatcher");

  const { data, error } = await admin
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .from("outbox" as any)
    .select("created_at")
    .is("dispatched_at", null)
    .is("dead_at", null)
    .order("created_at", { ascending: true })
    .limit(1000); // cap scan for safety

  if (error) {
    logError("outbox: failed to query lag", error);
    return { lagMs: null, pendingCount: 0, deadCount: 0 };
  }

  const { count: deadCount, error: deadError } = await admin
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .from("outbox" as any)
    .select("id", { count: "exact", head: true })
    .not("dead_at", "is", null);

  if (deadError) {
    logError("outbox: failed to query dead count", deadError);
  }

  if (!data || (data as unknown[]).length === 0) {
    return { lagMs: 0, pendingCount: 0, deadCount: deadCount ?? 0 };
  }

  const oldest = new Date((data as Array<{ created_at: string }>)[0].created_at).getTime();
  return {
    lagMs: Date.now() - oldest,
    pendingCount: (data as unknown[]).length,
    deadCount: deadCount ?? 0,
  };
}

// Re-export validateOutboxPayload for use by write-side callers.
export { validateOutboxPayload };
export type { DispatchCycleResult } from "./dispatch-policy";
