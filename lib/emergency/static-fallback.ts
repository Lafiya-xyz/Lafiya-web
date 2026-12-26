import "server-only";

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import type { EmergencyEnvelope } from "@/lib/phi";
import type { BloodGroup, EmergencyCardRow } from "@/lib/supabase/types";

import { PIN_GATEABLE_FIELDS, withholdPinGatedFields } from "./card-pin";
import { digestCapability } from "./capability";

/**
 * Independent static fallback tier for the emergency read path (issue #1024).
 *
 * When Postgres is unreachable, a first-time scan of a capability link is
 * served from a copy kept in a second object store. The copy is:
 *  - sealed with AES-256-GCM under a key derived from the raw capability, so
 *    the store holds only ciphertext and cannot read it without the link;
 *  - addressed by the capability digest (the same one-way value the database
 *    uses), so the raw capability is never stored or sent to the store;
 *  - guarded by a revocation tombstone at the same address, checked before any
 *    envelope is returned.
 *
 * The store is fail-closed: any read error propagates and the card route
 * falls back to its existing "unavailable" response.
 */

const FALLBACK_VERSION = 1;
const KEY_INFO = "lafiya-static-fallback-v1";
const ENVELOPE_PREFIX = "envelope/";
const TOMBSTONE_PREFIX = "tombstone/";

/** Minimal object-store contract. Any S3/R2-compatible provider can implement it. */
export interface StaticFallbackStore {
  /** Returns the object body, or null when the key does not exist. */
  get(key: string): Promise<string | null>;
  put(key: string, body: string): Promise<void>;
}

/**
 * The configured second-provider store, or null when none is configured.
 * No provider is wired yet; while this returns null no copies are written and
 * the card route keeps its existing "unavailable" response.
 */
export function getStaticFallbackStore(): StaticFallbackStore | null {
  return null;
}

/** The card as the emergency route renders it, plus when the copy was taken. */
export interface StaticFallbackRecord {
  /** When the copy was sealed. Shown to responders as "as of". */
  storedAt: string;
  /** Capability expiry; the copy is never served after this instant. */
  authorizationExpiresAt: string;
  card: EmergencyCardRow;
}

export type StaticFallbackRead =
  | { status: "served"; record: StaticFallbackRecord }
  | { status: "revoked" }
  | { status: "expired" }
  | { status: "absent" };

function deriveKey(rawCapability: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", rawCapability, Buffer.alloc(0), KEY_INFO, 32),
  );
}

function aad(digest: string): Buffer {
  return Buffer.from(`${KEY_INFO}:${digest}`, "utf8");
}

/** Seals a record for `rawCapability`. Output: base64url(version|iv|tag|ciphertext). */
export function sealStaticFallback(
  rawCapability: string,
  record: StaticFallbackRecord,
): string {
  const digest = digestCapability(rawCapability);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(rawCapability), iv);
  cipher.setAAD(aad(digest));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(record), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([
    Buffer.from([FALLBACK_VERSION]),
    iv,
    tag,
    ciphertext,
  ]).toString("base64url");
}

/**
 * Opens a sealed record. Returns null for any mismatch (wrong capability,
 * tampered bytes, wrong address, unknown version) so callers cannot tell
 * the failure modes apart.
 */
export function openStaticFallback(
  rawCapability: string,
  sealed: string,
): StaticFallbackRecord | null {
  try {
    const bytes = Buffer.from(sealed, "base64url");
    if (bytes.length < 1 + 12 + 16 || bytes[0] !== FALLBACK_VERSION) return null;
    const iv = bytes.subarray(1, 13);
    const tag = bytes.subarray(13, 29);
    const ciphertext = bytes.subarray(29);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveKey(rawCapability),
      iv,
    );
    decipher.setAAD(aad(digestCapability(rawCapability)));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plaintext) as StaticFallbackRecord;
  } catch {
    return null;
  }
}

