/**
 * Issue #872: captive-portal and zero-rated network detection.
 *
 * `navigator.onLine` is true behind captive portals and walled gardens, so
 * we probe `/api/connectivity` with a random nonce and verify the HMAC it
 * returns. A portal answering every request with HTTP 200 HTML cannot
 * produce a matching MAC for a fresh nonce.
 *
 * The key is a public, build-time constant: this is an integrity check
 * against generic interception, not authentication. `public/sw.js` mirrors
 * these constants (it cannot import TypeScript).
 */

export type ConnectivityState = "online" | "captive" | "degraded" | "offline";

export const CONNECTIVITY_PATH = "/api/connectivity";
export const CONNECTIVITY_PROBE_KEY = "lafiya-connectivity-probe-v1";
/** Header set by proxy.ts on first-party card responses. */
export const ORIGIN_MARKER_HEADER = "x-lafiya-origin";
/** Network budget before card navigations fall back to the offline envelope. */
export const CARD_NAVIGATION_BUDGET_MS = 2500;
/** postMessage type the service worker uses to broadcast the classification. */
export const CONNECTIVITY_MESSAGE = "LAFIYA_CONNECTIVITY";
/** localStorage key for the persisted clock high-water mark (issue #1070). */
export const CLOCK_ANCHOR_STORAGE_KEY = "lafiya-clock-anchor-v1";

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function signConnectivityNonce(nonce: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(CONNECTIVITY_PROBE_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(nonce)));
}

export type ProbeOutcome =
  | { kind: "error" }
  | { kind: "timeout" }
  | { kind: "response"; verified: boolean; elapsedMs: number };

export function classifyProbe(
  outcome: ProbeOutcome,
  budgetMs: number = CARD_NAVIGATION_BUDGET_MS,
): ConnectivityState {
  if (outcome.kind === "error") return "offline";
  if (outcome.kind === "timeout") return "degraded";
  if (!outcome.verified) return "captive";
  return outcome.elapsedMs > budgetMs ? "degraded" : "online";
}

/**
 * Issue #1070: clock-skew-tolerant offline expiry.
 *
 * Offline freshness must never depend on the device wall clock alone: cheap
 * phones have wrong clocks and an attacker can roll the clock back to keep a
 * revoked or expired cached card alive. Instead we anchor on the signed server
 * timestamp captured at caching time (`signedAt`) plus monotonic elapsed time
 * (`performance.timeOrigin + performance.now()`), and persist the last seen
 * maximum of server time and device time across sessions. Any regression of
 * that high-water mark is treated as "time unknown".
 */

export type OfflineFreshness = "fresh" | "stale" | "unknown";

/** Persisted high-water mark used to detect wall-clock regressions. */
export interface ClockAnchor {
  /** Last seen max(server time, device time), epoch ms. */
  highWaterMs: number;
  /** Monotonic reading (timeOrigin + now) at the moment the anchor was taken. */
  monotonicMs: number;
}

export interface FreshnessInput {
  /** Signed server timestamp (epoch ms) captured when the envelope was cached. */
  signedAt: number;
  /** Envelope lifetime in ms, measured from `signedAt`. */
  ttlMs: number;
  /** Current monotonic reading: performance.timeOrigin + performance.now(). */
  monotonicNowMs: number;
  /** Current device wall clock, epoch ms. */
  deviceNowMs: number;
  /** Persisted anchor from a previous session, if any. */
  anchor?: ClockAnchor | null;
}

export interface FreshnessResult {
  state: OfflineFreshness;
  /** Monotonic elapsed time since the anchor was taken, when known. */
  elapsedMs: number | null;
  /** Updated anchor to persist for the next session. */
  anchor: ClockAnchor;
}

/**
 * Decide offline freshness without trusting a device clock that moves
 * backwards. Returns "unknown" whenever the wall clock regressed relative to
 * the persisted high-water mark, so callers can show a "freshness unknown"
 * state and never claim "fresh".
 */
export function evaluateOfflineFreshness(input: FreshnessInput): FreshnessResult {
  const { signedAt, ttlMs, monotonicNowMs, deviceNowMs, anchor } = input;

  // A regression of the wall clock below the persisted high-water mark means
  // the device clock is untrustworthy for this session.
  const regressed =
    anchor != null && deviceNowMs < anchor.highWaterMs;

  // Monotonic time must also never move backwards within a session.
  const monotonicRegressed =
    anchor != null && monotonicNowMs < anchor.monotonicMs;

  const nextHighWater = Math.max(
    signedAt,
    deviceNowMs,
    anchor?.highWaterMs ?? 0,
  );
  const nextAnchor: ClockAnchor = {
    highWaterMs: nextHighWater,
    monotonicMs: Math.max(monotonicNowMs, anchor?.monotonicMs ?? 0),
  };

  if (regressed || monotonicRegressed) {
    return { state: "unknown", elapsedMs: null, anchor: nextAnchor };
  }

  // Relative freshness is driven by monotonic elapsed time since the anchor,
  // so a wrong-but-stable clock still yields correct relative freshness.
  const elapsedMs =
    anchor != null
      ? monotonicNowMs - anchor.monotonicMs
      : Math.max(0, deviceNowMs - signedAt);

  const remaining = ttlMs - elapsedMs;
  return {
    state: remaining > 0 ? "fresh" : "stale",
    elapsedMs,
    anchor: nextAnchor,
  };
}
