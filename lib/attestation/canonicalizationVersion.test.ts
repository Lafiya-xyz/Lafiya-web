import { describe, expect, it, vi } from "vitest";

import type { RecordHashFields } from "./recordHash";

import { computeRecordHash } from "./recordHash";
import {
  type CanonicalizationRegistry,
  LEGACY_CANONICALIZATION_VERSION,
  attestationMatchesRecord,
  computeRecordHashAtVersion,
  coverageByVersion,
  evaluateRetirement,
  hashesForWindow,
  resolveVersionWindow,
  targetVersion,
} from "./canonicalizationVersion";

// Keep the Stellar client out of the import graph (as recordHash.test does).
vi.mock("@/lib/stellar/attestation", () => ({
  getAttestation: vi.fn(),
}));

const SECRET = "a".repeat(64);

const card: RecordHashFields = {
  name: "Amina Yusuf",
  blood_group: "O+",
  genotype: "AS",
  allergies: ["Penicillin"],
  medications: [],
  chronic_conditions: ["Asthma"],
  emergency_contacts: [],
  language: "Hausa",
};

// Stand-in for a future v2 hasher. Test-only: the real v2 contents are out of
// scope for issue #1052 and must come with their own vectors.
const fakeV2 = (fields: RecordHashFields, secretHex: string) =>
  computeRecordHash({ ...fields, name: `${fields.name} ` }, secretHex);

const v1Only: CanonicalizationRegistry = new Map([
  [1, computeRecordHash],
]);
const v1AndV2: CanonicalizationRegistry = new Map([
  [1, computeRecordHash],
  [2, fakeV2],
]);

describe("resolveVersionWindow", () => {
  it("uses only the target version when the dual window is off", () => {
    expect(resolveVersionWindow({ dualWindow: false, registry: v1Only })).toEqual([1]);
    expect(resolveVersionWindow({ dualWindow: false, registry: v1AndV2 })).toEqual([2]);
  });

  it("accepts every registered version while the window is open", () => {
    expect(resolveVersionWindow({ dualWindow: true, registry: v1AndV2 })).toEqual([1, 2]);
  });

  it("drops retired versions from the window", () => {
    expect(
      resolveVersionWindow({
        dualWindow: true,
        retired: new Set([1]),
        registry: v1AndV2,
      }),
    ).toEqual([2]);
  });
});

describe("attestation verification", () => {
  it("verifies a v1 attestation against the v1 hash after the switchover", () => {
    const onChain = {
      recordHash: computeRecordHash(card, SECRET),
      canonicalizationVersion: 1,
    };
    const window = resolveVersionWindow({ dualWindow: true, registry: v1AndV2 });
    expect(attestationMatchesRecord(onChain, card, SECRET, window, v1AndV2)).toBe(true);
  });

  it("treats attestations without a version as v1", () => {
    const onChain = { recordHash: computeRecordHash(card, SECRET) };
    expect(
      attestationMatchesRecord(onChain, card, SECRET, [LEGACY_CANONICALIZATION_VERSION], v1AndV2),
    ).toBe(true);
  });

  it("compares a v2 attestation only with the v2 hash", () => {
    const v2Hash = computeRecordHashAtVersion(2, card, SECRET, v1AndV2);
    const v1Hash = computeRecordHashAtVersion(1, card, SECRET, v1AndV2);
    expect(v2Hash).not.toBe(v1Hash);
    const window = [1, 2];
    expect(
      attestationMatchesRecord(
        { recordHash: v2Hash, canonicalizationVersion: 2 },
        card,
        SECRET,
        window,
        v1AndV2,
      ),
    ).toBe(true);
    expect(
      attestationMatchesRecord(
        { recordHash: v1Hash, canonicalizationVersion: 2 },
        card,
        SECRET,
        window,
        v1AndV2,
      ),
    ).toBe(false);
  });

  it("rejects an attestation whose version is outside the window", () => {
    const onChain = {
      recordHash: computeRecordHashAtVersion(1, card, SECRET, v1AndV2),
      canonicalizationVersion: 1,
    };
    expect(attestationMatchesRecord(onChain, card, SECRET, [2], v1AndV2)).toBe(false);
  });

  it("returns one hash per windowed version", () => {
    const hashes = hashesForWindow(card, SECRET, [1, 2], v1AndV2);
    expect(hashes.map((h) => h.version)).toEqual([1, 2]);
  });

  it("throws for an unregistered version", () => {
    expect(() => computeRecordHashAtVersion(9, card, SECRET, v1AndV2)).toThrow(
      "UNKNOWN_CANONICALIZATION_VERSION",
    );
  });
});