/** Writes the sealed copy at the capability's digest address. */
export async function writeStaticFallback(
  store: StaticFallbackStore,
  rawCapability: string,
  record: StaticFallbackRecord,
): Promise<void> {
  const digest = digestCapability(rawCapability);
  await store.put(
    `${ENVELOPE_PREFIX}${digest}`,
    sealStaticFallback(rawCapability, record),
  );
}

/**
 * Writes a tombstone so the copy for this capability is never served again.
 * Keyed by digest, so it can be written from the revoke action without the
 * raw capability.
 */
export async function writeStaticTombstone(
  store: StaticFallbackStore,
  tokenDigest: string,
  at: string,
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(tokenDigest)) {
    throw new Error("INVALID_CAPABILITY_DIGEST");
  }
  await store.put(`${TOMBSTONE_PREFIX}${tokenDigest}`, at);
}

/**
 * Reads the fallback copy for a capability. Tombstone and envelope are fetched
 * in parallel to keep the fallback to one store round trip. Tombstones and
 * expiry are checked before the card is returned. PIN-gated fields are always
 * withheld because the PIN unlock needs the primary database.
 *
 * Store errors propagate (fail closed).
 */
export async function readStaticFallback(
  store: StaticFallbackStore,
  rawCapability: string,
  now: Date = new Date(),
): Promise<StaticFallbackRead> {
  const digest = digestCapability(rawCapability);
  const [tombstone, sealed] = await Promise.all([
    store.get(`${TOMBSTONE_PREFIX}${digest}`),
    store.get(`${ENVELOPE_PREFIX}${digest}`),
  ]);
  if (tombstone !== null) return { status: "revoked" };
  if (sealed === null) return { status: "absent" };

  const record = openStaticFallback(rawCapability, sealed);
  if (!record) return { status: "absent" };
  if (Date.parse(record.authorizationExpiresAt) <= now.getTime()) {
    return { status: "expired" };
  }
  return {
    status: "served",
    record: {
      ...record,
      card: withholdPinGatedFields(record.card, PIN_GATEABLE_FIELDS),
    },
  };
}

function ageInYears(dateOfBirth: string | null, now: Date): number | null {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return null;
  let age = now.getFullYear() - dob.getFullYear();
  const beforeBirthday =
    now.getMonth() < dob.getMonth() ||
    (now.getMonth() === dob.getMonth() && now.getDate() < dob.getDate());
  if (beforeBirthday) age -= 1;
  return age >= 0 ? age : null;
}

/**
 * Maps the PHI emergency envelope onto the card shape the page renders.
 * Fields the envelope does not carry are null, so the card shows them as
 * withheld rather than inventing values.
 */
export function fallbackCardFromEnvelope(
  envelope: EmergencyEnvelope,
  { storedAt, authorizationExpiresAt }: { storedAt: Date; authorizationExpiresAt: string },
): EmergencyCardRow {
  const hasContact = Boolean(
    envelope.emergencyContactName || envelope.emergencyContactPhone,
  );
  const storedAtIso = storedAt.toISOString();
  return {
    name: envelope.fullName,
    age: ageInYears(envelope.dateOfBirth, storedAt),
    photo_url: null,
    blood_group: (envelope.bloodType ?? null) as BloodGroup | null,
    genotype: null,
    allergies: envelope.allergies,
    medications: envelope.criticalMedications,
    chronic_conditions: null,
    emergency_contacts: hasContact
      ? [
          {
            name: envelope.emergencyContactName ?? "",
            phone: envelope.emergencyContactPhone ?? "",
            relationship: "",
          },
        ]
      : [],
    language: null,
    disclosure_states: {},
    schema_version: 1,
    offline_cache_allowed: false,
    trust_state: "unavailable",
    trust_updated_at: null,
    record_updated_at: envelope.updatedAt ?? storedAtIso,
    authorization_expires_at: authorizationExpiresAt,
  };
}
