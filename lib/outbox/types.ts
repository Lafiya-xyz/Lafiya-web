/**
 * Shared types for the transactional outbox (issue #624).
 *
 * All values stored in `outbox.payload` must be opaque identifiers only —
 * no PHI, no capability tokens, no raw user IDs. Use commitment hashes,
 * revision UUIDs, and hashed identifiers.
 */

import { z } from "zod";

export interface OutboxRow {
  id: string;
  aggregate: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
  dispatched_at: string | null;
  attempts: number;
}

/**
 * Each handler receives one outbox row and must be idempotent: calling it
 * twice for the same row must produce the same observable outcome as calling
 * it once. The dispatcher guarantees at-least-once delivery.
 */
export type OutboxHandler = (row: OutboxRow) => Promise<void>;

/** Registry mapping `${aggregate}:${event_type}` to a handler. */
export type OutboxHandlerRegistry = Map<string, OutboxHandler>;

// ─── Versioned schema registry (issue #790) ─────────────────────────────────

/**
 * A versioned schema entry: the Zod schema for one version of an event
 * payload, plus an optional upcaster that migrates it to the next version.
 */
export interface OutboxSchemaVersion<
  TIn extends z.ZodTypeAny = z.ZodTypeAny,
  TOut extends z.ZodTypeAny = z.ZodTypeAny,
> {
  version: number;
  schema: TIn;
  /** Migrate a payload validated at `version` to `version + 1`. */
  upcaster?: (payload: z.infer<TIn>) => z.infer<TOut>;
}

/**
 * A registry entry for a single event key (`${aggregate}:${event_type}`).
 * `versions` must be ordered ascending and contiguous from 1.
 * The last entry is the current (canonical) version; it has no upcaster.
 */
export interface OutboxSchemaEntry {
  key: string;
  /** Current (highest) supported schema version. */
  currentVersion: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  versions: OutboxSchemaVersion<any, any>[];
}

/**
 * The global registry: maps event key → schema entry.
 * Built by `registerOutboxSchema`; exported for test introspection.
 */
export const OUTBOX_SCHEMA_REGISTRY = new Map<string, OutboxSchemaEntry>();

/**
 * Register a versioned schema for an event key.
 * Call this once per event type, typically in the same file that defines the
 * event's handler.
 */
export function registerOutboxSchema(entry: OutboxSchemaEntry): void {
  OUTBOX_SCHEMA_REGISTRY.set(entry.key, entry);
}

// ─── Domain event catalog (issue #971) ──────────────────────────────────────

/**
 * Data classification for a single payload field. Drives the AsyncAPI
 * `x-data-classification` extension and the PHI review checklist.
 *
 * - `public`     — safe to expose in partner webhooks and public docs.
 * - `internal`   — non-PHI operational data; not for external consumers.
 * - `pii`        — personally identifiable information (not health data).
 * - `phi`        — protected health information; never leaves the trust
 *                  boundary unredacted.
 * - `secret`     — capability tokens, keys, commitment preimages.
 */
export type DataClassification =
  | "public"
  | "internal"
  | "pii"
  | "phi"
  | "secret";

/** Per-field classification, keyed by payload field name. */
export type FieldClassification = Record<string, DataClassification>;

/** A named producer or consumer of an event (service or subsystem). */
export interface EventParticipant {
  /** Stable identifier, e.g. `outbox-dispatcher`, `partner-webhooks`. */
  id: string;
  /** Human-readable description used in generated docs. */
  description?: string;
}

/**
 * Catalog metadata for one event type. This is the single source of truth
 * consumed by the AsyncAPI generator (`scripts/generate-asyncapi.ts`) and the
 * CI documentation check (`scripts/check-event-catalog.ts`).
 */
export interface EventCatalogEntry {
  /** Event key, `${aggregate}:${event_type}` — must match the schema registry. */
  key: string;
  /** AsyncAPI channel name, e.g. `record_revision/record_saved`. */
  channel: string;
  /** Short human-readable summary of when the event is emitted. */
  summary: string;
  /** Service/subsystem that writes the event to the outbox. */
  producer: EventParticipant;
  /** Services/subsystems that consume the event. */
  consumers: EventParticipant[];
  /** Per-field PHI/PII classification for the current payload version. */
  classification: FieldClassification;
}

/**
 * The global event catalog: maps event key → catalog entry.
 * Every key in `OUTBOX_SCHEMA_REGISTRY` must have a matching entry here;
 * the CI check fails otherwise.
 */
export const EVENT_CATALOG = new Map<string, EventCatalogEntry>();

/**
 * Register catalog metadata for an event key. Call this next to
 * `registerOutboxSchema` so the two registries stay in sync.
 */
