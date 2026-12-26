/**
 * Generic Cell Rate Algorithm (GCRA) rate-limiter abstraction (issue #793).
 *
 * Provides a single `LimiterResult` interface and a Postgres-backed GCRA
 * implementation that all rate/frequency limiting call sites can migrate to.
 * Existing `lib/rate-limit.ts` (failure-backoff lockouts) and
 * `lib/frequency-limit.ts` (fixed-window counters) remain as thin wrappers
 * until their call sites are migrated; new call sites should use this module.
 *
 * ## Algorithm
 * GCRA (also known as the "leaky bucket as a meter") models a virtual
 * scheduling queue. For a limit of `burst` requests per `periodSeconds`:
 *   - `emission_interval` = periodSeconds / burst
 *   - `tat` (theoretical arrival time) is stored per key in Postgres.
 *   - On each request the new TAT is max(now, tat) + emission_interval.
 *   - If new_tat - now > burst * emission_interval the request is denied.
 *
 * This gives smooth bursting without fixed windows, making it harder to
 * game with boundary-timing attacks.
 *
 * ## Postgres backing
 * The `gcra_consume` SQL function (see migration
 * `20261022120000_gcra_rate_limits.sql`) performs the GCRA arithmetic
 * atomically in a single `INSERT … ON CONFLICT DO UPDATE` so concurrent
 * calls from multiple Vercel instances never race.
 *
 * ## Standard headers
 * `limiterHeaders()` produces the standard `RateLimit` / `RateLimit-Policy`
 * headers described in draft-ietf-httpapi-ratelimit-headers-08, plus
 * `Retry-After` when the request is denied (issue #939).
 */

import { NextResponse } from "next/server";

import {
  type CostedOperation,
  COST_BUDGET_BURST,
  COST_BUDGET_PERIOD_SECONDS,
  OPERATION_COST_UNITS,
} from "@/lib/rate-limit-model";
import { createAdminClient } from "@/lib/supabase/admin";
import { logError } from "@/lib/logging/logger";

// ─── Public interface ────────────────────────────────────────────────────────

/**
 * The result returned by every limiter call site.
 * Supersedes the ad-hoc shapes in `RateLimitResult` and `FrequencyLimitResult`.
 */
export interface LimiterResult {
  /** Whether the request is allowed. */
  allowed: boolean;
  /** Remaining quota in the current window (0 when denied). */
  remaining: number;
  /**
   * Seconds the caller must wait before retrying (0 when allowed).
   * Suitable for `Retry-After` header.
   */
  retryAfter: number;
  /** Unix timestamp (seconds) at which the window resets. */
  resetAt: number;
}

// ─── Sharding / contention control (issue #1075) ─────────────────────────────

/**
 * Number of shards a hot GCRA key is spread across.
 *
 * Under a scan burst every request for the same key contends on one row's
 * `INSERT … ON CONFLICT DO UPDATE` lock. Sharding the key into `SHARD_COUNT`
 * independent rows spreads that lock across N rows, so the effective quota is
 * the sum of the shards.
 *
 * Accuracy bound: a caller is admitted while any shard still has quota, so the
 * worst-case over-admission is `SHARD_COUNT - 1` requests per burst window
 * (i.e. at most `burst * SHARD_COUNT` requests instead of `burst`). With the
 * default of 4 shards the error is bounded at 3 requests per window. Shards are
 * chosen by a per-process random offset so a single instance does not hammer
 * one shard, and the quota is divided evenly across shards.
 */
export const SHARD_COUNT = 4;

/** Per-process random shard offset so instances spread across shards. */
const SHARD_OFFSET = Math.floor(Math.random() * SHARD_COUNT);

/**
 * Strict statement lock timeout (ms) applied to every limiter RPC. A request
 * that cannot acquire the row lock within this budget fails fast instead of
 * queueing behind a burst, keeping p99 limiter latency bounded.
 */
export const LIMITER_LOCK_TIMEOUT_MS = 250;

/**
 * Failure policy for a limiter call.
 * - `open`:   admit the request when the limiter is unavailable (card reads —
 *             availability beats strictness; a read must not be blocked by a
 *             limiter outage).
 * - `closed`: deny the request when the limiter is unavailable (auth — a
 *             brute-force lockout must not be bypassed by a limiter outage).
 */
export type LimiterFailureMode = "open" | "closed";

export interface GcraConsumeOptions {
  /** Tokens to consume (default 1). */
  cost?: number;
  /** Behaviour when the limiter errors or times out (default `closed`). */
  onError?: LimiterFailureMode;
  /** Number of shards to spread the key across (default `SHARD_COUNT`). */
  shards?: number;
}

// ─── GCRA consume ────────────────────────────────────────────────────────────

/**
 * Consume `cost` tokens from the GCRA bucket for `key`.
 *
 * The key is sharded across `shards` rows (see `SHARD_COUNT`) to avoid hot-row
 * contention, and each RPC runs under a strict `lock_timeout`. On error or
 * timeout the call applies `onError`: fail-open (admit) for card reads,
 * fail-closed (deny) for auth. Every fail-open is logged as a value-free error
 * so it is observable and alertable.
 *
 * @param key          Opaque rate-limit key (never raw PHI — use hashed or
 *                     aggregate identifiers).
 * @param burst        Maximum burst size (number of requests allowed in a
 *                     single emission interval).
 * @param periodSeconds Window length in seconds.
 * @param options      Cost, failure mode and shard count.
 */
