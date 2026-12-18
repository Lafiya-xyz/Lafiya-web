/**
 * Offline-card readiness and eviction detection (Issue #875).
 *
 * WebKit ITP deletes all script-writable storage (Cache Storage, IndexedDB,
 * localStorage) for a site that hasn't been interacted with in 7 days of
 * browser use, unless it runs as an installed home-screen app. Other browsers
 * can also evict best-effort storage under pressure. This module inspects the
 * service worker's envelope cache from the page and compares it against a
 * small local marker so a lost offline copy is reported instead of failing
 * silently. See docs/card-caching-strategy.md > "Storage eviction".
 */

/** Kept in sync with `CARD_CACHE` in public/sw.js. */
export const CARD_ENVELOPE_CACHE = "lafiya-emergency-envelopes-v2";
/** Kept in sync with `CACHED_AT_HEADER` in public/offline-cache-helpers.js. */
const CACHED_AT_HEADER = "x-lafiya-cached-at";
/** Kept in sync with `SIGNED_AT_HEADER` in public/offline-cache-helpers.js. */
const SIGNED_AT_HEADER = "x-lafiya-signed-at";
/** Kept in sync with `OFFLINE_MAX_AGE_MS` in public/offline-cache-helpers.js. */
export const OFFLINE_MAX_AGE_MS = 72 * 60 * 60 * 1000;

export const READINESS_MARKER_KEY = "lafiya-offline-readiness-v1";
/** Persisted high-water mark of the newest trusted time seen on this device. */
export const CLOCK_HIGH_WATER_KEY = "lafiya-clock-high-water-v1";

export type ReadinessState =
  | "ready"
  | "stale"
  | "evicted"
  | "missing"
  | "unsupported"
  | "time-unknown";
export type StoragePlatform = "ios-installed" | "ios-tab" | "other";

export type ReadinessMarker = {
  /** Newest envelope `cachedAt` (ms) observed on this device. */
  lastEnvelopeAt: number;
  /** When an envelope was last confirmed present (ms). */
  lastVerifiedAt: number;
};

export type ReadinessReport = {
  state: ReadinessState;
  platform: StoragePlatform;
  newestCachedAt: number | null;
  marker: ReadinessMarker | null;
};

/**
 * Pure classification so it can be unit-tested without browser APIs.
 *
 * `signedAt` holds the signed server-time anchors (ms) captured at caching
 * time. Freshness is measured against the newest anchor, never against the
 * device clock alone. If the device clock has moved backwards relative to the
 * persisted high-water mark, or no signed anchor is available, the state is
 * reported as `time-unknown` so the UI never claims "fresh".
 */
export function assessReadiness(
  cachedAt: number[],
  marker: ReadinessMarker | null,
  now: number = Date.now(),
  signedAt: number[] = [],
  highWaterMark: number | null = null,
): {
  state: Exclude<ReadinessState, "unsupported">;
  newestCachedAt: number | null;
} {
  const valid = cachedAt.filter((t) => Number.isFinite(t));
  if (valid.length === 0) {
    return { state: marker ? "evicted" : "missing", newestCachedAt: null };
  }
  const newestCachedAt = Math.max(...valid);

  // A clock that moved backwards cannot be trusted for expiry decisions.
  if (highWaterMark !== null && Number.isFinite(highWaterMark) && now < highWaterMark) {
    return { state: "time-unknown", newestCachedAt };
  }

  const anchors = signedAt.filter((t) => Number.isFinite(t));
  if (anchors.length === 0) {
    return { state: "time-unknown", newestCachedAt };
  }
  const newestAnchor = Math.max(...anchors);
  // Never let a device clock earlier than the signed anchor shorten validity.
  const effectiveNow = Math.max(now, newestAnchor);
  return {
    state: effectiveNow - newestAnchor > OFFLINE_MAX_AGE_MS ? "stale" : "ready",
    newestCachedAt,
  };
}

export function detectStoragePlatform(env: {
  userAgent: string;
  maxTouchPoints?: number;
  standalone: boolean;
}): StoragePlatform {
  const isIos =
    /iPad|iPhone|iPod/.test(env.userAgent) ||
    (/Macintosh/.test(env.userAgent) && (env.maxTouchPoints ?? 0) > 1);
  if (!isIos) return "other";
  return env.standalone ? "ios-installed" : "ios-tab";
}

function readMarker(): ReadinessMarker | null {
  try {
    const raw = window.localStorage.getItem(READINESS_MARKER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ReadinessMarker;
    return Number.isFinite(parsed?.lastEnvelopeAt) ? parsed : null;
  } catch {
    return null;
  }
}

function writeMarker(marker: ReadinessMarker | null) {
  try {
    if (marker)
      window.localStorage.setItem(READINESS_MARKER_KEY, JSON.stringify(marker));
    else window.localStorage.removeItem(READINESS_MARKER_KEY);
  } catch {
    // Storage blocked (private mode); the check still reports cache state.
  }
}

function readHighWaterMark(): number | null {
  try {
    const raw = window.localStorage.getItem(CLOCK_HIGH_WATER_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeHighWaterMark(value: number) {
  try {
    window.localStorage.setItem(CLOCK_HIGH_WATER_KEY, String(value));
  } catch {
    // Storage blocked (private mode); the check still reports cache state.
  }
}

/** Browser-side readiness check. Only reads cache metadata, never envelopes. */
export async function checkOfflineReadiness(
  now: number = Date.now(),
): Promise<ReadinessReport> {
  const platform = detectStoragePlatform({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone:
      (navigator as Navigator & { standalone?: boolean }).standalone === true ||
      window.matchMedia?.("(display-mode: standalone)").matches === true,
  });
  if (typeof caches === "undefined") {
    return {
      state: "unsupported",
      platform,
      newestCachedAt: null,
      marker: null,
    };
  }

  const cachedAt: number[] = [];
  const signedAt: number[] = [];
  if (await caches.has(CARD_ENVELOPE_CACHE)) {
    const cache = await caches.open(CARD_ENVELOPE_CACHE);
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      const header = response?.headers.get(CACHED_AT_HEADER);
      if (header) cachedAt.push(Date.parse(header));
      const signedHeader = response?.headers.get(SIGNED_AT_HEADER);
      if (signedHeader) signedAt.push(Date.parse(signedHeader));
    }
  }

  const previous = readMarker();
  const previousHighWater = readHighWaterMark();
  const { state, newestCachedAt } = assessReadiness(
    cachedAt,
    previous,
    now,
    signedAt,
    previousHighWater,
  );

  // Advance the high-water mark only when the clock has not regressed.
  const validAnchors = signedAt.filter((t) => Number.isFinite(t));
  const newestAnchor = validAnchors.length > 0 ? Math.max(...validAnchors) : null;
  const trustedNow = Math.max(now, newestAnchor ?? now);
  if (previousHighWater === null || trustedNow >= previousHighWater) {
    writeHighWaterMark(trustedNow);
  }

  const marker =
    newestCachedAt !== null
      ? { lastEnvelopeAt: newestCachedAt, lastVerifiedAt: now }
      : previous;
  writeMarker(marker);
  return { state, platform, newestCachedAt, marker };
}

/** Acknowledge an eviction warning so it isn't shown again until next save. */
export function clearReadinessMarker() {
  writeMarker(null);
}
