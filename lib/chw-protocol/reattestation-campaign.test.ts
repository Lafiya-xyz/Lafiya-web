import { describe, expect, it } from "vitest";

import {
  CAMPAIGN_MAX_AGE_DAYS,
  CAMPAIGN_WEIGHTS,
  rankReattestationCampaign,
  toReverificationTasks,
  type CampaignCandidate,
} from "./reattestation-campaign";

const NOW = new Date("2026-12-22T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();

const base = (over: Partial<CampaignCandidate>): CampaignCandidate => ({
  record_ref: "rec-a",
  canonicalization_version: 1,
  last_attested_at: daysAgo(10),
  has_special_clinical_flags: false,
  lga: "Ikeja",
  ...over,
});

describe("rankReattestationCampaign", () => {
  it("skips records already on the target version", () => {
    const ranked = rankReattestationCampaign(
      [base({ record_ref: "done", canonicalization_version: 2 })],
      { targetVersion: 2, now: NOW, priorityLgas: new Set() },
    );
    expect(ranked).toEqual([]);
  });

  it("ranks special clinical flags above older attestations without flags", () => {
    const ranked = rankReattestationCampaign(
      [
        base({ record_ref: "old", last_attested_at: daysAgo(400) }),
        base({ record_ref: "flagged", has_special_clinical_flags: true, last_attested_at: daysAgo(1) }),
      ],
      { targetVersion: 2, now: NOW, priorityLgas: new Set() },
    );
    expect(ranked.map((r) => r.record_ref)).toEqual(["flagged", "old"]);
  });

  it("weights older attestations higher, capped at the maximum age", () => {
    const ranked = rankReattestationCampaign(
      [
        base({ record_ref: "newer", last_attested_at: daysAgo(30) }),
        base({ record_ref: "oldest", last_attested_at: daysAgo(CAMPAIGN_MAX_AGE_DAYS * 3) }),
      ],
      { targetVersion: 2, now: NOW, priorityLgas: new Set() },
    );
    expect(ranked.map((r) => r.record_ref)).toEqual(["oldest", "newer"]);
    expect(ranked[0].score).toBeCloseTo(CAMPAIGN_WEIGHTS.attestationAge);
  });

  it("gives never-attested records the full age weight", () => {
    const [only] = rankReattestationCampaign(
      [base({ last_attested_at: null, canonicalization_version: null })],
      { targetVersion: 2, now: NOW, priorityLgas: new Set() },
    );
    expect(only.score).toBeCloseTo(CAMPAIGN_WEIGHTS.attestationAge);
  });

  it("adds the geography weight for priority LGAs", () => {
    const [plain, priority] = rankReattestationCampaign(
      [
        base({ record_ref: "plain", lga: "Ikeja" }),
        base({ record_ref: "priority", lga: "Kano Municipal" }),
      ],
      { targetVersion: 2, now: NOW, priorityLgas: new Set(["Kano Municipal"]) },
    );
    expect(priority.record_ref).toBe("priority");
    expect(priority.score - plain.score).toBeCloseTo(CAMPAIGN_WEIGHTS.priorityGeography);
  });

  it("breaks ties by record_ref for a deterministic order", () => {
    const ranked = rankReattestationCampaign(
      [base({ record_ref: "b" }), base({ record_ref: "a" })],
      { targetVersion: 2, now: NOW, priorityLgas: new Set() },
    );
    expect(ranked.map((r) => r.record_ref)).toEqual(["a", "b"]);
  });
});

describe("toReverificationTasks", () => {
  it("produces planner tasks carrying only the opaque ref and LGA", () => {
    const tasks = toReverificationTasks(
      [{ record_ref: "rec-a", lga: "Ikeja", score: 10 }],
      "2027-01-05T00:00:00Z",
    );
    expect(tasks).toEqual([
      {
        id: "reattest:rec-a",
        record_ref: "rec-a",
        lga: "Ikeja",
        due_at: "2027-01-05T00:00:00Z",
        status: "due",
      },
    ]);
  });
});
