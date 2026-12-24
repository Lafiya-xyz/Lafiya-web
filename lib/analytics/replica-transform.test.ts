import { describe, expect, it } from "vitest";
import {
  ageBand,
  kAnonymityViolations,
  planTableTransform,
  transformRow,
  UnclassifiedColumnError,
  UnsafeReplicaTransformError,
  type ReplicaCatalogue,
} from "./replica-transform";

const CANARY = "CANARY-PHI-7f3a9c";
const KEY_A = Buffer.from("a".repeat(64), "hex");
const KEY_B = Buffer.from("b".repeat(64), "hex");

const catalogue: ReplicaCatalogue = {
  profiles: {
    id: { classification: "internal" },
    region: { classification: "public" },
    full_name: { classification: "phi" },
    phone: { classification: "pii" },
    age: { classification: "pii", transform: "age_band" },
    api_token: { classification: "secret" },
  },
};

const columns = ["id", "region", "full_name", "phone", "age", "api_token"];

describe("planTableTransform", () => {
  it("derives transforms from classification", () => {
    expect(planTableTransform("profiles", columns, catalogue)).toEqual({
      id: "pass",
      region: "pass",
      full_name: "drop",
      phone: "hash",
      age: "age_band",
      api_token: "drop",
    });
  });

  it("stops replication when a column has no classification", () => {
    expect(() =>
      planTableTransform("profiles", [...columns, "new_column"], catalogue),
    ).toThrow(UnclassifiedColumnError);
    expect(() => planTableTransform("unknown_table", ["id"], catalogue)).toThrow(
      UnclassifiedColumnError,
    );
  });

  it("refuses to pass identifying columns through", () => {
    const unsafe: ReplicaCatalogue = {
      t: { name: { classification: "phi", transform: "pass" } },
    };
    expect(() => planTableTransform("t", ["name"], unsafe)).toThrow(
      UnsafeReplicaTransformError,
    );
  });
});

describe("transformRow", () => {
  const plan = planTableTransform("profiles", columns, catalogue);
  const row = {
    id: "p-1",
    region: "Lagos",
    full_name: `Ada ${CANARY}`,
    phone: `+234${CANARY}`,
    age: 34,
    api_token: CANARY,
    unlisted: CANARY,
  };

  it("never emits a canary PHI value", () => {
    const out = transformRow("profiles", row, plan, KEY_A);
    expect(JSON.stringify(out)).not.toContain(CANARY);
    expect(out).not.toHaveProperty("full_name");
    expect(out).not.toHaveProperty("api_token");
    expect(out).not.toHaveProperty("unlisted");
  });

  it("keeps public columns and generalises age", () => {
    const out = transformRow("profiles", row, plan, KEY_A);
    expect(out.id).toBe("p-1");
    expect(out.region).toBe("Lagos");
    expect(out.age).toBe("25-34");
  });

  it("hashes pii deterministically per key and rotates with the key", () => {
    const a1 = transformRow("profiles", row, plan, KEY_A).phone;
    const a2 = transformRow("profiles", row, plan, KEY_A).phone;
    const b = transformRow("profiles", row, plan, KEY_B).phone;
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(typeof a1).toBe("string");
    expect(a1).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("ageBand", () => {
  it("maps ages to bands and fails closed on bad input", () => {
    expect(ageBand(0)).toBe("0-4");
    expect(ageBand(17)).toBe("5-17");
    expect(ageBand(65)).toBe("65+");
    expect(ageBand(-1)).toBeNull();
    expect(ageBand(Number.NaN)).toBeNull();
    expect(ageBand("34")).toBeNull();
  });
});

describe("kAnonymityViolations", () => {
  const rows = [
    { region: "Lagos", age: "25-34" },
    { region: "Lagos", age: "25-34" },
    { region: "Lagos", age: "25-34" },
    { region: "Kano", age: "65+" },
  ];

  it("flags quasi-identifier groups smaller than k", () => {
    expect(kAnonymityViolations(rows, ["region", "age"], 2)).toEqual([
      { quasiIdentifiers: { region: "Kano", age: "65+" }, count: 1 },
    ]);
  });

  it("returns nothing when every group reaches k", () => {
    expect(kAnonymityViolations(rows.slice(0, 3), ["region", "age"], 3)).toEqual([]);
  });

  it("rejects an invalid k", () => {
    expect(() => kAnonymityViolations(rows, ["region"], 0)).toThrow(RangeError);
  });
});
