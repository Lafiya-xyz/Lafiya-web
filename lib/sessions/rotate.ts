import type { SupabaseClient } from "@supabase/supabase-js";

import { logError, logInfo } from "@/lib/logging/logger";

/**
 * Privilege transitions that must replace the caller's session tokens (#1031).
 * Each value is written to the rotation log so a rotation can be attributed.
 */
export const SESSION_ROTATION_REASONS = [
  "mfa_step_up",
  "mfa_enrolled",
  "role_change",
] as const;

export type SessionRotationReason = (typeof SESSION_ROTATION_REASONS)[number];

export type RotateSessionResult = { rotated: true } | { rotated: false };

/**
 * Replaces the caller's refresh token at a privilege transition (#1031).
 *
 * refreshSession() exchanges the current refresh token for a new pair. With
 * refresh-token rotation enabled (supabase/config.toml), GoTrue revokes the
 * token it consumed, so a copy of the pre-transition token is rejected once
 * the reuse interval (10s) has passed. Concurrent requests from other tabs
 * that present that same token inside the interval still succeed, so they
 * recover through the same refresh instead of signing out.
 *
 * Limitation: the session id (auth.sessions row) is unchanged. GoTrue has no
 * server-side API to mint a new session without credentials, so a fresh
 * session id needs a real sign-in.
 *
 * Cookies are written by the caller's Supabase server client (its setAll),
 * so the new tokens and the rotated refresh token land in the same response.
 */
export async function rotateSession(
  supabase: SupabaseClient,
  reason: SessionRotationReason,
): Promise<RotateSessionResult> {
  const { data, error } = await supabase.auth.refreshSession();
  if (error || !data.session) {
    logError("Session rotation failed", error ?? new Error("no session"), {
      route_class: "authenticated",
      outcome: "failure",
      reason,
    });
    return { rotated: false };
  }

  // Audit: a rotation is recorded with its reason and user. Never the tokens.
  logInfo("session.rotated", {
    route_class: "authenticated",
    outcome: "success",
    reason,
    userId: data.user?.id,
  });
  return { rotated: true };
}
