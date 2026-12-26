/**
 * Role-aware session lifetime policy.
 *
 * Every signed-in user gets the lifetime of each tier they hold, and the
 * most restrictive value wins: a CHW who is also an operator is held to the
 * admin idle timeout. Values are in milliseconds and are enforced on the
 * server by proxy.ts; the client never decides when a session ends.
 *
 * Pure functions only -- callers pass `now` (and the session timestamps), so
 * every boundary can be tested with an injected clock.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface SessionLifetime {
  /** Ends the session after this long without a request. */
  idleMs: number;
  /** Ends the session this long after it was issued, regardless of activity. */
  absoluteMs: number;
}

export const SESSION_LIFETIME_POLICY = {
  patient: { idleMs: 30 * DAY_MS, absoluteMs: 90 * DAY_MS },
  chw: { idleMs: 12 * HOUR_MS, absoluteMs: 7 * DAY_MS },
  admin: { idleMs: 15 * MINUTE_MS, absoluteMs: 8 * HOUR_MS },
  // Break-glass is a per-access grant; a session tagged with it gets the
  // shortest lifetime in the policy.
  break_glass: { idleMs: 30 * MINUTE_MS, absoluteMs: 30 * MINUTE_MS },
} as const satisfies Record<string, SessionLifetime>;

export type SessionTier = keyof typeof SESSION_LIFETIME_POLICY;

export type SessionEndReason = "idle_timeout" | "absolute_timeout";

export type SessionLifetimeDecision =
  | { status: "active"; expiresAt: number }
  | { status: "expired"; reason: SessionEndReason };

/**
 * The tiers that apply to a user. Everyone is a patient-tier account; admin
 * and CHW tiers are added on top. Break-glass is only added when the caller
 * knows the session was opened under a break-glass grant.
 */
export function resolveSessionTiers({
  isAdmin,
  isChw,
  isBreakGlass = false,
}: {
  isAdmin: boolean;
  isChw: boolean;
  isBreakGlass?: boolean;
}): SessionTier[] {
  const tiers: SessionTier[] = ["patient"];
  if (isAdmin) tiers.push("admin");
  if (isChw) tiers.push("chw");
  if (isBreakGlass) tiers.push("break_glass");
  return tiers;
}

/** The most restrictive idle and absolute limits across the given tiers. */
export function effectiveSessionLifetime(
  tiers: readonly SessionTier[],
): SessionLifetime {
  let idleMs = Number.POSITIVE_INFINITY;
  let absoluteMs = Number.POSITIVE_INFINITY;
  for (const tier of tiers) {
    const lifetime = SESSION_LIFETIME_POLICY[tier];
    idleMs = Math.min(idleMs, lifetime.idleMs);
    absoluteMs = Math.min(absoluteMs, lifetime.absoluteMs);
  }
  return { idleMs, absoluteMs };
}

/**
 * Decides whether a session is still within its lifetime at `now`.
 *
 * `lastSeenAt` is the throttled last-seen value, which can lag the real last
 * request by up to five minutes (see lib/sessions/throttle.ts). Idle is
 * therefore measured from that stored value, so idle expiry can happen up
 * to five minutes early for a session that was active shortly before.
 *
 * The absolute check is evaluated first, so a session past both limits is
 * reported as an absolute timeout.
 */
export function evaluateSessionLifetime({
  lifetime,
  issuedAt,
  lastSeenAt,
  now,
}: {
  lifetime: SessionLifetime;
  issuedAt: number;
  lastSeenAt: number;
  now: number;
}): SessionLifetimeDecision {
  const absoluteDeadline = issuedAt + lifetime.absoluteMs;
  const idleDeadline = lastSeenAt + lifetime.idleMs;
  if (now >= absoluteDeadline) {
    return { status: "expired", reason: "absolute_timeout" };
  }
  if (now >= idleDeadline) {
    return { status: "expired", reason: "idle_timeout" };
  }
  return {
    status: "active",
    expiresAt: Math.min(absoluteDeadline, idleDeadline),
  };
}
