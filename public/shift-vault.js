// Issue #873: responder shift vault.
//
// During a declared shift (max 12 h, max 20 cards), offline envelopes the
// service worker produces for scanned cards are kept in an IndexedDB vault,
// AES-GCM encrypted under a non-extractable WebCrypto key. Ending the shift
// (or noticing on the next service-worker activation / page load that it has
// expired) deletes the key together with every entry: crypto-wipe.
//
// Only envelopes produced by createOfflineEnvelope() are vaulted, and that
// function returns null unless the patient allowed offline caching, so cards
// without offline consent are never vaulted.
//
// Shared by public/sw.js and the /scan page (allowJs).

export const SHIFT_MAX_MS = 12 * 60 * 60 * 1000;
export const SHIFT_MAX_CARDS = 20;
export const VAULT_DB = "lafiya-shift-vault";

const META = "meta";
const ENTRIES = "entries";
const AUDIT = "audit";
const NOTES = "notes";
const RATE = "rate";

// Issue #1069: structured triage notes.
//
// Clinically reviewed, minimal schema. Interventions are drawn from a fixed
// coded list (no free-form drug/dose entry) and free text is length-capped.
// The responder role is self-declared and never treated as verified.
export const TRIAGE_NOTE_MAX_TEXT = 500;
export const TRIAGE_NOTE_MAX_INTERVENTIONS = 12;
export const TRIAGE_NOTE_RATE_LIMIT = 20;
export const TRIAGE_NOTE_RATE_WINDOW_MS = 60 * 60 * 1000;

export const TRIAGE_INTERVENTIONS = Object.freeze([
  "cpr",
  "aed_applied",
  "oxygen",
  "adrenaline",
  "naloxone",
  "aspirin",
  "glucose",
  "iv_access",
  "wound_dressing",
  "splint",
  "immobilise_cspine",
  "airway_position",
  "recovery_position",
  "tourniquet",
  "other",
]);

export const RESPONDER_ROLES = Object.freeze([
  "bystander",
  "first_aider",
  "emt",
  "paramedic",
  "nurse",
  "doctor",
  "other",
]);

/**
 * Validates and normalises a structured triage note. Returns
 * `{ ok: true, note }` or `{ ok: false, error }`.
 */
export function validateTriageNote(input, now = Date.now()) {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "invalid_note" };
  }
  const at = Number(input.at ?? now);
  if (!Number.isFinite(at) || at <= 0 || at > now + 5 * 60 * 1000) {
    return { ok: false, error: "invalid_time" };
  }
  const rawInterventions = Array.isArray(input.interventions)
    ? input.interventions
    : [];
  const interventions = [];
  for (const item of rawInterventions) {
    if (typeof item !== "string" || !TRIAGE_INTERVENTIONS.includes(item)) {
      return { ok: false, error: "invalid_intervention" };
    }
    if (!interventions.includes(item)) interventions.push(item);
  }
  if (interventions.length > TRIAGE_NOTE_MAX_INTERVENTIONS) {
    return { ok: false, error: "too_many_interventions" };
  }
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (text.length > TRIAGE_NOTE_MAX_TEXT) {
    return { ok: false, error: "text_too_long" };
  }
  const role = typeof input.role === "string" ? input.role : "";
  if (!RESPONDER_ROLES.includes(role)) {
    return { ok: false, error: "invalid_role" };
  }
  if (interventions.length === 0 && text.length === 0) {
    return { ok: false, error: "empty_note" };
  }
  return {
    ok: true,
    note: { at, interventions, text, role },
  };
}