export async function gcraConsume(
  key: string,
  burst: number,
  periodSeconds: number,
  options: GcraConsumeOptions = {},
): Promise<LimiterResult> {
  const { cost = 1, onError = "closed", shards = SHARD_COUNT } = options;
  const shardCount = Math.max(1, Math.floor(shards));
  const shardBurst = Math.max(1, Math.ceil(burst / shardCount));
  const shardIndex = (SHARD_OFFSET + hashKey(key)) % shardCount;
  const shardKey = shardCount === 1 ? key : `${key}#s${shardIndex}`;

  const supabase = createAdminClient({ purpose: "rate-limit" });
  const { data, error } = await supabase
    .rpc("gcra_consume", {
      p_key: shardKey,
      p_burst: shardBurst,
      p_period_seconds: periodSeconds,
      p_cost: cost,
      p_lock_timeout_ms: LIMITER_LOCK_TIMEOUT_MS,
    })
    .single();

  if (error) {
    return handleLimiterFailure(key, burst, periodSeconds, onError, error);
  }

  const row = data as {
    allowed: boolean;
    remaining: number;
    retry_after_seconds: number;
    reset_at: string;
  };

  return {
    allowed: row.allowed,
    remaining: row.remaining,
    retryAfter: row.retry_after_seconds,
    resetAt: Math.floor(new Date(row.reset_at).getTime() / 1000),
  };
}

/** Stable, non-reversible shard selector derived from the opaque key. */
function hashKey(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Applies the configured failure policy and makes fail-open events observable.
 * The key is never logged — only the failure mode and a coarse error code.
 */
function handleLimiterFailure(
  key: string,
  burst: number,
  periodSeconds: number,
  onError: LimiterFailureMode,
  error: unknown,
): LimiterResult {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const errorCode =
    (error as { code?: string } | null)?.code ?? "limiter_unavailable";

  if (onError === "open") {
    logError("GCRA limiter fail-open", error, {
      limiter: "gcra",
      failure_mode: "open",
      error_code: errorCode,
      key_length: key.length,
    });
    return {
      allowed: true,
      remaining: 0,
      retryAfter: 0,
      resetAt: nowSeconds + Math.ceil(periodSeconds),
    };
  }

  logError("GCRA limiter fail-closed", error, {
    limiter: "gcra",
    failure_mode: "closed",
    error_code: errorCode,
    key_length: key.length,
  });
  return {
    allowed: false,
    remaining: 0,
    retryAfter: Math.max(1, Math.ceil(periodSeconds / Math.max(1, burst))),
    resetAt: nowSeconds + Math.ceil(periodSeconds),
  };
}

// ─── Standard headers ────────────────────────────────────────────────────────

/**
 * Produce standard `RateLimit` / `RateLimit-Policy` and (when denied)
 * `Retry-After` headers from a `LimiterResult`.
 *
 * Follows draft-ietf-httpapi-ratelimit-headers-08 (issue #939):
 * - `RateLimit-Policy`: the quota policy, e.g. `"60;w=60"` (quota;window).
 * - `RateLimit`: the current state, e.g. `"60;w=60, 42, 18"` — quota,
 *   remaining quota and seconds until reset (relative, as per the draft).
 * - `Retry-After`: seconds to wait (only when denied).
 *
 * The legacy `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`
 * fields are emitted alongside for clients written against the earlier
 * draft; they carry the same values.
 */
export function limiterHeaders(
  result: LimiterResult,
  burst: number,
  periodSeconds?: number,
): Record<string, string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const resetIn = Math.max(0, result.resetAt - nowSeconds);
  const remaining = Math.max(0, result.remaining);
  const window = periodSeconds ? `;w=${periodSeconds}` : "";

  const hdrs: Record<string, string> = {
    "RateLimit-Policy": `${burst}${window}`,
    RateLimit: `${burst}${window}, ${remaining}, ${resetIn}`,
    "RateLimit-Limit": String(burst),
    "RateLimit-Remaining": String(remaining),
    "RateLimit-Reset": String(resetIn),
  };

  if (!result.allowed) {
    hdrs["Retry-After"] = String(Math.max(1, result.retryAfter));
  }

  return hdrs;
}

/**
 * Produce the same standard headers from a fixed-window counter result
 * (`lib/frequency-limit.ts`), so public JSON APIs that still use the
 * fixed-window limiter emit an identical header shape (issue #939).
 */
export function fixedWindowHeaders(
  result: { allowed: boolean; count: number; retryAfterSeconds: number },
  maxCount: number,
  windowSeconds: number,
): Record<string, string> {
  const remaining = Math.max(0, maxCount - result.count);
  const resetIn = result.allowed ? windowSeconds : Math.max(0, result.retryAfterSeconds);

  const hdrs: Record<string, string> = {
    "RateLimit-Policy": `${maxCount};w=${windowSeconds}`,
    RateLimit: `${maxCount};w=${windowSeconds}, ${remaining}, ${resetIn}`,
    "RateLimit-Limit": String(maxCount),
    "RateLimit-Remaining": String(remaining),
    "RateLimit-Reset": String(resetIn),
  };

  if (!result.allowed) {
    hdrs["Retry-After"] = String(Math.max(1, result.retryAfterSeconds));
  }

  return hdrs;
}
