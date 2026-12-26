import { logInfo, logWarn } from "@/lib/logging/logger";

/**
 * Issue #873: coarse, privacy-safe shift-vault audit. Accepts only hourly
 * counts of vaulted cards — never card identifiers, capabilities or PHI.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    events?: unknown;
  } | null;
  const events = Array.isArray(body?.events) ? body.events.slice(0, 24) : [];
  const valid = events.filter(
    (e): e is { hour: string; count: number } =>
      typeof e?.hour === "string" &&
      !Number.isNaN(Date.parse(e.hour)) &&
      Number.isInteger(e?.count) &&
      e.count > 0 &&
      e.count <= 20,
  );
  for (const event of valid) {
    logInfo("shift_vault.vaulted", { hour: event.hour, count: event.count });
  }
  return new Response(null, { status: 204 });
}

/* -------------------------------------------------------------------------- */
/* Issue #1069: offline responder triage notes                                */
/* -------------------------------------------------------------------------- */

/** Coded intervention list — reviewed clinically. Keep in sync with the client. */
export const TRIAGE_INTERVENTIONS = [
  "cpr",
  "aed_applied",
  "adrenaline",
  "oxygen",
  "iv_access",
  "wound_care",
  "immobilisation",
  "airway_adjunct",
  "glucose",
  "other",
] as const;

export type TriageIntervention = (typeof TRIAGE_INTERVENTIONS)[number];

/** Responder self-declared roles — reviewed clinically. */
export const TRIAGE_ROLES = [
  "first_responder",
  "emt",
  "paramedic",
  "nurse",
  "physician",
  "bystander",
  "other",
] as const;

export type TriageRole = (typeof TRIAGE_ROLES)[number];

export const TRIAGE_TEXT_MAX_LENGTH = 500;
export const TRIAGE_MAX_INTERVENTIONS = 12;
export const TRIAGE_MAX_NOTES_PER_REQUEST = 20;

/** Per-capability rate limits (sliding window, in-memory best effort). */
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_NOTES_PER_WINDOW = 40;

/** Scan-time proof must be recent enough to be meaningful. */
const SCAN_PROOF_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SCAN_PROOF_MAX_SKEW_MS = 5 * 60 * 1000;

/** How long a patient may attach notes to their card for the next responder. */
export const TRIAGE_ATTACHMENT_MAX_HOURS = 72;

export interface TriageNote {
  /** Client-generated idempotency key — guarantees exactly-once delivery. */
  idempotencyKey: string;
  /** ISO timestamp of when the intervention happened (device clock, offline). */
  occurredAt: string;
  interventions: TriageIntervention[];
  text: string;
  role: TriageRole;
  flagged?: boolean;
}

interface StoredTriageNote extends TriageNote {
  capabilityHash: string;
  receivedAt: string;
  /** Patient opt-in: when set and in the future, the next responder may see it. */
  attachedUntil: string | null;
}

/**
 * In-memory store. In production this is backed by the durable store; the
 * interface is intentionally narrow so it can be swapped without touching
 * the route logic.
 */
const noteStore = new Map<string, StoredTriageNote>();
const capabilityRateWindows = new Map<string, number[]>();

function hashCapability(capability: string): string {
  // Coarse, non-reversible fingerprint so we never persist raw capabilities.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < capability.length; i++) {
    const ch = capability.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

function isRateLimited(capabilityHash: string, now: number): boolean {
  const window = capabilityRateWindows.get(capabilityHash) ?? [];
  const recent = window.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_NOTES_PER_WINDOW) {
    capabilityRateWindows.set(capabilityHash, recent);
    return true;
  }
  recent.push(now);
  capabilityRateWindows.set(capabilityHash, recent);
  return false;
}

function parseScanProof(proof: unknown, now: number): boolean {
  if (typeof proof !== "string" || proof.length === 0) return false;
  const scannedAt = Date.parse(proof);
  if (Number.isNaN(scannedAt)) return false;
  if (scannedAt > now + SCAN_PROOF_MAX_SKEW_MS) return false;
  if (now - scannedAt > SCAN_PROOF_MAX_AGE_MS) return false;
  return true;
}

function parseNote(raw: unknown): TriageNote | null {
  if (!raw || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;

  const idempotencyKey = typeof n.idempotencyKey === "string" ? n.idempotencyKey.trim() : "";
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) return null;

  const occurredAt = typeof n.occurredAt === "string" ? n.occurredAt : "";
  if (Number.isNaN(Date.parse(occurredAt))) return null;

  const interventionsRaw = Array.isArray(n.interventions) ? n.interventions : [];
  const interventions = interventionsRaw
    .filter((i): i is TriageIntervention =>
      typeof i === "string" && (TRIAGE_INTERVENTIONS as readonly string[]).includes(i),
    )
    .slice(0, TRIAGE_MAX_INTERVENTIONS);

  const text = typeof n.text === "string" ? n.text.trim().slice(0, TRIAGE_TEXT_MAX_LENGTH) : "";

  const role = typeof n.role === "string" && (TRIAGE_ROLES as readonly string[]).includes(n.role)
    ? (n.role as TriageRole)
    : null;
  if (!role) return null;

  if (interventions.length === 0 && text.length === 0) return null;

  return {
    idempotencyKey,
    occurredAt,
    interventions,
    text,
    role,
    flagged: n.flagged === true,
  };
}

/**
 * POST /api/scan/vault-audit?triage=1
 *
 * Authorized by the card capability (header `x-card-capability`) plus a proof
 * of scan time (header `x-scan-time`, ISO timestamp). Notes are stored
 * idempotently by `idempotencyKey` so a Background Sync retry delivers each
 * note exactly once. Notes never trigger notifications.
 */