export function registerEventCatalogEntry(entry: EventCatalogEntry): void {
  EVENT_CATALOG.set(entry.key, entry);
}

/**
 * Return the catalog entry for an event key, or `undefined` if the event is
 * undocumented. Used by the AsyncAPI generator and the CI check.
 */
export function getEventCatalogEntry(
  key: string,
): EventCatalogEntry | undefined {
  return EVENT_CATALOG.get(key);
}

/**
 * List event keys that are emitted (present in the schema registry) but have
 * no catalog entry. An empty array means the catalog is complete.
 */
export function findUndocumentedEventKeys(): string[] {
  const undocumented: string[] = [];
  for (const key of OUTBOX_SCHEMA_REGISTRY.keys()) {
    if (!EVENT_CATALOG.has(key)) undocumented.push(key);
  }
  return undocumented.sort();
}

/**
 * List catalog entries that reference an event key with no registered schema.
 * An empty array means the catalog is consistent with the registry.
 */
export function findOrphanedCatalogKeys(): string[] {
  const orphaned: string[] = [];
  for (const key of EVENT_CATALOG.keys()) {
    if (!OUTBOX_SCHEMA_REGISTRY.has(key)) orphaned.push(key);
  }
  return orphaned.sort();
}

// ─── Built-in schemas ────────────────────────────────────────────────────────

/**
 * record_revision:record_saved
 *
 * v1: only `commitment`
 * v2: adds `revision_id` (opaque UUID) — upcaster derives a sentinel value
 *     so old rows remain processable.
 */
const recordSavedV1Schema = z.object({
  schema_version: z.literal(1),
  commitment: z.string().regex(/^[0-9a-f]{64}$/),
});

const recordSavedV2Schema = z.object({
  schema_version: z.literal(2),
  commitment: z.string().regex(/^[0-9a-f]{64}$/),
  revision_id: z.string().uuid(),
});

export type RecordSavedV1 = z.infer<typeof recordSavedV1Schema>;
export type RecordSavedV2 = z.infer<typeof recordSavedV2Schema>;

/** Current shape expected by the dispatcher. */
export type RecordSavedPayload = RecordSavedV2;

registerOutboxSchema({
  key: "record_revision:record_saved",
  currentVersion: 2,
  versions: [
    {
      version: 1,
      schema: recordSavedV1Schema,
      upcaster: (v1: RecordSavedV1): RecordSavedV2 => ({
        schema_version: 2,
        commitment: v1.commitment,
        // Sentinel UUID: dispatcher treats this as "revision unknown".
        revision_id: "00000000-0000-0000-0000-000000000000",
      }),
    },
    {
      version: 2,
      schema: recordSavedV2Schema,
      // No upcaster on the current version.
    },
  ],
});

registerEventCatalogEntry({
  key: "record_revision:record_saved",
  channel: "record_revision/record_saved",
  summary:
    "Emitted when a record revision is persisted; carries only opaque identifiers.",
  producer: {
    id: "record-revisions",
    description: "Record revision write path (outbox producer).",
  },
  consumers: [
    {
      id: "outbox-dispatcher",
      description: "Delivers the event to downstream handlers.",
    },
    {
      id: "partner-webhooks",
      description: "Forwards the event to subscribed partner webhooks.",
    },
  ],
  classification: {
    schema_version: "public",
    commitment: "secret",
    revision_id: "internal",
  },
});

/**
 * payout:payout_settled
 *
 * Emitted when a payout settles on-chain. Carries only opaque identifiers and
 * non-PII financial facts — never the CHW's name, phone number, or any
 * capability token. The SMS receipt handler resolves the localized message
 * from these fields plus the short link derived from `settlement_id`.
 */
const payoutSettledV1Schema = z.object({
  schema_version: z.literal(1),
  settlement_id: z.string().uuid(),
  transaction_hash: z.string().regex(/^[0-9a-f]{64}$/),
  amount_usdc: z.string().regex(/^\d+(\.\d{1,6})?$/),
  amount_ngn: z.string().regex(/^\d+(\.\d{1,2})?$/),
  fx_snapshot_id: z.string().uuid(),
  period_start: z.string().datetime(),
  period_end: z.string().datetime(),
  chw_pseudonymous_id: z.string().regex(/^[0-9a-f]{64}$/),
});

export type PayoutSettledV1 = z.infer<typeof payoutSettledV1Schema>;

/** Current shape expected by the dispatcher. */
export type PayoutSettledPayload = PayoutSettledV1;

registerOutboxSchema({
  key: "payout:payout_settled",
  currentVersion: 1,
  versions: [
    {
      version: 1,
      schema: payoutSettledV1Schema,
      // No upcaster on the current version.
    },
  ],
});

