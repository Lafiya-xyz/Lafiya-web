/**
 * Issue #1052: prioritized CHW re-attestation campaign.
 *
 * Ranks records still attested under an older canonicalization version so the
 * visit planner can schedule re-visits highest-risk first. Pure and
 * PHI-free: callers pass opaque refs plus precomputed flags, so this module
 * never reads clinical columns (see ADR-0003, lib/phi/).
 */

import type { PlannerReverificationTask } from "./visit-planner";

export type CampaignCandidate = {
  /** Opaque record reference; never a name, phone or address. */
  record_ref: string;
  /** Version of the current attestation, or null if never attested. */
  canonicalization_version: number | null;
  /** ISO timestamp of the current attestation, or null if never attested. */
  last_attested_at: string | null;
  /** Precomputed by a PHI projection; this module never reads clinical data. */
  has_special_clinical_flags: boolean;
  lga: string;
};

export type RankedCandidate = {
  record_ref: string;
  lga: string;
  score: number;
};

export const CAMPAIGN_WEIGHTS = {
  specialClinicalFlag: 100,
  attestationAge: 50,
  priorityGeography: 25,
} as const;

/** Attestations at or beyond this age earn the full age weight. */
export const CAMPAIGN_MAX_AGE_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Ranks candidates not yet on `targetVersion`, highest priority first. Ties
 * are broken by `record_ref` so the ordering is deterministic.
 */
export function rankReattestationCampaign(
  candidates: readonly CampaignCandidate[],
  {
    targetVersion,
    now,
    priorityLgas,
  }: {
    targetVersion: number;
    now: Date;
    priorityLgas: ReadonlySet<string>;
  },
): RankedCandidate[] {
  const ranked: RankedCandidate[] = [];
  for (const c of candidates) {
    if (c.canonicalization_version === targetVersion) continue;

    let score = 0;
    if (c.has_special_clinical_flags) score += CAMPAIGN_WEIGHTS.specialClinicalFlag;

    const attestedMs =
      c.last_attested_at === null ? Number.NaN : Date.parse(c.last_attested_at);
    if (Number.isNaN(attestedMs)) {
      score += CAMPAIGN_WEIGHTS.attestationAge;
    } else {
      const ageDays = Math.max(0, (now.getTime() - attestedMs) / DAY_MS);
      score +=
        CAMPAIGN_WEIGHTS.attestationAge *
        (Math.min(ageDays, CAMPAIGN_MAX_AGE_DAYS) / CAMPAIGN_MAX_AGE_DAYS);
    }

    if (priorityLgas.has(c.lga)) score += CAMPAIGN_WEIGHTS.priorityGeography;

    ranked.push({ record_ref: c.record_ref, lga: c.lga, score });
  }

  return ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.record_ref < b.record_ref ? -1 : a.record_ref > b.record_ref ? 1 : 0;
  });
}

/** Converts ranked candidates into planner re-verification tasks. */
export function toReverificationTasks(
  ranked: readonly RankedCandidate[],
  dueAt: string,
): PlannerReverificationTask[] {
  return ranked.map((r) => ({
    id: `reattest:${r.record_ref}`,
    record_ref: r.record_ref,
    lga: r.lga,
    due_at: dueAt,
    status: "due",
  }));
}
