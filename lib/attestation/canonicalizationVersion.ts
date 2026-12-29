/**
 * Issue #1052: versioned record canonicalization for attestations.
 *
 * Every attestation is bound to the canonicalization version its record hash
 * was computed under. Verification compares an attestation only against the
 * hash of its own version, so a future canonicalization change cannot flip
 * existing attestations to "unverified" on switchover day.
 *
 * Versions are registered with their hasher. The highest registered version
 * is the target; earlier versions stay acceptable while the dual-compute window
 * is open, until the retirement gate passes for them. Only v1 is registered:
 * the contents of v2 are defined separately and must be registered here with
 * its test vectors when they exist.
 */

import { computeRecordHash, type RecordHashFields } from "./recordHash";

export type RecordHasher = (
  fields: RecordHashFields,
  secretHex: string,
) => string;

export type CanonicalizationRegistry = ReadonlyMap<number, RecordHasher>;

/** Attestations recorded before the version field existed are v1. */
export const LEGACY_CANONICALIZATION_VERSION = 1;

export const CANONICALIZATION_REGISTRY: CanonicalizationRegistry = new Map<
  number,
  RecordHasher
>([[LEGACY_CANONICALIZATION_VERSION, computeRecordHash]]);

export function registeredVersions(
  registry: CanonicalizationRegistry = CANONICALIZATION_REGISTRY,
): number[] {
  return [...registry.keys()].sort((a, b) => a - b);
}

/** The version new hashes are written under. */
export function targetVersion(
  registry: CanonicalizationRegistry = CANONICALIZATION_REGISTRY,
): number {
  const versions = registeredVersions(registry);
  const latest = versions.at(-1);
  if (latest === undefined) throw new Error("NO_CANONICALIZATION_VERSIONS");
  return latest;
}

/**
 * Versions to compute and accept for verification.
 *
 * With the dual-compute flag off, only the target version is used. That is the
 * pre-window behaviour. With the flag on, every registered version that has
 * not been retired is computed and accepted, so v1 attestations keep verifying
 * after the target moves to v2.
 */
export function resolveVersionWindow({
  dualWindow,
  retired = new Set<number>(),
  registry = CANONICALIZATION_REGISTRY,
}: {
  dualWindow: boolean;
  retired?: ReadonlySet<number>;
  registry?: CanonicalizationRegistry;
}): number[] {
  const open = registeredVersions(registry).filter((v) => !retired.has(v));
  if (!dualWindow) {
    const target = targetVersion(registry);
    return open.includes(target) ? [target] : [];
  }
  return open;
}

export function computeRecordHashAtVersion(
  version: number,
  fields: RecordHashFields,
  secretHex: string,
  registry: CanonicalizationRegistry = CANONICALIZATION_REGISTRY,
): string {
  const hasher = registry.get(version);
  if (!hasher) throw new Error("UNKNOWN_CANONICALIZATION_VERSION");
  return hasher(fields, secretHex);
}

/** Record hash under every version in the window, for on-chain lookup. */
export function hashesForWindow(
  fields: RecordHashFields,
  secretHex: string,
  window: readonly number[],
  registry: CanonicalizationRegistry = CANONICALIZATION_REGISTRY,
): Array<{ version: number; hash: string }> {
  return window.map((version) => ({
    version,
    hash: computeRecordHashAtVersion(version, fields, secretHex, registry),
  }));
}

/**
 * Whether an attestation is valid for this record. The attestation is compared
 * only with the hash of its own canonicalization version, and only if that
 * version is in the active window.
 */
export function attestationMatchesRecord(
  attestation: { recordHash: string; canonicalizationVersion?: number },
  fields: RecordHashFields,
  secretHex: string,
  window: readonly number[],
  registry: CanonicalizationRegistry = CANONICALIZATION_REGISTRY,
): boolean {
  const version =
    attestation.canonicalizationVersion ?? LEGACY_CANONICALIZATION_VERSION;
  if (!window.includes(version)) return false;
  return (
    computeRecordHashAtVersion(version, fields, secretHex, registry) ===
    attestation.recordHash
  );
}

/**
 * Migration metric: share of the population whose current attestation is
 * under each version, plus the share under `target`.
 */
export function coverageByVersion(
  attestedVersions: readonly number[],
  target: number,
): { total: number; targetShare: number; sharesByVersion: Record<number, number> } {
  const total = attestedVersions.length;
  const counts = new Map<number, number>();
  for (const v of attestedVersions) counts.set(v, (counts.get(v) ?? 0) + 1);
  const sharesByVersion: Record<number, number> = {};
  for (const [v, n] of counts) sharesByVersion[v] = total === 0 ? 0 : n / total;
  return {
    total,
    targetShare: sharesByVersion[target] ?? 0,
    sharesByVersion,
  };
}

export type RetirementEvidence = {
  /** Share of the attested population verified under the target version, 0..1. */
  coverage: number;
  /** Minimum coverage required before the old version stops being accepted, 0..1. */
  threshold: number;
  governanceSignoff: { approvedBy: string; approvedAt: string } | null;
};

export type RetirementDecision = { allowed: boolean; reasons: string[] };

/**
 * Retirement gate: a version stops being accepted only when coverage reaches
 * the threshold and a governance sign-off is recorded.
 */
export function evaluateRetirement(
  evidence: RetirementEvidence,
): RetirementDecision {
  const reasons: string[] = [];
  const { coverage, threshold, governanceSignoff } = evidence;
  if (!(threshold > 0 && threshold <= 1)) reasons.push("invalid_threshold");
  if (!(coverage >= threshold)) reasons.push("coverage_below_threshold");
  if (
    !governanceSignoff ||
    governanceSignoff.approvedBy.trim() === "" ||
    Number.isNaN(Date.parse(governanceSignoff.approvedAt))
  ) {
    reasons.push("missing_governance_signoff");
  }
  return { allowed: reasons.length === 0, reasons };
}