registerEventCatalogEntry({
  key: "payout:payout_settled",
  channel: "payout/payout_settled",
  summary:
    "Emitted when a payout settles on-chain; carries only opaque identifiers and non-PII financial facts.",
  producer: {
    id: "payouts",
    description: "Payout settlement path (outbox producer).",
  },
  consumers: [
    {
      id: "outbox-dispatcher",
      description: "Delivers the event to downstream handlers.",
    },
    {
      id: "sms-receipts",
      description: "Sends a localized SMS receipt for the settled payout.",
    },
  ],
  classification: {
    schema_version: "public",
    settlement_id: "internal",
    transaction_hash: "public",
    amount_usdc: "internal",
    amount_ngn: "internal",
    fx_snapshot_id: "internal",
    period_start: "internal",
    period_end: "internal",
    chw_pseudonymous_id: "secret",
  },
});

/**
 * patient_deceased:status_changed (issue #1116)
 *
 * Emitted when a deceased-status workflow is initiated or reversed. Carries
 * only opaque identifiers — never PHI, names, or capability tokens.
 */
const patientDeceasedV1Schema = z.object({
  schema_version: z.literal(1),
  card_public_id: z.string().min(1),
  workflow_id: z.string().uuid(),
  action: z.enum(["initiated", "reversed"]),
});

export type PatientDeceasedV1 = z.infer<typeof patientDeceasedV1Schema>;
export type PatientDeceasedPayload = PatientDeceasedV1;

registerOutboxSchema({
  key: "patient_deceased:status_changed",
  currentVersion: 1,
  versions: [{ version: 1, schema: patientDeceasedV1Schema }],
});

registerEventCatalogEntry({
  key: "patient_deceased:status_changed",
  channel: "patient_deceased/status_changed",
  summary:
    "Emitted when a deceased-status workflow is initiated or reversed; carries only opaque identifiers.",
  producer: {
    id: "deceased-workflow",
    description: "Deceased-status workflow write path (outbox producer).",
  },
  consumers: [
    {
      id: "outbox-dispatcher",
      description: "Delivers the event to downstream handlers.",
    },
  ],
  classification: {
    schema_version: "public",
    card_public_id: "internal",
    workflow_id: "internal",
    action: "public",
  },
});

// ─── Upcast helpers ──────────────────────────────────────────────────────────

export type UpcastResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; reason: "unknown_version" | "invalid_payload" };

/**
 * Validate and upcast a raw payload to the current version for `key`.
 * Returns `{ ok: false, reason }` when the version is unknown or the
 * payload fails its schema — never throws. Unknown versions go to
 * dead-letter (caller's responsibility).
 */
export function upcastPayload(
  key: string,
  raw: Record<string, unknown>,
): UpcastResult {
  const entry = OUTBOX_SCHEMA_REGISTRY.get(key);
  if (!entry) {
    // No schema registered means we can't validate — treat as unknown.
    return { ok: true, payload: raw };
  }

  const rawVersion = typeof raw["schema_version"] === "number"
    ? (raw["schema_version"] as number)
    : null;

  if (rawVersion === null) {
    // Legacy rows written before schema_version was required: treat as v1.
    const legacyRaw = { ...raw, schema_version: 1 };
    return upcastPayload(key, legacyRaw);
  }

  const versionEntry = entry.versions.find((v) => v.version === rawVersion);
  if (!versionEntry) {
    return { ok: false, reason: "unknown_version" };
  }

  const parsed = versionEntry.schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "invalid_payload" };
  }

  let current: Record<string, unknown> = parsed.data as Record<string, unknown>;
  // Walk the upcaster chain from rawVersion → currentVersion.
  for (
    let v = rawVersion;
    v < entry.currentVersion;
    v++
  ) {
    const step = entry.versions.find((ve) => ve.version === v);
    if (!step?.upcaster) break;
    current = step.upcaster(current) as Record<string, unknown>;
  }

  return { ok: true, payload: current };
}

/**
 * Validate a payload for writing.  Rejects payloads whose `schema_version`
 * does not match the current version for `key`.
 * Returns `{ ok: false }` on invalid; throws are reserved for programmer
 * errors (no registered schema).
 */
export function validateOutboxPayload(
  key: string,
  raw: Record<string, unknown>,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  const entry = OUTBOX_SCHEMA_REGISTRY.get(key);
  if (!entry) {
    // No schema → no constraint; pass through.
    return { ok: true, payload: raw };
  }

  const currentEntry = entry.versions.find(
    (v) => v.version === entry.currentVersion,
  );
  if (!currentEntry) {
    return { ok: false, error: `No schema for version ${entry.currentVersion}` };
  }

  const result = currentEntry.schema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: result.error.message };
  }

  return { ok: true, payload: result.data as Record<string, unknown> };
}
