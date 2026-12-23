/**
 * Pure dispatch policy for the transactional outbox (issue #1153).
 *
 * Kept free of database/server imports so failure classification, backoff
 * and row-state derivation can be unit-tested without Postgres. The
 * dispatcher (`dispatcher.ts`) owns all I/O; this module only decides
 * what should happen to a row.
 */

/** Explicit row states. `dead` rows are never claimed again until replayed. */
export type OutboxRowState = "pending" | "dispatched" | "dead";

/** Machine-readable reason a row was dead-lettered. Never carries payload. */
export type DeadReason =
  | "unknown_version"
  | "invalid_payload"
  | "permanent_error"
  | "max_attempts_exceeded";

/** Accurate counts for one dispatch cycle, returned on every path. */
export interface DispatchCycleResult {
  /** Rows claimed from the queue in this cycle. */
  claimed: number;
  /** Rows whose handler succeeded AND whose acknowledgement succeeded. */
  dispatched: number;
  /** Rows that failed transiently and were deferred for a later retry. */
  retried: number;
  /** Rows moved to the dead state in this cycle. */
  dead: number;
  /**
   * Rows preserved without acknowledgement because no handler is
   * registered (or the event is undocumented). They are delivered once a
   * handler exists; they are never silently dropped.
   */
  held: number;
  /**
   * Rows whose handler succeeded but whose acknowledgement failed. The
   * row stays pending, so it will be redelivered (handlers are
   * idempotent); it is not counted as dispatched.
   */
  ackFailed: number;
  /** Wall-clock duration of the cycle in milliseconds. */
  durationMs: number;
}

export function emptyDispatchResult(startedAt: number): DispatchCycleResult {
  return {
    claimed: 0,
    dispatched: 0,
    retried: 0,
    dead: 0,
    held: 0,
    ackFailed: 0,
    durationMs: Date.now() - startedAt,
  };
}

/** Default cap on delivery attempts before a row is dead-lettered. */
export const DEFAULT_MAX_ATTEMPTS = 8;

/** First retry delay; doubles per attempt up to {@link MAX_BACKOFF_MS}. */
export const BASE_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 3_600_000;

/**
 * Throw from a handler to signal a failure that retrying cannot fix
 * (e.g. an unknown schema version). The row goes straight to dead.
 */
export class PermanentDispatchError extends Error {
  readonly reason: DeadReason;

  constructor(reason: DeadReason, message?: string) {
    super(message ?? `permanent dispatch failure: ${reason}`);
    this.name = "PermanentDispatchError";
    this.reason = reason;
  }
}

const DEAD_LETTER_PREFIX = "dead-letter:";

/**
 * Classify a handler failure.
 *
 * - Permanent errors (explicit {@link PermanentDispatchError}, or the
 *   legacy `dead-letter: <reason>` message) go straight to dead.
 * - Transient errors retry until `attempts` reaches `maxAttempts`,
 *   then dead-letter so a poison event cannot clog the batch forever.
 */
export function classifyFailure(
  error: unknown,
  attempts: number,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
): { action: "dead"; reason: DeadReason } | { action: "retry" } {
  if (error instanceof PermanentDispatchError) {
    return { action: "dead", reason: error.reason };
  }
  if (error instanceof Error && error.message.startsWith(DEAD_LETTER_PREFIX)) {
    const detail = error.message.slice(DEAD_LETTER_PREFIX.length).trim();
    const reason: DeadReason =
      detail === "unknown_version" || detail === "invalid_payload"
        ? detail
        : "permanent_error";
    return { action: "dead", reason };
  }
  if (attempts >= maxAttempts) {
    return { action: "dead", reason: "max_attempts_exceeded" };
  }
  return { action: "retry" };
}

/**
 * Exponential backoff with full jitter: a random delay in
 * `[0, min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2^(attempts-1))]`.
 * `random` is injectable for deterministic tests.
 */
export function backoffMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempts - 1);
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
  return Math.floor(random() * ceiling);
}

/** Derive the explicit row state from its timestamps. */
export function rowState(row: {
  dispatched_at: string | null;
  dead_at?: string | null;
}): OutboxRowState {
  if (row.dead_at) return "dead";
  if (row.dispatched_at) return "dispatched";
  return "pending";
}