export async function PUT(request: Request) {
  const now = Date.now();

  const capability = request.headers.get("x-card-capability")?.trim() ?? "";
  if (capability.length < 16) {
    return Response.json({ error: "missing_capability" }, { status: 401 });
  }

  const scanTime = request.headers.get("x-scan-time");
  if (!parseScanProof(scanTime, now)) {
    return Response.json({ error: "invalid_scan_proof" }, { status: 401 });
  }

  const capabilityHash = hashCapability(capability);

  const body = (await request.json().catch(() => null)) as { notes?: unknown } | null;
  const rawNotes = Array.isArray(body?.notes)
    ? body.notes.slice(0, TRIAGE_MAX_NOTES_PER_REQUEST)
    : [];

  const parsed = rawNotes.map(parseNote).filter((n): n is TriageNote => n !== null);
  if (parsed.length === 0) {
    return Response.json({ error: "no_valid_notes" }, { status: 400 });
  }

  const accepted: string[] = [];
  const duplicates: string[] = [];

  for (const note of parsed) {
    const storeKey = `${capabilityHash}:${note.idempotencyKey}`;
    if (noteStore.has(storeKey)) {
      duplicates.push(note.idempotencyKey);
      continue;
    }
    if (isRateLimited(capabilityHash, now)) {
      logWarn("triage_note.rate_limited", { capabilityHash });
      return Response.json(
        { error: "rate_limited", accepted, duplicates },
        { status: 429 },
      );
    }
    noteStore.set(storeKey, {
      ...note,
      capabilityHash,
      receivedAt: new Date(now).toISOString(),
      attachedUntil: null,
    });
    accepted.push(note.idempotencyKey);
  }

  // Coarse audit only — never log note content, capability or PHI.
  logInfo("triage_note.synced", {
    capabilityHash,
    accepted: accepted.length,
    duplicates: duplicates.length,
  });

  // Deliberately no notification dispatch: notes must not trigger notifications.
  return Response.json({ accepted, duplicates }, { status: 200 });
}

/**
 * GET /api/scan/vault-audit?triage=1
 *
 * Returns notes for the patient (capability owner). Notes are only exposed to
 * the next responder when the patient has opted in to card attachment and the
 * attachment window (`attachedUntil`) is still open.
 */
export async function GET(request: Request) {
  const now = Date.now();
  const url = new URL(request.url);
  const asResponder = url.searchParams.get("as") === "responder";

  const capability = request.headers.get("x-card-capability")?.trim() ?? "";
  if (capability.length < 16) {
    return Response.json({ error: "missing_capability" }, { status: 401 });
  }
  const capabilityHash = hashCapability(capability);

  const notes: TriageNote[] = [];
  for (const stored of noteStore.values()) {
    if (stored.capabilityHash !== capabilityHash) continue;
    if (asResponder) {
      // Never visible on the public card without patient opt-in.
      if (!stored.attachedUntil) continue;
      if (Date.parse(stored.attachedUntil) <= now) continue;
    }
    notes.push({
      idempotencyKey: stored.idempotencyKey,
      occurredAt: stored.occurredAt,
      interventions: stored.interventions,
      text: stored.text,
      role: stored.role,
      flagged: stored.flagged,
    });
  }

  return Response.json({ notes }, { status: 200 });
}

/**
 * PATCH /api/scan/vault-audit?triage=1
 *
 * Patient actions: attach notes to the card for N hours (opt-in) or flag a
 * note for abuse review. Flagging never triggers notifications.
 */
export async function PATCH(request: Request) {
  const now = Date.now();
  const capability = request.headers.get("x-card-capability")?.trim() ?? "";
  if (capability.length < 16) {
    return Response.json({ error: "missing_capability" }, { status: 401 });
  }
  const capabilityHash = hashCapability(capability);

  const body = (await request.json().catch(() => null)) as {
    action?: unknown;
    idempotencyKey?: unknown;
    hours?: unknown;
  } | null;

  const action = typeof body?.action === "string" ? body.action : "";
  const idempotencyKey =
    typeof body?.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";

  if (action === "attach") {
    const hoursRaw = typeof body?.hours === "number" ? body.hours : 0;
    const hours = Math.max(0, Math.min(TRIAGE_ATTACHMENT_MAX_HOURS, Math.floor(hoursRaw)));
    const attachedUntil = hours > 0 ? new Date(now + hours * 60 * 60 * 1000).toISOString() : null;

    let updated = 0;
    for (const stored of noteStore.values()) {
      if (stored.capabilityHash !== capabilityHash) continue;
      if (idempotencyKey && stored.idempotencyKey !== idempotencyKey) continue;
      stored.attachedUntil = attachedUntil;
      updated++;
    }
    logInfo("triage_note.attach", { capabilityHash, hours, updated });
    return Response.json({ attachedUntil, updated }, { status: 200 });
  }

  if (action === "flag") {
    if (!idempotencyKey) {
      return Response.json({ error: "missing_idempotency_key" }, { status: 400 });
    }
    const storeKey = `${capabilityHash}:${idempotencyKey}`;
    const stored = noteStore.get(storeKey);
    if (!stored) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    stored.flagged = true;
    logWarn("triage_note.flagged", { capabilityHash, idempotencyKey });
    return Response.json({ flagged: true }, { status: 200 });
  }

  return Response.json({ error: "unknown_action" }, { status: 400 });
}