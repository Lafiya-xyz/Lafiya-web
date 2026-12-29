// Lafiya emergency-card offline protocol (envelope v1, encrypted at rest v2).
//
// We intentionally cache a structured, versioned projection rather than the
// rendered HTML. Offline presentation therefore cannot accidentally inherit a
// live-looking verification badge, stale scripts, or an old route layout.
// Envelopes are AES-GCM encrypted under a key derived from the card URL's
// secret segment and stored under an opaque hashed key (issue #630, ADR-0007).
//
// Worker integrity (issue #967): the worker reports its build-manifest
// version/hash to clients so the page can detect an unexpected replacement.
// A server-controlled kill switch (`SW_KILL_SWITCH`) unregisters the worker
// and deletes all `lafiya-*` caches; once tripped the worker becomes a no-op.

import {
  CARD_CACHE_LIMITS,
  cardSecretFromUrl,
  createOfflineEnvelope,
  decryptOfflineEnvelope,
  encryptOfflineEnvelope,
  enforceCacheBudget,
  offlineCacheKey,
  offlineEnvelopeResponse,
  renderOfflineEnvelope,
  validateOfflineEnvelope,
  withEntryMetaHeaders,
} from "./offline-cache-helpers.js";
import { openVaultStore, vaultCard, wipeIfExpired } from "./shift-vault.js";

// v2: encrypted envelopes. Activation deletes the v1 plaintext cache.
const CARD_CACHE = "lafiya-emergency-envelopes-v2";
const CARD_PATH_PREFIX = "/card/";
const PERIODIC_SYNC_TAG = "lafiya-refresh";
const PERIODIC_SYNC_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;

// Web Push (RFC 8291) payloads are decrypted by the browser before they reach
// this handler. Payloads must never contain PHI or capability tokens: only a
// generic title/body plus a same-origin path to open on click.
const PUSH_DEFAULT_TITLE = "Lafiya";
const PUSH_DEFAULT_BODY = "You have a new notification.";
const PUSH_DEFAULT_PATH = "/";

// Card routes that benefit from navigation preload. Kept in sync with the
// offline card renderer routes (app/(public)/card/[id]).
const CARD_ROUTE_PREFIX = "/card/";

// Captive portal / zero-rated detection (issue #872). Mirrors
// lib/offline/connectivity.ts.
const CARD_NAVIGATION_BUDGET_MS = 2500;
const ORIGIN_MARKER_HEADER = "x-lafiya-origin";
const CONNECTIVITY_MESSAGE = "LAFIYA_CONNECTIVITY";
const CONNECTIVITY_BANNERS = {
  captive:
    "You are on a sign-in network (captive portal). Showing the cached card; sign in to the network to load current information.",
  degraded:
    "The network is too slow right now. Showing the cached card.",
};

// Offline packs (issue #876). Mirrors lib/offline/packs.ts.
const PACK_POINTER_CACHE = "lafiya-packs";
const PACK_CACHE_PREFIX = "lafiya-pack-";
const PACK_MANIFEST_PATH = "/__lafiya-pack-manifest/";
const PACK_POINTER_PATH = "/__lafiya-pack-current/";
const MAX_PACK_ATTEMPTS = 3;

// Nearest-facility directory shards (issue #763). Cached lazily on first use
// in their own cache so app-shell version bumps do not evict them.
const FACILITY_CACHE = "lafiya-facilities-v1";
const FACILITY_PATH_PREFIX = "/facilities/";

// Worker integrity (issue #967). The worker is served only from this fixed
// path; the CSP `worker-src` directive restricts registration to it. Any
// registration attempt from another path is rejected by the browser before
// this script runs.
const WORKER_PATH = "/sw.js";

// All caches owned by this worker share this prefix so the kill switch can
// remove them without touching unrelated origin storage.
const CACHE_PREFIX = "lafiya-";

// Build manifest that lists the shell assets for the current build. Fetched
// with `cache: "no-store"` during install so a stale manifest can never be
// used to populate a new shell cache.
const MANIFEST_URL = "/api/sw-manifest";

// Value sent to `navigationPreload.enable()`. The browser echoes it back on
// the preload response so the worker can tell a preloaded navigation apart
// from an ordinary fetch.
const NAVIGATION_PRELOAD_HEADER = "lafiya-card-navigation";

