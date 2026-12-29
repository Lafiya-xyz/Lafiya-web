import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  buildRetentionPeriods,
  findRetentionCoveragePolicyProblems,
  generatedPath,
  parseRetentionPolicy,
  policyPath,
  renderRetentionModule,
  validateRetentionPolicy,
} from "./retention-policy.mjs";

const VALID = `
categories:
  account: "Account data"
  emergency: "Emergency records"

tables:
  public.profiles: { retain: until_account_deleted, category: account, key_column: user_id, mechanism: none, basis: "Deleted with the account, nothing more." }
  public.card_access_events_*: { retain: P90D, category: emergency, key_column: user_id, age_column: observed_at, mechanism: partition_drop, basis: "Monthly partitions." }
`;

describe("parseRetentionPolicy", () => {
  it("parses categories and flow-mapped table rules", () => {
    const policy = parseRetentionPolicy(VALID);

    expect(policy.categories).toEqual({
      account: "Account data",
      emergency: "Emergency records",
    });
    expect(policy.tables["public.profiles"]).toMatchObject({
      retain: "until_account_deleted",
      key_column: "user_id",
      basis: "Deleted with the account, nothing more.",
    });
    expect(validateRetentionPolicy(policy)).toEqual([]);
  });

  it("rejects duplicate tables and unknown sections", () => {
    expect(() =>
      parseRetentionPolicy(
        `categories:\n  a: "A"\ntables:\n  public.x: { retain: forever, category: a, key_column: none, mechanism: none, basis: "x" }\n  public.x: { retain: forever, category: a, key_column: none, mechanism: none, basis: "x" }\n`,
      ),
    ).toThrow(/duplicate table/);
    expect(() => parseRetentionPolicy("other:\n  a: b\n")).toThrow(
      /unknown section/,
    );
  });
});

describe("validateRetentionPolicy", () => {
  const base = {
    categories: { a: "A" },
    tables: {},
  };

  it("flags an invalid retention value, unknown category and missing basis", () => {
    const problems = validateRetentionPolicy({
      ...base,
      tables: {
        "public.x": {
          retain: "90 days",
          category: "nope",
          basis: "",
          key_column: "none",
          mechanism: "none",
          line: 3,
        },
      },
    });

    expect(problems).toEqual([
      'public.x (line 3): retain must be P<n>D, until_account_deleted or forever (got "90 days")',
      'public.x (line 3): unknown category "nope"',
      "public.x (line 3): basis is required",
    ]);
  });

  it("requires an age column for durations and a subject key for purge jobs", () => {
    const problems = validateRetentionPolicy({
      ...base,
      tables: {
        "public.x": {
          retain: "P7D",
          category: "a",
          basis: "b",
          key_column: "none",
          mechanism: "purge_job",
          line: 1,
        },
      },
    });

    expect(problems).toContain("public.x (line 1): P7D needs an age_column");
    expect(problems).toContain(
      "public.x (line 1): purge_job needs a subject key_column so legal holds can apply",
    );
  });
});

describe("findRetentionCoveragePolicyProblems", () => {
  const policy = parseRetentionPolicy(VALID);

  it("passes when every live table has a rule and every column exists", () => {
    expect(
      findRetentionCoveragePolicyProblems(policy, [
        { table: "public.profiles", columns: ["id", "user_id"] },
        {
          table: "public.card_access_events_2026_12",
          columns: ["user_id", "observed_at"],
        },
      ]),
    ).toEqual([]);
  });

  it("reports missing rules, orphaned rules and unknown columns", () => {
    const problems = findRetentionCoveragePolicyProblems(
      parseRetentionPolicy(
        VALID + '  public.gone: { retain: forever, category: account, key_column: none, mechanism: none, basis: "x" }\n',
      ),
      [
        { table: "public.profiles", columns: ["id"] },
        { table: "public.new_table", columns: ["id"] },
      ],
    );

    expect(problems).toEqual([
      'public.profiles: rule public.profiles names column "user_id" which does not exist',
      "public.new_table: missing retention rule",
      "public.card_access_events_*: orphaned rule matches no table",
      "public.gone: orphaned rule, no such table",
    ]);
  });
});

describe("generated retention module", () => {
  it("groups periods by retention value", () => {
    expect(buildRetentionPeriods(parseRetentionPolicy(VALID))).toEqual([
      {
        retain: "P90D",
        description: "For 90 days",
        categories: ["Emergency records"],
      },
      {
        retain: "until_account_deleted",
        description: "Until you delete your account",
        categories: ["Account data"],
      },
    ]);
  });

  it("is up to date with compliance/retention.yaml", () => {
    const policy = parseRetentionPolicy(readFileSync(policyPath, "utf8"));

    expect(validateRetentionPolicy(policy)).toEqual([]);
    expect(readFileSync(generatedPath, "utf8")).toBe(
      renderRetentionModule(policy),
    );
  });
});
