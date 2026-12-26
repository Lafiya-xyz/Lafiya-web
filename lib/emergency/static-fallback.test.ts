import { describe, expect, it } from "vitest";

import type { EmergencyEnvelope } from "@/lib/phi";

import { createRawCapability, digestCapability } from "./capability";
import {
  fallbackCardFromEnvelope,
  openStaticFallback,
  readStaticFallback,
  sealStaticFallback,
  type StaticFallbackRecord,
  type StaticFallbackStore,
  writeStaticFallback,
  writeStaticTombstone,
} from "./static-fallback";

function memoryStore(): StaticFallbackStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    async get(key) {
      return objects.get(key) ?? null;
    },
    async put(key, body) {
      objects.set(key, body);
    },
  };
}

const NOW = new Date("2026-06-01T12:00:00.000Z");
const EXPIRES = "2026-12-01T00:00:00.000Z";

function record(overrides: Partial<StaticFallbackRecord> = {}): StaticFallbackRecord {
  return {
    storedAt: NOW.toISOString(),
    authorizationExpiresAt: EXPIRES,
    card: {
      name: "Ada Okafor",
      age: 34,
      photo_url: null,
      blood_group: "O+",
      genotype: null,
      allergies: ["penicillin"],
      medications: ["insulin"],
      chronic_conditions: ["asthma"],
      emergency_contacts: [{ name: "Chi", phone: "+2348000000000", relationship: "sibling" }],
      language: "en",
      disclosure_states: { medications: "disclosed" },
      schema_version: 1,
      offline_cache_allowed: false,
      trust_state: "unavailable",
      trust_updated_at: null,
      record_updated_at: NOW.toISOString(),
      authorization_expires_at: EXPIRES,
    },
    ...overrides,
  };
}

describe("static fallback tier (issue #1024)", () => {
  it("serves a never-before-seen capability from the sealed copy", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());

    const read = await readStaticFallback(store, raw, NOW);
    expect(read.status).toBe("served");
    if (read.status !== "served") return;
    expect(read.record.storedAt).toBe(NOW.toISOString());
    expect(read.record.card.name).toBe("Ada Okafor");
  });

  it("addresses objects by digest and never stores the raw capability", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());

    const keys = [...store.objects.keys()];
    expect(keys).toEqual([`envelope/${digestCapability(raw)}`]);
    for (const [key, body] of store.objects) {
      expect(key).not.toContain(raw);
      expect(body).not.toContain(raw);
    }
  });

  it("keeps the record unreadable without the capability", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());
    const [sealed] = store.objects.values();

    expect(sealed).not.toContain("Ada");
    expect(sealed).not.toContain("penicillin");
    expect(openStaticFallback(createRawCapability(), sealed)).toBeNull();
    expect(openStaticFallback(raw, sealed)?.card.name).toBe("Ada Okafor");
  });

  it("rejects tampered ciphertext", () => {
    const raw = createRawCapability();
    const sealed = sealStaticFallback(raw, record());
    const bytes = Buffer.from(sealed, "base64url");
    bytes[bytes.length - 1] ^= 0x01;
    expect(openStaticFallback(raw, bytes.toString("base64url"))).toBeNull();
  });

  it("never serves a revoked capability, even when the copy is still present", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());
    await writeStaticTombstone(store, digestCapability(raw), NOW.toISOString());

    const read = await readStaticFallback(store, raw, NOW);
    expect(read).toEqual({ status: "revoked" });
  });

  it("refuses a copy whose authorization has expired", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());

    const later = new Date(Date.parse(EXPIRES) + 1);
    expect(await readStaticFallback(store, raw, later)).toEqual({ status: "expired" });
  });

  it("reports absent for an unknown capability", async () => {
    const read = await readStaticFallback(memoryStore(), createRawCapability(), NOW);
    expect(read).toEqual({ status: "absent" });
  });

  it("fails closed when the store cannot be read", async () => {
    const broken: StaticFallbackStore = {
      async get() {
        throw new Error("provider unreachable");
      },
      async put() {},
    };
    await expect(
      readStaticFallback(broken, createRawCapability(), NOW),
    ).rejects.toThrow("provider unreachable");
  });

  it("always withholds PIN-gated fields, since the PIN unlock needs the primary database", async () => {
    const store = memoryStore();
    const raw = createRawCapability();
    await writeStaticFallback(store, raw, record());

    const read = await readStaticFallback(store, raw, NOW);
    if (read.status !== "served") throw new Error("expected served");
    expect(read.record.card.medications).toBeNull();
    expect(read.record.card.chronic_conditions).toBeNull();
    expect(read.record.card.disclosure_states).toMatchObject({
      medications: "pin_required",
      chronic_conditions: "pin_required",
    });
    expect(read.record.card.name).toBe("Ada Okafor");
  });

  it("writes the tombstone only under a well-formed digest", async () => {
    const store = memoryStore();
    await expect(writeStaticTombstone(store, "not-a-digest", NOW.toISOString())).rejects.toThrow(
      "INVALID_CAPABILITY_DIGEST",
    );
  });
});

describe("fallbackCardFromEnvelope", () => {
  const envelope: EmergencyEnvelope = {
    subjectId: "subject-1",
    fullName: "Ada Okafor",
    dateOfBirth: "1992-07-15",
    bloodType: "O+",
    allergies: ["penicillin"],
    criticalMedications: ["insulin"],
    emergencyContactName: "Chi",
    emergencyContactPhone: "+2348000000000",
    updatedAt: "2026-05-30T08:00:00.000Z",
  };

  it("maps the envelope onto the card shape and computes age at the store time", () => {
    const card = fallbackCardFromEnvelope(envelope, {
      storedAt: new Date("2026-06-01T00:00:00.000Z"),
      authorizationExpiresAt: EXPIRES,
    });
    expect(card.name).toBe("Ada Okafor");
    expect(card.age).toBe(33);
    expect(card.blood_group).toBe("O+");
    expect(card.emergency_contacts).toEqual([
      { name: "Chi", phone: "+2348000000000", relationship: "" },
    ]);
    expect(card.trust_state).toBe("unavailable");
    expect(card.offline_cache_allowed).toBe(false);
    expect(card.authorization_expires_at).toBe(EXPIRES);
    expect(card.record_updated_at).toBe("2026-05-30T08:00:00.000Z");
  });

  it("leaves fields the envelope does not carry null rather than inventing them", () => {
    const card = fallbackCardFromEnvelope(
      { ...envelope, dateOfBirth: null, emergencyContactName: null, emergencyContactPhone: null, updatedAt: null },
      { storedAt: NOW, authorizationExpiresAt: EXPIRES },
    );
    expect(card.age).toBeNull();
    expect(card.emergency_contacts).toEqual([]);
    expect(card.chronic_conditions).toBeNull();
    expect(card.record_updated_at).toBe(NOW.toISOString());
  });
});
