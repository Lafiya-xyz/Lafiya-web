import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseYaml } from "./check-hazards.mjs";
import { CATEGORIES, MODEL_PATH, validateLinddun } from "./check-linddun.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TODAY = "2026-12-22";

function minimalModel() {
  return {
    dfd: {
      external_entities: [{ id: "EE-A" }],
      processes: [{ id: "P-A", location: "present.ts" }],
      data_stores: [],
      flows: [{ id: "F-A", from: "EE-A", to: "P-A" }],
    },
    threats: CATEGORIES.map((category, i) => ({
      id: `LND-00${i + 1}`,
      category,
      title: "t",
      description: "d",
      elements: ["EE-A", "P-A", "F-A"],
      mitigations: ["present.ts"],
    })),
  };
}

const fileExists = (path: string) => path === "present.ts";

describe("validateLinddun", () => {
  it("accepts the repository threat model", () => {
    const model = parseYaml(readFileSync(`${ROOT}${MODEL_PATH}`, "utf8"));
    const errors = validateLinddun(model, {
      fileExists: (path: string) => existsSync(`${ROOT}${path}`),
      today: TODAY,
    });
    expect(errors).toEqual([]);
  });

  it("accepts a minimal fully traced model", () => {
    expect(validateLinddun(minimalModel(), { fileExists, today: TODAY })).toEqual([]);
  });

  it("fails when a mitigation file is missing", () => {
    const model = minimalModel();
    model.threats[0].mitigations = ["gone.ts"];
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("threats[0].mitigations: missing file gone.ts");
  });

  it("fails when a threat has neither a mitigation nor an accepted risk", () => {
    const model = minimalModel();
    model.threats[0].mitigations = [];
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("threats[0]: needs a mitigation or an accepted_risk");
  });

  it("accepts an accepted risk with owner and a future review date", () => {
    const model = minimalModel();
    model.threats[0].mitigations = [];
    Object.assign(model.threats[0], {
      accepted_risk: { owner: "Reviewer", review_date: "2027-03-31" },
    });
    expect(validateLinddun(model, { fileExists, today: TODAY })).toEqual([]);
  });

  it("fails when an accepted risk has no owner or its review date has passed", () => {
    const model = minimalModel();
    model.threats[0].mitigations = [];
    Object.assign(model.threats[0], {
      accepted_risk: { owner: "", review_date: "2026-01-01" },
    });
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("threats[0].accepted_risk.owner: is required");
    expect(errors).toContain(
      "threats[0].accepted_risk.review_date: 2026-01-01 has passed; re-review the risk",
    );
  });

  it("fails when a DFD element is not analysed by any threat", () => {
    const model = minimalModel();
    model.dfd.flows.push({ id: "F-B", from: "EE-A", to: "P-A" });
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("dfd: F-B is not analysed by any threat");
  });

  it("fails when a LINDDUN category is never walked", () => {
    const model = minimalModel();
    model.threats = model.threats.filter((t) => t.category !== "unawareness");
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("threats: no threat walks the unawareness category");
  });

  it("fails when a threat references an unknown element", () => {
    const model = minimalModel();
    model.threats[0].elements = ["EE-A", "NOPE"];
    const errors = validateLinddun(model, { fileExists, today: TODAY });
    expect(errors).toContain("threats[0].elements: unknown element NOPE");
  });
});