/** In-memory store used by tests; mirrors the IndexedDB adapter API. */
export function memoryVaultStore() {
  const data = {
    [META]: new Map(),
    [ENTRIES]: new Map(),
    [AUDIT]: new Map(),
    [NOTES]: new Map(),
    [RATE]: new Map(),
  };
  return {
    async get(store, key) {
      return data[store].get(key);
    },
    async put(store, key, value) {
      data[store].set(key, value);
    },
    async delete(store, key) {
      data[store].delete(key);
    },
    async values(store) {
      return [...data[store].values()];
    },
    async clear(store) {
      data[store].clear();
    },
  };
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB adapter. */
export function openVaultStore(idb = globalThis.indexedDB) {
  let dbPromise = null;
  const db = () => {
    if (!dbPromise) {
      const open = idb.open(VAULT_DB, 1);
      open.onupgradeneeded = () => {
        for (const name of [META, ENTRIES, AUDIT, NOTES, RATE]) {
          if (!open.result.objectStoreNames.contains(name)) {
            open.result.createObjectStore(name);
          }
        }
      };
      dbPromise = request(open);
    }
    return dbPromise;
  };
  const tx = async (store, mode, fn) => {
    const handle = await db();
    return request(fn(handle.transaction(store, mode).objectStore(store)));
  };
  return {
    get: (store, key) => tx(store, "readonly", (s) => s.get(key)),
    put: (store, key, value) =>
      tx(store, "readwrite", (s) => s.put(value, key)),
    delete: (store, key) => tx(store, "readwrite", (s) => s.delete(key)),
    values: (store) => tx(store, "readonly", (s) => s.getAll()),
    clear: (store) => tx(store, "readwrite", (s) => s.clear()),
  };
}

export async function getShift(store) {
  return (await store.get(META, "shift")) ?? null;
}

export function isShiftActive(shift, now = Date.now()) {
  return !!shift && now < shift.endsAt;
}

export async function startShift(store, options = {}) {
  const now = options.now ?? Date.now();
  const durationMs = Math.min(options.durationMs ?? SHIFT_MAX_MS, SHIFT_MAX_MS);
  await endShift(store);
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false, // non-extractable
    ["encrypt", "decrypt"],
  );
  const shift = {
    startedAt: now,
    endsAt: now + durationMs,
    key,
    credentialId: options.credentialId ?? null,
  };
  await store.put(META, "shift", shift);
  return shift;
}

/**
 * Crypto-wipe: deletes the key and every vaulted entry. Coarse audit buckets
 * (no card data) are kept until they are sent.
 */
export async function endShift(store) {
  await store.clear(META);
  await store.clear(ENTRIES);
  await store.clear(NOTES);
  await store.clear(RATE);
}

export async function wipeIfExpired(store, now = Date.now()) {
  const shift = await getShift(store).catch(() => null);
  if (shift && !isShiftActive(shift, now)) {
    await endShift(store);
    return true;
  }
  return false;
}

/**
 * Vaults an offline envelope. Returns false when there is no active shift,
 * the envelope lacks offline consent, or the vault is full.
 */
export async function vaultCard(store, { path, envelope }, now = Date.now()) {
  if (await wipeIfExpired(store, now)) return false;
  const shift = await getShift(store);
  if (!isShiftActive(shift, now)) return false;
  if (!envelope || envelope.offlineAllowed === false) return false;

  const entries = await store.values(ENTRIES);
  let id = null;
  for (const entry of entries) {
    const existing = await decryptEntry(shift.key, entry).catch(() => null);
    if (existing && existing.path === path) id = entry.id;
  }
  if (!id && entries.length >= SHIFT_MAX_CARDS) return false;
  id = id ?? crypto.randomUUID();

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(
    JSON.stringify({ path, envelope }),
  );
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    shift.key,
    plaintext,
  );
  await store.put(ENTRIES, id, { id, scannedAt: now, iv, data });
  // Coarse, privacy-safe audit: hour bucket only, no card identifiers.
  const hour = new Date(Math.floor(now / 3_600_000) * 3_600_000).toISOString();
  const bucket = (await store.get(AUDIT, hour)) ?? { hour, count: 0 };
  await store.put(AUDIT, hour, { hour, count: bucket.count + 1 });
  return true;
}

