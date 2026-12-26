import type { SupabaseClient } from "@supabase/supabase-js";

import { logWarn } from "@/lib/logging/logger";
import type { Database } from "@/lib/supabase/types";

import {
  effectiveSessionLifetime,
  evaluateSessionLifetime,
  resolveSessionTiers,
  type SessionEndReason,
  type SessionTier,
} from "./policy";

export type SessionLifetimeCheck =
  | { status: "active" }
  | { status: "expired"; reason: SessionEndReason; tiers: SessionTier[] };

/**
 * Checks the caller's current session against the role-aware lifetime policy.
 *
 * Reads only: the touch that records last-seen runs separately, throttled.
 * Fails open on a read error. The access token has already been verified by
 * getUser(), so a transient database error must not sign out every user; the
 * check runs again on the next request.
 */
export async function checkSessionLifetime(
  supabase: SupabaseClient<Database>,
  { isAdmin, now }: { isAdmin: boolean; now: number },
): Promise<SessionLifetimeCheck> {
  const { data, error } = await supabase.rpc("my_session_lifetime");
  if (error) {
    logWarn("session_lifetime.read_failed", { error: error.message });
    return { status: "active" };
  }

  // No row yet: the session's first request. The touch creates it.
  const row = data?.[0];
  if (!row) return { status: "active" };

  const tiers = resolveSessionTiers({ isAdmin, isChw: row.is_chw });
  const decision = evaluateSessionLifetime({
    lifetime: effectiveSessionLifetime(tiers),
    issuedAt: row.issued_at_ms,
    lastSeenAt: row.last_seen_at_ms,
    now,
  });

  if (decision.status === "active") return { status: "active" };
  return { status: "expired", reason: decision.reason, tiers };
}

/**
 * Revokes the caller's current session and records the reason. Best effort:
 * the caller redirects to sign-in either way, and an unrevoked session is
 * checked again on the next request.
 */
export async function endSessionByPolicy(
  supabase: SupabaseClient<Database>,
  { reason, tiers }: { reason: SessionEndReason; tiers: SessionTier[] },
): Promise<void> {
  const { error } = await supabase.rpc("end_my_session_by_policy", {
    p_reason: reason,
    p_tiers: tiers,
  });
  if (error) {
    logWarn("session_lifetime.end_failed", { reason, error: error.message });
  }
}
