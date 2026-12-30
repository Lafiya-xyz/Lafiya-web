// Pure, framework-agnostic helpers shared by the offline service worker
// (public/sw.js) and the unit tests. Keep this file free of any Service
// Worker / DOM globals so it can be imported and exercised under Node/vitest.

export const OFFLINE_BANNER_CLASS = "lafiya-offline-banner";

/**
 * Format an ISO timestamp into a human-readable, locale-aware string for the
 * "showing cached data as of …" indicator. Returns a safe fallback for
 * missing or unparseable input — the value we store is always a valid ISO
 * string we generate ourselves, so this is defensive only.
 */
export function formatCachedAt(isoString) {
  if (typeof isoString !== "string" || isoString.length === 0) {
    return "an unknown time";
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "an unknown time";
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Build the standalone HTML banner shown when a responder is reading a
 * previously-cached card without a network connection. Inline styles are
 * used on purpose: when offline the app's stylesheet may not be available
 * yet, and the indicator must be visible regardless.
 */
export function buildOfflineBannerHtml(isoString) {
  const when = formatCachedAt(isoString);
  return (
    `<div role="alert" aria-live="polite" class="${OFFLINE_BANNER_CLASS}" ` +
    `style="position:sticky;top:0;z-index:50;margin:0;padding:0.75rem 1rem;` +
    `background:#f59e0b;color:#1f2937;font:600 0.875rem/1.4 system-ui,-apple-system,` +
    `Segoe UI,Roboto,sans-serif;text-align:center;border-bottom:1px solid #b45309;">` +
    `Showing cached data as of ${when}. This may be out of date — ` +
    `verify with the patient or facility when you can.` +
    `</div>`
  );
}

/**
 * Inject the offline banner into a cached HTML document so it renders at the
 * top of the page even though the surrounding markup is a stale snapshot.
 * Inserted as the first child of <body>; if there is no <body> we prepend it
 * so the indicator still surfaces.
 */
export function injectOfflineBanner(html, isoString) {
  const banner = buildOfflineBannerHtml(isoString);
  if (typeof html !== "string" || html.length === 0) {
    return banner;
  }
  const match = /<body[^>]*>/i.exec(html);
  if (match) {
    const insertAt = match.index + match[0].length;
    return html.slice(0, insertAt) + banner + html.slice(insertAt);
  }
  return banner + html;
}

// ---------------------------------------------------------------------------
// Bounded cache accounting (entry-count + total-byte budget, LRU eviction).
//
// Cache Storage has no built-in TTL/LRU/size primitives, and we deliberately
// do NOT maintain a separate index (in IndexedDB or otherwise) to track it.
// A separate index can desync from the cache it describes if the service
// worker is terminated between "update the index" and "update the cache" —
// exactly the failure mode the eviction policy has to survive. Instead, the
// bookkeeping (last-accessed time, byte size) travels as headers on the
// cached Response itself, written in the *same* cache.put() call that stores
// the body. A single cache.put() is all-or-nothing (the spec requires the
// full body be buffered before the entry becomes visible to match()/keys()),
// so there is no intermediate state where content and metadata disagree —
// there is simply nothing else for the metadata to disagree with.
// ---------------------------------------------------------------------------

export const CACHED_AT_HEADER = "x-lafiya-cached-at";
export const LAST_ACCESSED_HEADER = "x-lafiya-last-accessed";
export const BODY_SIZE_HEADER = "x-lafiya-body-size";

// Defaults, sized against docs/perf-budget.md's per-card transfer budget
// (<=110 kB compressed, worst case with a photo). Cache Storage holds the
// decompressed HTML the response body is constructed from, and the photo
// itself is never cached by the service worker (it's a separate <img>
// request, not part of the navigation response) — so real per-entry cost is
// well under that ceiling. We budget for ~50 kB/entry average to leave
// headroom, which yields:
//   - maxEntries: 60   — a CHW/responder visiting ~20-30 distinct patient
//     cards a day (per the README's clinic-tablet / shared-device scenario)
//     gets 2-3 days of headroom before the count cap alone would evict
//     anything, and bounds the per-write enumeration cost (we list every
//     entry's headers on each write) to a small, fixed number.
//   - maxBytes: 3 MiB  — 60 * ~50 kB, comfortably inside what a low-end
//     Android device's storage-pressure eviction would tolerate for a single
//     origin (Chrome's origin quota is normally a percentage of free disk
//     space in the hundreds of MB to GB range even on cheap devices), while
//     being small enough that this cache is never the reason the browser
//     evicts the origin's storage wholesale.
export const CARD_CACHE_LIMITS = Object.freeze({
  maxEntries: 60,
  maxBytes: 3 * 1024 * 1024,
});

// Stylesheets are keyed by Next.js's build-hash filenames, so a new deploy
// produces brand-new URLs rather than overwriting old ones — the same
// unbounded-growth bug applies here, just slower (bounded by deploy
// frequency instead of patient visits). Only the current deploy's chunk(s)
// are ever useful; a couple of prior versions is generous slack.
export const STYLE_CACHE_LIMITS = Object.freeze({
  maxEntries: 6,
  maxBytes: 300 * 1024,
});

/**
 * Read the last-accessed timestamp (epoch ms) and body size (bytes) that
 * were stamped onto a cached Response's headers. Missing/unparseable values
 * default to 0 (i.e. "oldest possible" / "weighs nothing") — defensive only,
 * since every entry this module writes always has both headers; this path
 * matters if the cache format ever changes without a cache-name bump.
 */
export function readEntryMeta(headers) {
  const lastAccessed = Number(headers.get(LAST_ACCESSED_HEADER));
  const size = Number(headers.get(BODY_SIZE_HEADER));
  return {
    lastAccessed: Number.isFinite(lastAccessed) ? lastAccessed : 0,
    size: Number.isFinite(size) ? size : 0,
  };
}

/**
 * Build a new Headers instance carrying the cached-at display timestamp plus
 * the last-accessed/size bookkeeping fields, preserving whatever headers
 * (Content-Type etc.) the source response already had.
 */
export function withEntryMetaHeaders(
  sourceHeaders,
  { cachedAt, lastAccessed, size },
) {
  const headers = new Headers(sourceHeaders);
  headers.set(CACHED_AT_HEADER, cachedAt);
  headers.set(LAST_ACCESSED_HEADER, String(lastAccessed));
  headers.set(BODY_SIZE_HEADER, String(size));
  return headers;
}

/**
 * Pure eviction planner. Given the *other* entries already in a cache (never
 * including the entry about to be written — the caller excludes it) plus the
 * size of the incoming entry, decide which existing entries must be evicted,
 * least-recently-accessed first, to keep the cache within budget, and
 * whether the incoming entry can be admitted at all.
 *
 * `protectedKeys` are never chosen as eviction victims (e.g. an entry
 * currently being served to an in-flight request) — if the budget can't be
 * met without evicting a protected key, admission fails instead.
 *
 * An incoming entry larger than maxBytes on its own can never be admitted,
 * no matter how much is evicted — the caller should simply not cache it.
 *
 * @param {{
 *   entries: Array<{ key: string, size: number, lastAccessed: number }>,
 *   incomingSize: number,
 *   maxEntries: number,
 *   maxBytes: number,
 *   protectedKeys?: string[],
 * }} options
 */
export function planCacheAdmission({
  entries,
  incomingSize,
  maxEntries,
  maxBytes,
  protectedKeys = [],
}) {
  if (incomingSize > maxBytes) {
    return { admit: false, toEvict: [] };
  }

  const protectedSet = new Set(protectedKeys);
  const kept = new Map(entries.map((entry) => [entry.key, entry]));
  const evictionOrder = entries
    .filter((entry) => !protectedSet.has(entry.key))
    .slice()
    .sort((a, b) => a.lastAccessed - b.lastAccessed);

  const totalSize = () =>
    incomingSize +
    Array.from(kept.values()).reduce((sum, entry) => sum + entry.size, 0);
  const totalCount = () => kept.size + 1;

  const toEvict = [];
  for (const candidate of evictionOrder) {
    if (totalSize() <= maxBytes && totalCount() <= maxEntries) break;
    if (!kept.has(candidate.key)) continue;
    kept.delete(candidate.key);
    toEvict.push(candidate.key);
  }

  const admit = totalSize() <= maxBytes && totalCount() <= maxEntries;
  return { admit, toEvict };
}

/**
 * Orchestrate planCacheAdmission against a real (or fake, for tests)
 * Cache-like object exposing async keys()/match()/put()/delete(). Evicts
 * whatever planCacheAdmission decides must go and reports whether the
 * incoming entry may be written.
 *
 * Each cache.delete() below is its own atomic operation — if the caller (or
 * the browser) terminates midway through the loop, every delete that has
 * already resolved is permanently applied and every one that hasn't simply
 * never happened. There is no partial/corrupt entry possible, and a retried
 * call converges the cache to the same target state (idempotent).
 *
 * @param {{
 *   cache: {
 *     keys: () => Promise<Array<{ url: string }>>,
 *     match: (request: any) => Promise<Response | undefined>,
 *     put: (request: any, response: Response) => Promise<void>,
 *     delete: (request: any) => Promise<boolean>,
 *   },
 *   incomingRequest: { url: string } | string,
 *   incomingSize: number,
 *   maxEntries: number,
 *   maxBytes: number,
 *   protectedKeys?: string[],
 * }} options
 */
export async function enforceCacheBudget({
  cache,
  incomingRequest,
  incomingSize,
  maxEntries,
  maxBytes,
  protectedKeys = [],
}) {
  const incomingUrl =
    typeof incomingRequest === "string" ? incomingRequest : incomingRequest.url;

  const keys = await cache.keys();
  const candidates = [];
  for (const key of keys) {
    const keyUrl = key.url;
    if (keyUrl === incomingUrl) continue;
    const response = await cache.match(key);
    if (!response) continue;
    candidates.push({ key, keyUrl, ...readEntryMeta(response.headers) });
  }

  const plan = planCacheAdmission({
    entries: candidates.map(({ keyUrl, size, lastAccessed }) => ({
      key: keyUrl,
      size,
      lastAccessed,
    })),
    incomingSize,
    maxEntries,
    maxBytes,
    protectedKeys,
  });

  const victims = candidates.filter((entry) =>
    plan.toEvict.includes(entry.keyUrl),
  );
  const evicted = [];
  for (const victim of victims) {
    await cache.delete(victim.key);
    evicted.push(victim.keyUrl);
  }

  return { admit: plan.admit, evicted };
}

// ---------------------------------------------------------------------------
// Offline freshness policy (spike deliverable for issue #161).
//
// This module deliberately reasons about ONLY ONE of two independent
// freshness axes a responder cares about:
//
//   1. CACHED FRESHNESS — how long ago *this HTML snapshot* was stored by the
//      service worker (the x-lafiya-cached-at header). It is purely a
//      client-side "last time we successfully rendered this card" timestamp
//      and says nothing about whether the underlying patient data is still
//      current.
//
//   2. ON-CHAIN / ATTESTATION FRESHNESS — how recently the patient's
//      verification/attestation was (re)issued on-chain. That is a separate
//      field surfaced by the card page from the attestation record; the
//      service worker never stamps or validates it, and it must be re-checked
//      online. A card can be cache-fresh (served from a snapshot taken
//      yesterday) while attestation-stale (verification expired last month),
//      or vice-versa. The offline cache only ever reasons about axis #1;
//      axis #2 is out of scope for the offline banner beyond surfacing the
//      cached attestation date when present (see the spike doc).
//
// Thresholds (full rationale + clinical safety analysis in
// issues/issue-11-offline-freshness-policy.md):
//   - FRESH_WINDOW_MS = 7d  — routine clinical snapshot still trustworthy for
//     reading; normal "cached as of" banner.
//   - HARD_EXPIRY_MS  = 30d — beyond any defensible clinical usefulness for a
//     possibly-medical emergency card; we REFUSE to serve a snapshot this old
//     and fall back to an honest "too old to trust" empty state instead.
//   - The band 7d < age <= 30d is STALE: we still serve (offline usefulness
//     matters) but escalate the warning colour/copy so a responder knows the
//     details may have changed.
// ---------------------------------------------------------------------------
export const OFFLINE_FRESHNESS_POLICY = Object.freeze({
  FRESH_WINDOW_MS: 7 * 24 * 60 * 60 * 1000,
  HARD_EXPIRY_MS: 30 * 24 * 60 * 60 * 1000,
});

export const FRESHNESS_STATE = Object.freeze({
  FRESH: "fresh",
  STALE: "stale",
  EXPIRED: "expired",
  UNKNOWN: "unknown",
});

// ---------------------------------------------------------------------------
// Clock-skew-tolerant time anchors (issue #1070).
//
// Offline freshness must not depend on the device wall clock: cheap phones
// have wrong clocks and an attacker can set the clock back to keep a revoked
// or expired card alive. Instead we anchor on the *signed server time*
// (`signedAt`) captured when the card was cached, and measure elapsed time
// with the monotonic clock (`performance.timeOrigin + performance.now()`),
// which cannot be moved backwards by the user.
//
// Across sessions we persist the greatest time we have ever observed
// (server time or device time). If the device clock is ever seen to move
// backwards relative to that high-water mark, we treat time as UNKNOWN and
// never claim a card is "fresh".
// ---------------------------------------------------------------------------

export const TIME_ANCHOR_STORAGE_KEY = "lafiya-offline-time-anchor-v1";

/** Read the monotonic clock in ms (epoch-aligned, but never moves backwards). */
export function readMonotonicNow(perf = globalThis.performance) {
  if (
    perf &&
    typeof perf.now === "function" &&
    typeof perf.timeOrigin === "number" &&
    Number.isFinite(perf.timeOrigin)
  ) {
    const now = perf.timeOrigin + perf.now();
    if (Number.isFinite(now)) return now;
  }
  return null;
}

/**
 * Capture the anchors recorded at caching time: the signed server time, the
 * monotonic clock reading, and the device wall clock. Any of the latter two
 * may be null when unavailable.
 */
export function captureTimeAnchor(signedAt, { perf, wallNow } = {}) {
  const monotonic = readMonotonicNow(perf);
  const wall =
    typeof wallNow === "number" && Number.isFinite(wallNow)
      ? wallNow
      : Date.now();
  return {
    signedAt: typeof signedAt === "string" ? signedAt : null,
    monotonic,
    wall,
  };
}

/**
 * Persist the greatest time ever observed (server or device) so a later
 * session can detect a clock that has been moved backwards. Returns the
 * updated high-water mark. Storage failures are swallowed: losing the mark
 * only degrades to "time unknown", never to a false "fresh".
 */
export function recordObservedTime(
  { signedAt, wallNow } = {},
  storage = safeLocalStorage(),
) {
  const candidates = [];
  if (typeof signedAt === "string") {
    const parsed = new Date(signedAt).getTime();
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }
  if (typeof wallNow === "number" && Number.isFinite(wallNow)) {
    candidates.push(wallNow);
  }
  const observed = candidates.length ? Math.max(...candidates) : null;
  const previous = readObservedTime(storage);
  const next =
    observed === null
      ? previous
      : previous === null
        ? observed
        : Math.max(previous, observed);
  if (next !== null && storage) {
    try {
      storage.setItem(TIME_ANCHOR_STORAGE_KEY, String(next));
    } catch {
      // ignore quota / privacy-mode failures
    }
  }
  return next;
}

/** Read the persisted high-water mark (epoch ms), or null if never recorded. */
export function readObservedTime(storage = safeLocalStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(TIME_ANCHOR_STORAGE_KEY);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function safeLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Detect a device clock that has moved backwards relative to the persisted
 * high-water mark. A regression means we can no longer trust any wall-clock
 * based reasoning, so callers must treat time as UNKNOWN.
 */
export function hasClockRegressed(
  wallNow = Date.now(),
  storage = safeLocalStorage(),
) {
  const observed = readObservedTime(storage);
  if (observed === null) return false;
  return wallNow < observed;
}

/**
 * Compute the elapsed time since caching using the monotonic clock when
 * available, falling back to the wall clock only when the monotonic reading
 * is missing. Returns null when elapsed time cannot be determined.
 */
export function computeElapsedMs(anchor, { perf, wallNow } = {}) {
  if (!anchor || typeof anchor !== "object") return null;
  const monotonicNow = readMonotonicNow(perf);
  if (
    typeof anchor.monotonic === "number" &&
    Number.isFinite(anchor.monotonic) &&
    monotonicNow !== null
  ) {
    const elapsed = monotonicNow - anchor.monotonic;
    return elapsed >= 0 ? elapsed : null;
  }
  const wall =
    typeof wallNow === "number" && Number.isFinite(wallNow)
      ? wallNow
      : Date.now();
  if (typeof anchor.wall === "number" && Number.isFinite(anchor.wall)) {
    const elapsed = wall - anchor.wall;
    return elapsed >= 0 ? elapsed : null;
  }
  return null;
}

/**
 * Classify freshness from a signed server-time anchor plus monotonic elapsed
 * time. Never trusts the device clock for the age itself. Returns UNKNOWN
 * when the anchor is missing/unparseable, elapsed time cannot be computed,
 * or the device clock has regressed.
 */
export function classifyAnchoredFreshness(
  anchor,
  { perf, wallNow, storage } = {},
) {
  const wall =
    typeof wallNow === "number" && Number.isFinite(wallNow)
      ? wallNow
      : Date.now();
  if (hasClockRegressed(wall, storage ?? safeLocalStorage())) {
    return { state: FRESHNESS_STATE.UNKNOWN, ageMs: null, signedAt: null };
  }
  if (!anchor || typeof anchor !== "object" || typeof anchor.signedAt !== "string") {
    return { state: FRESHNESS_STATE.UNKNOWN, ageMs: null, signedAt: null };
  }
  const signedAtMs = new Date(anchor.signedAt).getTime();
  if (!Number.isFinite(signedAtMs)) {
    return { state: FRESHNESS_STATE.UNKNOWN, ageMs: null, signedAt: null };
  }
  const elapsed = computeElapsedMs(anchor, { perf, wallNow: wall });
  if (elapsed === null) {
    return { state: FRESHNESS_STATE.UNKNOWN, ageMs: null, signedAt: anchor.signedAt };
  }
  let state;
  if (elapsed <= OFFLINE_FRESHNESS_POLICY.FRESH_WINDOW_MS) {
    state = FRESHNESS_STATE.FRESH;
  } else if (elapsed <= OFFLINE_FRESHNESS_POLICY.HARD_EXPIRY_MS) {
    state = FRESHNESS_STATE.STALE;
  } else {
    state = FRESHNESS_STATE.EXPIRED;
  }
  return { state, ageMs: elapsed, signedAt: anchor.signedAt };
}

/**
 * Classify a cached snapshot's age into a freshness state. Pure and
 * timezone-safe (everything resolves to epoch ms). Never throws — an
 * unparseable timestamp is treated as the most conservative state (expired),
 * because it is safer to refuse an unverifiable snapshot than to serve it.
 *
 * @param {string} cachedAtIso - value of the x-lafiya-cached-at header.
 * @param {number} [nowMs] - current epoch ms (injectable for tests).
 */
export function classifyCachedFreshness(cachedAtIso, nowMs = Date.now()) {
  const cachedAt = new Date(cachedAtIso).getTime();
  if (!Number.isFinite(cachedAt) || cachedAt > nowMs) {
    // Unparseable, or implausibly-in-the-future (clock skew) -> refuse.
    return { state: FRESHNESS_STATE.EXPIRED, ageMs: Infinity, cachedAt: NaN };
  }
  const ageMs = nowMs - cachedAt;
  let state;
  if (ageMs <= OFFLINE_FRESHNESS_POLICY.FRESH_WINDOW_MS) {
    state = FRESHNESS_STATE.FRESH;
  } else if (ageMs <= OFFLINE_FRESHNESS_POLICY.HARD_EXPIRY_MS) {
    state = FRESHNESS_STATE.STALE;
  } else {
    state = FRESHNESS_STATE.EXPIRED;
  }
  return { state, ageMs, cachedAt };
}

/**
 * Build the offline banner for a given freshness state. `fresh` keeps the
 * existing amber wording/colour; `stale` escalates to a red, explicit
 * "details may have changed" warning. (Expired snapshots are never served,
 * so there is no expired banner — see buildOfflineNavigationResponse.)
 *
 * @param {string} isoString - ISO timestamp of when the snapshot was cached.
 * @param {typeof FRESHNESS_STATE[keyof typeof FRESHNESS_STATE]} [state] -
 *   freshness state; defaults to FRESH. Only FRESH and STALE render a banner.
 */
export function buildFreshnessBannerHtml(isoString, state = FRESHNESS_STATE.FRESH) {
  if (state === FRESHNESS_STATE.UNKNOWN) {
    return (
      `<div role="alert" aria-live="assertive" class="${OFFLINE_BANNER_CLASS}" ` +
      `style="position:sticky;top:0;z-index:50;margin:0;padding:0.75rem 1rem;` +
      `background:#6b7280;color:#f9fafb;font:600 0.875rem/1.4 system-ui,-apple-system,` +
      `Segoe UI,Roboto,sans-serif;text-align:center;border-bottom:1px solid #374151;">` +
      `Freshness unknown — this device's clock could not be trusted, so we ` +
      `can't tell how old this cached card is. Treat allergy, medication, and ` +
      `condition details as possibly out of date and verify with the patient ` +
      `or facility.` +
      `</div>`
    );
  }
  if (state === FRESHNESS_STATE.STALE) {
    const when = formatCachedAt(isoString);
    return (
      `<div role="alert" aria-live="assertive" class="${OFFLINE_BANNER_CLASS}" ` +
      `style="position:sticky;top:0;z-index:50;margin:0;padding:0.75rem 1rem;` +
      `background:#ef4444;color:#1f2937;font:600 0.875rem/1.4 system-ui,-apple-system,` +
      `Segoe UI,Roboto,sans-serif;text-align:center;border-bottom:1px solid #991b1b;">` +
      `Cached ${when} — over a week old. Allergy, medication, and condition ` +
      `details may have changed. Verify with the patient or facility before ` +
      `trusting this card.` +
      `</div>`
    );
  }
  return buildOfflineBannerHtml(isoString);
}

/**
 * Inject an already-built banner HTML string into a cached document (first
 * child of <body>, or prepended if there is no <body>). Shared by
 * injectOfflineBanner and the freshness-aware path so both produce identical
 * insertion semantics.
 */
export function injectBanner(html, bannerHtml) {
  if (typeof html !== "string" || html.length === 0) {
    return bannerHtml;
  }
  const match = /<body[^>]*>/i.exec(html);
  if (match) {
    const insertAt = match.index + match[0].length;
    return html.slice(0, insertAt) + bannerHtml + html.slice(insertAt);
  }
  return bannerHtml + html;
}

// Honest empty state used when a cached snapshot is older than HARD_EXPIRY_MS
// and therefore unsafe to display. Deliberately distinct copy from the
// never-visited fallback so a responder understands WHY nothing is shown.
export const OFFLINE_EXPIRED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lafiya — offline</title>
</head>
<body style="margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1020;color:#e5e7eb;">
<div style="max-width:32rem;margin:0 auto;padding:3rem 1.5rem;">
<h1 style="color:#ef4444;">Cached card too old to trust</h1>
<p>This emergency card was last opened on this device more than 30 days ago. Medical details such as allergies or medications may have changed, so we won't show a snapshot we can't vouch for.</p>
<p>Reconnect to the network to load the current, verified card — or ask the patient to confirm their details directly.</p>
</div>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Offline-navigation response shaping (shared by the "network failed, serve
// from cache" path in sw.js). Kept here, and exercised directly by tests, so
// the "evicted card -> honest fallback, not a crash" invariant is verified
// against the same decision logic sw.js actually runs, not a re-description
// of it.
// ---------------------------------------------------------------------------

export const OFFLINE_FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lafiya — offline</title>
</head>
<body style="margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1020;color:#e5e7eb;">
<div style="max-width:32rem;margin:0 auto;padding:3rem 1.5rem;">
<h1 style="color:#f59e0b;">No cached card available</h1>
<p>This emergency card hasn't been opened on this device before, so there's nothing to show without a network connection.</p>
<p>Open the card once while online and it will be saved automatically — then it's readable in a dead zone.</p>
</div>
</body>
</html>`;

/**
 * Decide what HTML to serve for an offline card navigation, applying the
 * offline freshness policy (issue #161):
 *   - no cached HTML  -> honest "never visited" fallback (unchanged).
 *   - fresh snapshot  -> cached document with the normal "cached as of"
 *                        banner injected.
 *   - stale snapshot  -> cached document with the escalated red warning
 *                        (still served: offline usefulness matters).
 *   - expired snapshot -> REFUSED; we serve the distinct "cached card too
 *                        old to trust" empty state rather than a possibly
 *                        dangerous, silently-stale medical snapshot.
 *
 * `now` is injectable so tests exercise every freshness branch
 * deterministically against the same cache helpers sw.js runs.
 */
export function buildOfflineNavigationResponse({
  cachedHtml,
  cachedAt,
  now = Date.now(),
  anchor = null,
  perf = undefined,
  storage = undefined,
}) {
  if (typeof cachedHtml !== "string" || cachedHtml.length === 0) {
    return { html: OFFLINE_FALLBACK_HTML, fromCache: false, freshness: null };
  }
  // Prefer the signed server-time anchor + monotonic elapsed time when one is
  // available; fall back to the legacy wall-clock classification otherwise.
  const { state } = anchor
    ? classifyAnchoredFreshness(anchor, { perf, wallNow: now, storage })
    : classifyCachedFreshness(cachedAt, now);
  if (state === FRESHNESS_STATE.EXPIRED) {
    return { html: OFFLINE_EXPIRED_HTML, fromCache: false, freshness: state };
  }
  const banner = buildFreshnessBannerHtml(cachedAt, state);
  return { html: injectBanner(cachedHtml, banner), fromCache: true, freshness: state };
}

// ---------------------------------------------------------------------------
// Versioned offline envelope protocol (Epic #174)
// ---------------------------------------------------------------------------

export const OFFLINE_ENVELOPE_VERSION = 1;
export const OFFLINE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const OFFLINE_SOURCE_ID = "lafiya-offline-envelope-source";

function canonicalEnvelopePayload(value) {
  return JSON.stringify(value);
}

async function sha256(value) {
  if (!globalThis.crypto?.subtle) return null;
  const bytes = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function extractSourceHtml(html) {
  if (typeof html !== "string" || html.length > 128 * 1024) return null;
  const match = new RegExp(
    `<script[^>]*id=["']${OFFLINE_SOURCE_ID}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i",
  ).exec(html);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

// Issue #1043: projection keys of the special-category fields (mirrors
// SPECIAL_CATEGORY_FIELDS in lib/emergency/special-category.ts). They are
// dropped at cache admission so no special-category value is ever stored.
const SPECIAL_CATEGORY_PROJECTION_KEYS = ["medications", "chronicConditions"];

function withoutSpecialCategory(projection) {
  const out = { ...projection };
  for (const key of SPECIAL_CATEGORY_PROJECTION_KEYS) out[key] = null;
  return out;
}

function validProjection(projection) {
  const validString = (value, max = 200) =>
    value === null || (typeof value === "string" && value.length <= max);
  const validList = (value) =>
    value === null ||
    (Array.isArray(value) &&
      value.length <= 20 &&
      value.every((item) => typeof item === "string" && item.length <= 200));
  const validContacts =
    projection?.emergencyContacts === null ||
    (Array.isArray(projection?.emergencyContacts) &&
      projection.emergencyContacts.length <= 3 &&
      projection.emergencyContacts.every(
        (contact) =>
          contact &&
          typeof contact === "object" &&
          validString(contact.name) &&
          validString(contact.phone, 32) &&
          validString(contact.relationship),
      ));
  return (
    projection &&
    typeof projection === "object" &&
    !Array.isArray(projection) &&
    validString(projection.name) &&
    validString(projection.bloodGroup, 8) &&
    validString(projection.genotype, 8) &&
    validString(projection.language) &&
    (projection.age === null || Number.isInteger(projection.age)) &&
    validList(projection.allergies) &&
    validList(projection.medications) &&
    validList(projection.chronicConditions) &&
    validContacts
  );
}

/** Extract and integrity-protect the server-rendered source; null denies cache admission. */
export async function createOfflineEnvelope(html, cachedAt, options = {}) {
  const source = extractSourceHtml(html);
  if (
    !source ||
    source.version !== OFFLINE_ENVELOPE_VERSION ||
    source.offlineAllowed !== true ||
    !validProjection(source.projection) ||
    typeof source.authorizationExpiresAt !== "string" ||
    typeof source.recordUpdatedAt !== "string" ||
    typeof source.signedAt !== "string" ||
    !source.trust ||
    typeof source.trust !== "object" ||
    typeof source.trust.state !== "string" ||
    (source.trust.updatedAt !== null &&
      typeof source.trust.updatedAt !== "string")
  ) {
    return null;
  }
  const anchor = captureTimeAnchor(source.signedAt, options);
  const payload = {
    version: OFFLINE_ENVELOPE_VERSION,
    authorizationKind:
      source.authorizationKind === "capability" ? "capability" : "legacy",
    authorizationExpiresAt: source.authorizationExpiresAt,
    recordUpdatedAt: source.recordUpdatedAt,
    signedAt: source.signedAt,
    trust: {
      state: source.trust.state,
      updatedAt: source.trust.updatedAt ?? null,
    },
    projection: withoutSpecialCategory(source.projection),
    cachedAt,
    timeAnchor: anchor,
  };
  const integrity = await sha256(canonicalEnvelopePayload(payload));
  if (!integrity) return null;
  return { ...payload, integrity };
}

export async function validateOfflineEnvelope(envelope, nowIso, options = {}) {
  if (
    !envelope ||
    typeof envelope !== "object" ||
    envelope.version !== OFFLINE_ENVELOPE_VERSION ||
    typeof envelope.integrity !== "string" ||
    !validProjection(envelope.projection)
  ) {
    return { valid: false, reason: "corrupted" };
  }
  const { integrity, ...payload } = envelope;
  const expected = await sha256(canonicalEnvelopePayload(payload));
  if (!expected || expected !== integrity)
    return { valid: false, reason: "corrupted" };
  const now = new Date(nowIso).getTime();
  const cachedAt = new Date(envelope.cachedAt).getTime();
  const authorizationExpiry = new Date(
    envelope.authorizationExpiresAt,
  ).getTime();
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(cachedAt) ||
    !Number.isFinite(authorizationExpiry)
  ) {
    return { valid: false, reason: "corrupted" };
  }
  // Age is measured from the signed server-time anchor plus monotonic elapsed
  // time when available, so moving the device clock back cannot extend
  // validity. Without a usable anchor we fall back to the legacy wall-clock
  // comparison (which is conservative: a future cachedAt is rejected).
  const anchor =
    envelope.timeAnchor && typeof envelope.timeAnchor === "object"
      ? envelope.timeAnchor
      : null;
  let ageMs;
  if (anchor && typeof anchor.signedAt === "string") {
    const elapsed = computeElapsedMs(anchor, {
      perf: options.perf,
      wallNow: now,
    });
    // Take the larger of the two ages: a disagreeing clock can only shorten
    // validity, never extend it.
    ageMs = elapsed === null ? Infinity : Math.max(elapsed, now - cachedAt);
  } else {
    ageMs = now - cachedAt;
  }
  if (ageMs > OFFLINE_MAX_AGE_MS || now >= authorizationExpiry) {
    return { valid: false, reason: "expired" };
  }
  return { valid: true, reason: null };
}

export function offlineEnvelopeResponse(envelope) {
  return new Response(JSON.stringify(envelope), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// A null list means the value was not stored for offline use (or withheld).
// Never render that as "None recorded": a responder must check online.
const OFFLINE_SPECIAL_NOT_STORED =
  "Not stored offline. Check online for current details.";

function displayList(value, nullText = "Withheld by patient") {
  if (value === null) return nullText;
  return value.length ? value.map(escapeHtml).join(", ") : "None recorded";
}

function displayTime(value) {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? "Unavailable" : time.toLocaleString();
}

/** Deliberately simple, self-contained, unhydrated offline presentation. */
export function renderOfflineEnvelope(envelope, reason = null, options = {}) {
  if (!envelope) {
    const expired = reason === "expired";
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lafiya — offline</title><body style="font:16px/1.5 system-ui;margin:0;background:#0b1020;color:#f8fafc"><main style="max-width:42rem;margin:auto;padding:2rem 1.25rem"><h1>${expired ? "Cached card needs reconnection" : "No safe cached card available"}</h1><p>${expired ? "This cached emergency card is older than Lafiya’s safety window or its authorization has expired. Reconnect to check current access and record information." : "This card has not been safely cached on this device, or its saved data was corrupted. Reconnect to retrieve it."}</p></main></body></html>`;
  }
  const p = envelope.projection;
  const contacts =
    p.emergencyContacts === null
      ? "Withheld by patient"
      : p.emergencyContacts
          .map(
            (contact) =>
              `<li><strong>${escapeHtml(contact.name ?? "Emergency contact")}</strong> — ${escapeHtml(contact.relationship ?? "")}: ${escapeHtml(contact.phone ?? "Unavailable")}</li>`,
          )
          .join("") || "None recorded";
  const anchor =
    envelope.timeAnchor && typeof envelope.timeAnchor === "object"
      ? envelope.timeAnchor
      : null;
  const freshness = anchor
    ? classifyAnchoredFreshness(anchor, options)
    : { state: FRESHNESS_STATE.UNKNOWN };
  const unknown = freshness.state === FRESHNESS_STATE.UNKNOWN;
  const bannerStyle = unknown
    ? "padding:1rem;background:#6b7280;color:#f9fafb;border-bottom:1px solid #374151"
    : "padding:1rem;background:#fef3c7;color:#78350f;border-bottom:1px solid #d97706";
  const bannerCopy = unknown
    ? `<strong>Freshness unknown.</strong> This device's clock could not be trusted, so we can't tell how old this cached card is. Treat allergy, medication, and condition details as possibly out of date and verify with the patient or facility.`
    : `<strong>Cached emergency information.</strong> Cached on ${escapeHtml(displayTime(envelope.cachedAt))}. Current authorization and revocation cannot be checked offline. Record updated: ${escapeHtml(displayTime(envelope.recordUpdatedAt))}. Verification evidence last observed: ${escapeHtml(displayTime(envelope.trust.updatedAt))}.`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lafiya — cached emergency card</title><body style="font:16px/1.5 system-ui;margin:0;background:#fff;color:#18181b"><aside role="alert" style="${bannerStyle}">${bannerCopy}</aside><main style="max-width:42rem;margin:auto;padding:1.5rem"><h1>${escapeHtml(p.name ?? "Name withheld")}</h1>${p.age === null ? "" : `<p>${escapeHtml(p.age)} years old</p>`}<h2>Critical emergency information</h2><dl><dt>Blood group</dt><dd>${escapeHtml(p.bloodGroup ?? "Withheld")}</dd><dt>Genotype</dt><dd>${escapeHtml(p.genotype ?? "Withheld")}</dd></dl><h2>Allergies</h2><p>${displayList(p.allergies)}</p><h2>Current medications</h2><p>${displayList(p.medications, OFFLINE_SPECIAL_NOT_STORED)}</p><h2>Chronic conditions / implants</h2><p>${displayList(p.chronicConditions, OFFLINE_SPECIAL_NOT_STORED)}</p><h2>Emergency contacts</h2><ul>${contacts}</ul>${p.language ? `<h2>Language spoken</h2><p>${escapeHtml(p.language)}</p>` : ""}<p style="font-size:.875rem;color:#52525b">Not a medical device. Not a substitute for professional medical judgment.</p></main></body></html>`;
}

// ---------------------------------------------------------------------------
// Encryption at rest (issue #630, ADR-0007).
//
// Envelopes are stored AES-256-GCM encrypted under a key derived with
// HKDF-SHA-256 from the secret segment of the card URL (the capability token
// or legacy card ID) and a random per-envelope salt. The Cache Storage key is
// an opaque SHA-256 of the card path, never the raw URL, so neither the
// capability nor any PHI is readable from Cache Storage without the link.
// ---------------------------------------------------------------------------

export const OFFLINE_ENCRYPTED_ENVELOPE_VERSION = 2;
export const OFFLINE_ENVELOPE_CACHE_PATH = "/__lafiya-offline-envelope/";
const ENVELOPE_KDF_INFO = "lafiya-offline-envelope-v2";
const CACHE_KEY_DOMAIN = "lafiya-offline-cache-key-v2:";

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The secret URL segment (capability token or card ID) of a card URL. */
export function cardSecretFromUrl(url) {
  const { pathname } = new URL(url, "https://lafiya.invalid");
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] !== "card" || segments.length < 2) return null;
  const secret = segments[segments.length - 1];
  return secret.length >= 16 ? secret : null;
}

/** Opaque Cache Storage key: a domain-separated SHA-256 of the card path. */
export async function offlineCacheKey(url) {
  const { pathname } = new URL(url, "https://lafiya.invalid");
  const digest = await sha256(CACHE_KEY_DOMAIN + pathname);
  return digest ? `${OFFLINE_ENVELOPE_CACHE_PATH}${digest}` : null;
}

async function deriveEnvelopeKey(secret, salt, usage) {
  const material = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: new TextEncoder().encode(ENVELOPE_KDF_INFO),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Encrypt an envelope for Cache Storage. `cacheKey` is bound as AES-GCM
 * additional data so a ciphertext cannot be replayed under another entry.
 * Returns null when WebCrypto or the secret is unavailable (not cached).
 */
export async function encryptOfflineEnvelope(envelope, secret, cacheKey) {
  if (!globalThis.crypto?.subtle || !secret || !cacheKey) return null;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveEnvelopeKey(secret, salt, "encrypt");
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(cacheKey) },
    key,
    new TextEncoder().encode(JSON.stringify(envelope)),
  );
  return {
    version: OFFLINE_ENCRYPTED_ENVELOPE_VERSION,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  };
}

/** Decrypt a stored envelope; null for a wrong secret, tampering, or v1 data. */
export async function decryptOfflineEnvelope(record, secret, cacheKey) {
  if (
    !globalThis.crypto?.subtle ||
    !secret ||
    !cacheKey ||
    !record ||
    typeof record !== "object" ||
    record.version !== OFFLINE_ENCRYPTED_ENVELOPE_VERSION ||
    typeof record.salt !== "string" ||
    typeof record.iv !== "string" ||
    typeof record.ciphertext !== "string"
  ) {
    return null;
  }
  try {
    const key = await deriveEnvelopeKey(
      secret,
      fromBase64(record.salt),
      "decrypt",
    );
    const plaintext = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64(record.iv),
        additionalData: new TextEncoder().encode(cacheKey),
      },
      key,
      fromBase64(record.ciphertext),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
}
