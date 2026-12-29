import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createAccumulator } from "../synth/fidelity.mjs";
import {
  generateRecords,
  renderSeed,
  renderSqlBatch,
  validateAggregates,
} from "../synth/generate.mjs";
import { NAMES } from "../synth/vocab.mjs";

const aggregates = JSON.parse(
  readFileSync(resolve(__dirname, "../../tests/fixtures/synth/aggregates.json"), "utf-8"),
);

describe("validateAggregates (small-cell suppression)", () => {
  it("accepts the fixture aggregates", () => {
    expect(() => validateAggregates(aggregates)).not.toThrow();
  });

  it("rejects a cell below k", () => {
    const bad = structuredClone(aggregates);
    bad.dims.genotype.SC = 3;
    expect(() => validateAggregates(bad)).toThrow(/genotype=SC below k=10/);
  });

  it("rejects a k below the minimum cell size", () => {
    expect(() => validateAggregates({ ...aggregates, k: 3 })).toThrow(/k must be/);
  });

  it("rejects a pairwise group below k", () => {
    const bad = structuredClone(aggregates);
    bad.chronic_given_allergy.allergy.n = 4;
    expect(() => validateAggregates(bad)).toThrow(/pair group allergy below k/);
  });
});

describe("generateRecords (aggregates-only input)", () => {
  it("is deterministic for a given seed", () => {
    const a = renderSeed({ aggregates, rows: 300, seed: 7 });
    const b = renderSeed({ aggregates, rows: 300, seed: 7 });
    expect(a).toBe(b);
  });

  it("only emits names from the curated vocabulary and synthetic identifiers", () => {
    const given = new Set(Object.values(NAMES).flatMap((n) => n.given));
    const family = new Set(Object.values(NAMES).flatMap((n) => n.family));
    for (const r of generateRecords({ aggregates, rows: 500, seed: 3 })) {
      const [g, f] = r.name.split(" ");
      expect(given.has(g)).toBe(true);
      expect(family.has(f)).toBe(true);
      expect(r.email).toMatch(/^loadtest-\d+@lafiya\.test$/);
    }
  });

  it("escapes single quotes in SQL output", () => {
    const sql = renderSqlBatch([
      {
        index: 1,
        user_id: "00000000-0000-4000-8000-000000000001",
        email: "loadtest-1@lafiya.test",
        card_public_id: "11111111-1111-4111-8111-111111111111",
        name: "Ngozi O'Brien",
        date_of_birth: null,
        blood_group: "O+",
        genotype: "AA",
        allergies: [],
        medications: [],
        chronic_conditions: [],
        emergency_contacts: [],
        language: null,
      },
    ]);
    expect(sql).toContain("'Ngozi O''Brien'");
    expect(sql).toContain("NULL, 'O+'::public.blood_group_enum");
  });
});

describe("fidelity", () => {
  it("is within tolerance for a 10k synthetic set", () => {
    const acc = createAccumulator("2026-01-01");
    const text = renderSeed({ aggregates, rows: 10_000, seed: 42 });
    for (const line of text.split("\n")) {
      if (line.trim()) acc.add(JSON.parse(line));
    }
    const report = acc.report(aggregates);
    expect(report.rows).toBe(10_000);
    expect(report.pass).toBe(true);
  });
});