// Durable caches hold user data (saved emergency cards, offline packs,
// facility shards, the kill-switch marker). Activation must never delete
// them; only obsolete shell caches are pruned.
const DURABLE_CACHE_PREFIXES = [
  CARD_CACHE,
  PACK_CACHE_PREFIX,
  FACILITY_CACHE,
  KILL_SWITCH_CACHE,
];

function isDurableCache(name) {
  return DURABLE_CACHE_PREFIXES.some(
    (prefix) => name === prefix || name.startsWith(prefix),
  );
}

// Serialises read-modify-write sequences against a single cache so two
// concurrent writers cannot both pass the budget check and overshoot it.
const cacheLocks = new Map();
function withCacheLock(cacheName, task) {
  const previous = cacheLocks.get(cacheName) || Promise.resolve();
  const run = previous.then(task, task);
  cacheLocks.set(
    cacheName,
    run.then(
      () => {},
      () => {},
    ),
  );
  return run;
}

// Kill-switch flag. When set, the worker stops handling fetch/cache events and
// only responds to version probes and further kill-switch commands. Persisted
// in a dedicated cache entry so it survives worker restarts.
const KILL_SWITCH_CACHE = "lafiya-kill-switch-v1";
const KILL_SWITCH_KEY = "/__lafiya_kill_switch__";
let killSwitchActive = false;

// The build-manifest version/hash is injected at build time. When absent (for
// example in local development) we fall back to a sentinel so the page can
// still compare and report a mismatch rather than silently trusting the
// worker.
const BUILD_VERSION =
  typeof self.__LAFIYA_SW_BUILD_VERSION__ === "string"
    ? self.__LAFIYA_SW_BUILD_VERSION__
    : "unknown";

// Message types exchanged with clients.
const MSG_VERSION_PROBE = "SW_VERSION_PROBE";
const MSG_VERSION_REPORT = "SW_VERSION_REPORT";
const MSG_KILL_SWITCH = "SW_KILL_SWITCH";

// Offline responder triage notes (issue #1069). Notes are encrypted on the
// device and queued in IndexedDB; Background Sync flushes them to the server
// once connectivity returns. Each note carries the card capability, a proof of
// scan time, and a stable idempotency key so it is delivered exactly once.
const TRIAGE_SYNC_TAG = "lafiya-triage-notes";
const TRIAGE_SYNC_ENDPOINT = "/api/triage-notes";
const TRIAGE_DB_NAME = "lafiya-triage-notes";
const TRIAGE_DB_VERSION = 1;
const TRIAGE_STORE = "notes";
const TRIAGE_MAX_ATTEMPTS = 5;
const TRIAGE_BATCH_SIZE = 20;
// A note that keeps failing with a permanent (4xx) status is dropped after
// this many attempts so it cannot wedge the queue forever.
const TRIAGE_MAX_PERMANENT_FAILURES = 3;

function workerVersionInfo() {
  return {
    type: MSG_VERSION_REPORT,
    version: BUILD_VERSION,
    scriptURL: self.location.href,
    scope: self.registration ? self.registration.scope : null,
    killSwitchActive,
  };
}

// Broadcast the worker's identity to every controlled client. Called on
// activation and whenever a client probes for the version.
async function broadcastVersion() {
  const info = workerVersionInfo();
  const clients = await self.clients.matchAll({
    includeUncontrolled: true,
    type: "window",
  });
  for (const client of clients) {
    client.postMessage(info);
  }
}

async function loadKillSwitch() {
  try {
    const cache = await caches.open(KILL_SWITCH_CACHE);
    const response = await cache.match(KILL_SWITCH_KEY);
    killSwitchActive = Boolean(response);
  } catch {
    killSwitchActive = false;
  }
  return killSwitchActive;
}

async function persistKillSwitch() {
  try {
    const cache = await caches.open(KILL_SWITCH_CACHE);
    await cache.put(KILL_SWITCH_KEY, new Response("1"));
  } catch {
    // Best effort: the in-memory flag still disables handling this lifetime.
  }
}

// Delete every cache owned by this worker, including the kill-switch marker.
async function purgeAllCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith(CACHE_PREFIX))
      .map((key) => caches.delete(key)),
  );
}

// Trip the kill switch: stop handling events, purge caches, and unregister.
async function engageKillSwitch() {
  killSwitchActive = true;
  await persistKillSwitch();
  await purgeAllCaches();
  try {
    await self.registration.unregister();
  } catch {
    // Unregister may fail if the registration is already gone; ignore.
  }
  await broadcastVersion();
}