async function decryptEntry(key, entry) {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: entry.iv },
    key,
    entry.data,
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export async function listVault(store, now = Date.now()) {
  if (await wipeIfExpired(store, now)) return [];
  const entries = await store.values(ENTRIES);
  return entries
    .map(({ id, scannedAt }) => ({ id, scannedAt }))
    .sort((a, b) => b.scannedAt - a.scannedAt);
}

/** Decrypts one entry; null after the shift ended (key destroyed). */
export async function openVaultEntry(store, id, now = Date.now()) {
  if (await wipeIfExpired(store, now)) return null;
  const shift = await getShift(store);
  const entry = await store.get(ENTRIES, id);
  if (!isShiftActive(shift, now) || !entry) return null;
  return decryptEntry(shift.key, entry).catch(() => null);
}

/**
 * Adds a structured triage note to a vaulted card, encrypted under the
 * per-device shift key. Notes are queued for sync (syncedAt: null) and are
 * subject to a per-capability rate limit. Returns `{ ok, id }` or
 * `{ ok: false, error }`.
 */
export async function addTriageNote(
  store,
  { entryId, capability, note },
  now = Date.now(),
) {
  if (await wipeIfExpired(store, now)) return { ok: false, error: "no_shift" };
  const shift = await getShift(store);
  if (!isShiftActive(shift, now)) return { ok: false, error: "no_shift" };
  if (!entryId) return { ok: false, error: "missing_entry" };
  const entry = await store.get(ENTRIES, entryId);
  if (!entry) return { ok: false, error: "unknown_entry" };

  const validated = validateTriageNote(note, now);
  if (!validated.ok) return validated;

  const capKey = String(capability ?? "anonymous");
  const rate = (await store.get(RATE, capKey)) ?? { count: 0, windowStart: now };
  if (now - rate.windowStart >= TRIAGE_NOTE_RATE_WINDOW_MS) {
    rate.count = 0;
    rate.windowStart = now;
  }
  if (rate.count >= TRIAGE_NOTE_RATE_LIMIT) {
    return { ok: false, error: "rate_limited" };
  }

  const id = crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(
    JSON.stringify({
      entryId,
      capability: capKey,
      note: validated.note,
      createdAt: now,
    }),
  );
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    shift.key,
    plaintext,
  );
  await store.put(NOTES, id, { id, entryId, createdAt: now, syncedAt: null, iv, data });
  await store.put(RATE, capKey, { count: rate.count + 1, windowStart: rate.windowStart });
  return { ok: true, id };
}

/** Lists queued (unsynced) triage notes, decrypted. */
export async function listPendingTriageNotes(store, now = Date.now()) {
  if (await wipeIfExpired(store, now)) return [];
  const shift = await getShift(store);
  if (!isShiftActive(shift, now)) return [];
  const notes = await store.values(NOTES);
  const out = [];
  for (const record of notes) {
    if (record.syncedAt) continue;
    const plain = await decryptEntry(shift.key, record).catch(() => null);
    if (plain) out.push({ id: record.id, ...plain });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Marks a queued note as synced so it is delivered exactly once. */
export async function markTriageNoteSynced(store, id, now = Date.now()) {
  const record = await store.get(NOTES, id);
  if (!record) return false;
  await store.put(NOTES, id, { ...record, syncedAt: now });
  return true;
}

/** Sends queued coarse audit buckets; kept queued when offline. */
export async function flushVaultAudit(store, fetchImpl = fetch) {
  const buckets = await store.values(AUDIT);
  if (buckets.length === 0) return 0;
  const response = await fetchImpl("/api/scan/vault-audit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ events: buckets }),
  }).catch(() => null);
  if (!response || !response.ok) return 0;
  for (const bucket of buckets) await store.delete(AUDIT, bucket.hour);
  return buckets.length;
}
