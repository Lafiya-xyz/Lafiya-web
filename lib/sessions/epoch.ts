import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Session epoch (#1031). A per-user counter kept in app_metadata (service-role
 * writable only). Every role grant or revocation bumps it. Access tokens are
 * minted with the epoch they were issued under, so a session whose token
 * epoch is behind the user's current epoch must rotate before it is trusted.
 */
export const SESSION_EPOCH_KEY = "session_epoch";

function epochOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Reads the epoch a stored access token was issued under. The token is only
 * decoded here, not verified. That is safe because a tampered epoch fails
 * signature checks, and a stale token can only trigger a refresh, never
 * grant access.
 */
export function sessionEpochFromAccessToken(
  accessToken: string | undefined | null,
): number {
  const payload = accessToken?.split(".")[1];
  if (!payload) return 0;
  try {
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { app_metadata?: Record<string, unknown> };
    return epochOf(claims.app_metadata?.[SESSION_EPOCH_KEY]);
  } catch {
    return 0;
  }
}

/** The user's live epoch, from a user object returned by getUser(). */
export function currentSessionEpoch(
  user: { app_metadata?: Record<string, unknown> } | null | undefined,
): number {
  return epochOf(user?.app_metadata?.[SESSION_EPOCH_KEY]);
}

/** True when a session was issued before the user's latest epoch bump. */
export function isSessionEpochStale(
  tokenEpoch: number,
  currentEpoch: number,
): boolean {
  return tokenEpoch < currentEpoch;
}

/**
 * Advances a user's session epoch so every existing session rotates on its
 * next request (#1031). Call this from role grant and revocation paths.
 *
 * Reads the current app_metadata and writes it back with the epoch changed.
 * The full object is written because updateUserById replaces app_metadata,
 * and a partial write would drop `roles`.
 */
export async function bumpSessionEpoch(userId: string): Promise<number> {
  const admin = createAdminClient({ purpose: "session-epoch" });
  const { data, error: readError } = await admin.auth.admin.getUserById(userId);
  if (readError || !data.user) {
    throw readError ?? new Error("User not found for session epoch bump");
  }

  const next = currentSessionEpoch(data.user) + 1;
  const { error: writeError } = await admin.auth.admin.updateUserById(userId, {
    app_metadata: { ...data.user.app_metadata, [SESSION_EPOCH_KEY]: next },
  });
  if (writeError) throw writeError;
  return next;
}