describe("switchover simulation", () => {
  it("never flips a verified population to unverified on the switchover day", () => {
    // Population attested under v1 before the upgrade.
    const population = Array.from({ length: 50 }, (_, i) => ({
      fields: { ...card, name: `Patient ${i}` },
      attestation: {
        recordHash: computeRecordHash({ ...card, name: `Patient ${i}` }, SECRET),
        canonicalizationVersion: 1,
      },
    }));

    const verifiedBefore = population.filter((p) =>
      attestationMatchesRecord(
        p.attestation,
        p.fields,
        SECRET,
        resolveVersionWindow({ dualWindow: false, registry: v1Only }),
        v1Only,
      ),
    ).length;

    // Switchover: v2 is registered and the dual-compute window opens.
    const window = resolveVersionWindow({ dualWindow: true, registry: v1AndV2 });
    const verifiedAfter = population.filter((p) =>
      attestationMatchesRecord(p.attestation, p.fields, SECRET, window, v1AndV2),
    ).length;

    expect(verifiedBefore).toBe(50);
    expect(verifiedAfter).toBe(verifiedBefore);
    expect(targetVersion(v1AndV2)).toBe(2);
  });
});

describe("coverageByVersion", () => {
  it("reports the share of the population under the target version", () => {
    const metrics = coverageByVersion([1, 1, 2, 2, 2, 1, 2, 2], 2);
    expect(metrics.total).toBe(8);
    expect(metrics.targetShare).toBeCloseTo(0.5);
    expect(metrics.sharesByVersion[1]).toBeCloseTo(3 / 8);
  });

  it("returns zero shares for an empty population", () => {
    expect(coverageByVersion([], 2)).toEqual({
      total: 0,
      targetShare: 0,
      sharesByVersion: {},
    });
  });
});

describe("evaluateRetirement", () => {
  const signoff = { approvedBy: "attestation-reviewer", approvedAt: "2026-12-01T00:00:00Z" };

  it("allows retirement only when coverage meets the threshold and sign-off exists", () => {
    expect(
      evaluateRetirement({ coverage: 0.99, threshold: 0.95, governanceSignoff: signoff }),
    ).toEqual({ allowed: true, reasons: [] });
  });

  it("blocks retirement below the threshold", () => {
    expect(
      evaluateRetirement({ coverage: 0.9, threshold: 0.95, governanceSignoff: signoff }),
    ).toEqual({ allowed: false, reasons: ["coverage_below_threshold"] });
  });

  it("blocks retirement without a governance sign-off", () => {
    expect(
      evaluateRetirement({ coverage: 1, threshold: 0.95, governanceSignoff: null }),
    ).toEqual({ allowed: false, reasons: ["missing_governance_signoff"] });
  });

  it("blocks retirement with a blank approver or invalid date", () => {
    expect(
      evaluateRetirement({
        coverage: 1,
        threshold: 0.95,
        governanceSignoff: { approvedBy: "  ", approvedAt: "not-a-date" },
      }).reasons,
    ).toEqual(["missing_governance_signoff"]);
  });

  it("rejects an invalid threshold and NaN coverage", () => {
    expect(
      evaluateRetirement({ coverage: Number.NaN, threshold: 0, governanceSignoff: signoff })
        .reasons,
    ).toEqual(["invalid_threshold", "coverage_below_threshold"]);
  });
});