// Resolve the active cache version from the manifest so `activate` can prune
// stale revisions without hardcoding a version string.
let currentVersion = null;

// App-shell caches are named `lafiya--<version>`. Every other cache owned by
// this worker (envelopes, packs, facilities, kill switch) has a different name
// under the `lafiya-` prefix and is never pruned by a version change (#1020).
const SHELL_CACHE_PREFIX = `${CACHE_PREFIX}-`;

function shellCacheName(version) {
  return `${SHELL_CACHE_PREFIX}${version}`;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await loadKillSwitch();
      if (killSwitchActive) {
        // A replacement worker deployed after a kill switch stays inert until
        // the server clears the flag by re-registering a fresh worker.
        await self.skipWaiting();
        return;
      }
      const response = await fetch(MANIFEST_URL, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Failed to load ${MANIFEST_URL}: ${response.status}`);
      }
      const manifest = await response.json();
      const version = manifest.version || BUILD_VERSION;
      const assets = Array.isArray(manifest.assets) ? manifest.assets : [];
      const cacheName = `${CACHE_PREFIX}shell-${version}`;
      const cache = await caches.open(cacheName);
      await cache.addAll(assets);
      currentVersion = version;
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await loadKillSwitch();
      if (killSwitchActive) {
        await broadcastVersion();
        await self.clients.claim();
        return;
      }
      // Issue #1020: drop superseded app shells only. Emergency envelopes, offline
      // packs and facility shards use other `lafiya-*` names and survive a deploy.
      // Without a known version we keep every shell rather than guess.
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) =>
              currentVersion !== null &&
              key.startsWith(SHELL_CACHE_PREFIX) &&
              key !== shellCacheName(currentVersion),
          )
          .map((key) => caches.delete(key)),
      );
      // Enable navigation preload so the browser starts the network request
      // for card navigations in parallel with service-worker boot, removing
      // the worker startup latency from the critical path.
      // Issue #873: wipe an expired responder shift vault even if the tab
      // that started it was closed.
      await wipeIfExpired(openVaultStore()).catch(() => {});
      // Issue #1070: seed the clock anchor from any persisted value so a
      // regression across worker restarts is still detected.
      await readClockAnchor().catch(() => null);
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable(NAVIGATION_PRELOAD_HEADER);
      }
      await self.clients.claim();
      await broadcastVersion();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "SW_VERSION") {
    currentVersion = data.version;
    return;
  }

  if (data.type === MSG_VERSION_PROBE) {
    event.waitUntil(broadcastVersion());
    return;
  }

  if (data.type === MSG_KILL_SWITCH) {
    event.waitUntil(engageKillSwitch());
    return;
  }
});

// Clock-skew-tolerant offline expiry (issue #1070).
//
// Offline freshness must not depend on the device wall clock: cheap phones
// have wrong clocks and an attacker can set the clock back to keep a revoked
// or expired card alive. We therefore anchor expiry to the signed server
// timestamp captured at caching time (`signedAt`) plus monotonic elapsed time
// (`performance.now()`), and persist the last seen max(server time, device
// time) so a clock regression is detected and treated as "time unknown".
const CLOCK_ANCHOR_CACHE = "lafiya-clock-anchor-v1";
const CLOCK_ANCHOR_KEY = "/__lafiya_clock_anchor__";

function readMonotonicNow() {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
  } catch {
    // Fall through to null: monotonic clock unavailable.
  }
  return null;
}

async function readClockAnchor() {
  try {
    const cache = await caches.open(CLOCK_ANCHOR_CACHE);
    const response = await cache.match(CLOCK_ANCHOR_KEY);
    if (!response) return null;
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") return null;
    const serverMs = Number(data.serverMs);
    const deviceMs = Number(data.deviceMs);
    if (!Number.isFinite(serverMs) || !Number.isFinite(deviceMs)) return null;
    const monotonicMs =
      data.monotonicMs === null || data.monotonicMs === undefined
        ? null
        : Number(data.monotonicMs);
    return {
      serverMs,
      deviceMs,
      monotonicMs: Number.isFinite(monotonicMs) ? monotonicMs : null,
    };
  } catch {
    return null;
  }
}

async function persistClockAnchor(serverMs, deviceMs) {
  try {
    const cache = await caches.open(CLOCK_ANCHOR_CACHE);
    const monotonicMs = readMonotonicNow();
    await cache.put(
      CLOCK_ANCHOR_KEY,
      new Response(
        JSON.stringify({
          serverMs,
          deviceMs,
          monotonicMs: monotonicMs === null ? null : monotonicMs,
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    );
  } catch {
    // Best effort: the envelope's own anchor still bounds validity.
  }
}

// Records the signed server time and device wall clock at caching time and
// persists the running maximum so later clock regressions are detectable.
async function recordClockAnchor(signedAt) {
  const serverMs = Date.parse(signedAt);
  if (!Number.isFinite(serverMs)) return;
  const deviceMs = Date.now();
  const previous = await readClockAnchor();
  const maxServer = previous ? Math.max(previous.serverMs, serverMs) : serverMs;
  const maxDevice = previous ? Math.max(previous.deviceMs, deviceMs) : deviceMs;
  await persistClockAnchor(maxServer, maxDevice);
}

// Returns true when the device clock has moved backwards relative to the last
// persisted maximum, meaning wall-clock-based freshness cannot be trusted.
async function isClockRegressed() {
  const previous = await readClockAnchor();
  if (!previous) return false;
  return Date.now() < previous.deviceMs;
}

// Computes the effective "now" for expiry decisions. When the device clock is
// trustworthy we use it; when it has regressed we fall back to the signed
// server anchor plus monotonic elapsed time, and if that is unavailable we
// return null so callers treat time as unknown (never "fresh").
async function resolveEffectiveNow(envelope) {
  const deviceNow = Date.now();
  const regressed = await isClockRegressed();
  if (!regressed) return deviceNow;

  const anchorMs = envelope ? Date.parse(envelope.signedAt) : NaN;
  const monotonicNow = readMonotonicNow();
  if (!Number.isFinite(anchorMs) || monotonicNow === null) return null;
  const anchor = await readClockAnchor();
  const monotonicBase =
    anchor && Number.isFinite(anchor.monotonicMs) ? anchor.monotonicMs : null;
  if (monotonicBase === null) return anchorMs;
  const elapsed = Math.max(0, monotonicNow - monotonicBase);
  return anchorMs + elapsed;
}

function openTriageDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TRIAGE_DB_NAME, TRIAGE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRIAGE_STORE)) {
        const store = db.createObjectStore(TRIAGE_STORE, { keyPath: "id" });
        store.createIndex("status", "status", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function triageTx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRIAGE_STORE, mode);
    const store = tx.objectStore(TRIAGE_STORE);
    let result;
    try {
      result = fn(store);
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function triageRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Read the oldest queued notes that are still eligible for delivery.
async function readPendingTriageNotes(db) {
  const all = await triageTx(db, "readonly", (store) =>
    triageRequest(store.getAll()),
  );
  return (all || [])
    .filter((note) => note && note.status === "pending")
    .filter((note) => (note.attempts || 0) < TRIAGE_MAX_ATTEMPTS)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .slice(0, TRIAGE_BATCH_SIZE);
}

async function markTriageNote(db, id, patch) {
  await triageTx(db, "readwrite", (store) => {
    const get = store.get(id);
    get.onsuccess = () => {
      const existing = get.result;
      if (!existing) return;
      store.put({ ...existing, ...patch });
    };
  });
}

async function deleteTriageNote(db, id) {
  await triageTx(db, "readwrite", (store) => store.delete(id));
}

// Deliver one encrypted note. The body is opaque ciphertext; the capability
// and scan-time proof travel in headers so they never land in logs that
// capture request bodies. The idempotency key is derived from the note id so
// retries after a lost response cannot create duplicates server-side.
async function deliverTriageNote(db, note) {
  const headers = {
    "Content-Type": "application/json",
    "X-Lafiya-Card-Capability": note.capability,
    "X-Lafiya-Scan-Proof": note.scanProof,
    "Idempotency-Key": note.id,
  };
  let response;
  try {
    response = await fetch(TRIAGE_SYNC_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: note.id,
        ciphertext: note.ciphertext,
        iv: note.iv,
        algorithm: note.algorithm,
        createdAt: note.createdAt,
      }),
      credentials: "same-origin",
    });
  } catch {
    // Network still unavailable: leave the note queued for the next sync.
    await markTriageNote(db, note.id, {
      attempts: (note.attempts || 0) + 1,
      lastAttemptAt: Date.now(),
    });
    return false;
  }

  if (response.ok || response.status === 409) {
    // 409 means the server already has this idempotency key: delivered once.
    await deleteTriageNote(db, note.id);
    return true;
  }

  const permanent = response.status >= 400 && response.status < 500;
  const failures = (note.permanentFailures || 0) + (permanent ? 1 : 0);
  if (permanent && failures >= TRIAGE_MAX_PERMANENT_FAILURES) {
    await deleteTriageNote(db, note.id);
    return false;
  }
  await markTriageNote(db, note.id, {
    attempts: (note.attempts || 0) + 1,
    permanentFailures: failures,
    lastAttemptAt: Date.now(),
  });
  return false;
}

// Flush the queue. Returns true when nothing remains pending so the browser
// can consider the sync complete.
async function flushTriageNotes() {
  let db;
  try {
    db = await openTriageDb();
  } catch {
    return false;
  }
  try {
    const pending = await readPendingTriageNotes(db);
    let allDelivered = true;
    for (const note of pending) {
      const delivered = await deliverTriageNote(db, note);
      if (!delivered) allDelivered = false;
    }
    const remaining = await readPendingTriageNotes(db);
    return allDelivered && remaining.length === 0;
  } finally {
    db.close();
  }
}

self.addEventListener("sync", (event) => {
  if (killSwitchActive) return;
  if (event.tag !== TRIAGE_SYNC_TAG) return;
  event.waitUntil(
    flushTriageNotes().then((done) => {
      if (!done) throw new Error("Triage notes still pending");
    }),
  );
});

async function storeEnvelope(cacheKey, envelope, secret) {
  const record = await encryptOfflineEnvelope(envelope, secret, cacheKey);
  if (!record) return false;
  const request = new Request(new URL(cacheKey, self.location.origin));
  const response = offlineEnvelopeResponse(record);
  const bytes = new Uint8Array(await response.clone().arrayBuffer());
  return withCacheLock(CARD_CACHE, async () => {
    const cache = await caches.open(CARD_CACHE);
    const { admit } = await enforceCacheBudget({
      cache,
      incomingRequest: request,
      incomingSize: bytes.byteLength,
      maxEntries: CARD_CACHE_LIMITS.maxEntries,
      maxBytes: CARD_CACHE_LIMITS.maxBytes,
    });
    if (!admit) return false;
    const headers = withEntryMetaHeaders(response.headers, {
      cachedAt: envelope.cachedAt,
      lastAccessed: Date.now(),
      size: bytes.byteLength,
    });
    await cache.put(request, new Response(bytes, { headers }));
    await recordClockAnchor(envelope.signedAt);
    return true;
  });
}

// Broadcast the network classification so pages can show a banner.
async function broadcastConnectivity(state) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage({ type: CONNECTIVITY_MESSAGE, state });
  }
}

// Races the network against the budget. Resolves to { response } or
// { timedOut } / { error }; a late response is still delivered via `late`.
function fetchWithinBudget(request, budgetMs) {
  const network = fetch(request);
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, late: network }), budgetMs);
  });
  return Promise.race([
    network.then(
      (response) => ({ response }),
      () => ({ error: true }),
    ),
    budget,
  ]).finally(() => clearTimeout(timer));
}

// First-party card responses carry the proxy.ts origin marker; captive
// portal pages (HTTP 200 HTML for every request) do not.
function isFirstPartyResponse(response) {
  return (
    response.type !== "opaque" &&
    response.headers.get(ORIGIN_MARKER_HEADER) === "1"
  );
}

function withConnectivityBanner(html, state) {
  const text = CONNECTIVITY_BANNERS[state];
  if (!text) return html;
  const banner = `<aside role="status" data-connectivity="${state}" style="padding:1rem;background:#1e3a8a;color:#fff">${text}</aside>`;
  return html.replace(/<body[^>]*>/, (body) => body + banner);
}

async function cacheCardResponse(networkResponse, cacheKey, cacheRequest, secret) {
  // Prefer the signed server timestamp carried by the response; fall back to
  // the current time only when the server did not provide one.
  const signedAtHeader = networkResponse.headers.get("x-lafiya-signed-at");
  const signedAt =
    signedAtHeader && Number.isFinite(Date.parse(signedAtHeader))
      ? signedAtHeader
      : new Date().toISOString();
  const envelope = await createOfflineEnvelope(
    await networkResponse.clone().text(),
    signedAt,
  );
  if (!cacheRequest) return;
  const cache = await caches.open(CARD_CACHE);
  if (envelope) {
    await storeEnvelope(cacheKey, envelope, secret);
    // Issue #873: keep the card in the responder shift vault, if active.
    await vaultCard(openVaultStore(), {
      path: new URL(networkResponse.url || self.location.href).pathname,
      envelope,
    }).catch(() => false);
  } else {
    // Consent withdrawal, malformed source, unsupported envelope version,
    // and unavailable cards remove any prior local copy at next contact.
    await cache.delete(cacheRequest);
  }
}

async function serveCachedEnvelope(event, cacheKey, cacheRequest, secret, state) {
  const cache = await caches.open(CARD_CACHE);
  const cached = cacheRequest ? await cache.match(cacheRequest) : undefined;
  const record = cached ? await cached.json().catch(() => null) : null;
  const envelope = await decryptOfflineEnvelope(record, secret, cacheKey);
  const effectiveNow = await resolveEffectiveNow(envelope);
  const validation = await validateOfflineEnvelope(
    envelope,
    effectiveNow === null ? null : new Date(effectiveNow).toISOString(),
  );
  if (!validation.valid && cached) event.waitUntil(cache.delete(cacheRequest));
  // When time is unknown we must never present the card as "fresh"; the
  // renderer is told so it can show the prominent freshness-unknown state.
  const html =
    validation.valid && effectiveNow !== null
      ? renderOfflineEnvelope(envelope)
      : renderOfflineEnvelope(
          null,
          validation.reason || (effectiveNow === null ? "time_unknown" : undefined),
        );
  return new Response(withConnectivityBanner(html, state), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// Handle card navigations. The network is raced against a budget (issue
// #872) and responses are validated before they are trusted or cached; a
// captive-portal page is never cached and never wipes a cached envelope.
// Either path results in exactly one server hit, so capability consumption
// semantics are unchanged.
async function handleCardNavigation(event) {
  const request = event.request;
  const secret = cardSecretFromUrl(request.url);
  const cacheKey = secret ? await offlineCacheKey(request.url) : null;
  const cacheRequest = cacheKey
    ? new Request(new URL(cacheKey, self.location.origin))
    : null;

  const result = await fetchWithinBudget(request, CARD_NAVIGATION_BUDGET_MS);
  const networkResponse = result.response;
  if (networkResponse && networkResponse.type === "opaqueredirect") {
    return networkResponse;
  }
  if (networkResponse && isFirstPartyResponse(networkResponse)) {
    event.waitUntil(broadcastConnectivity("online"));
    if (networkResponse.ok) {
      event.waitUntil(
        cacheCardResponse(networkResponse.clone(), cacheKey, cacheRequest, secret),
      );
    }
    return networkResponse;
  }

  if (result.late) {
    // Keep a slow-but-genuine response for next time without blocking now.
    event.waitUntil(
      result.late
        .then((late) =>
          late.ok && isFirstPartyResponse(late)
            ? cacheCardResponse(late, cacheKey, cacheRequest, secret)
            : undefined,
        )
        .catch(() => {}),
    );
  }
  const state = networkResponse ? "captive" : result.timedOut ? "degraded" : "offline";
  event.waitUntil(broadcastConnectivity(state));
  return serveCachedEnvelope(event, cacheKey, cacheRequest, secret, state);
}

// Network-first so fresh shards replace stale ones; falls back to the cached
// shard when offline.
async function handleFacilityShard(request) {
  const cache = await caches.open(FACILITY_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  // Kill switch: become a no-op. Let the network handle everything.
  if (killSwitchActive) return;

  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Only handle requests within this worker's scope. Requests outside the
  // scope should never reach us, but guard defensively so a misconfigured
  // registration cannot extend our reach.
  const scope = self.registration ? self.registration.scope : null;
  if (scope && !url.href.startsWith(scope)) return;

  if (url.pathname.startsWith(FACILITY_PATH_PREFIX) && url.pathname.endsWith(".json")) {
    event.respondWith(handleFacilityShard(request));
    return;
  }

  if (request.mode === "navigate" && url.pathname.startsWith(CARD_ROUTE_PREFIX)) {
    event.respondWith(handleCardNavigation(event));
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(`${CACHE_PREFIX}-${currentVersion ?? "latest"}`);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        return response;
      } catch (error) {
        const fallback = await cache.match("/offline.html");
        if (fallback) return fallback;
        throw error;
      }
    })(),
  );
});
