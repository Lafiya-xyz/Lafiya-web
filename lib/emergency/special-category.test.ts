import { describe, expect, it } from "vitest";

import {
  isSpecialCategoryField,
  SPECIAL_CATEGORY_FIELDS,
  withSpecialCategoryWithheld,
} from "./special-category";

const card = {
  name: "Synthetic Patient",
  allergies: ["Penicillin"],
  medications: ["Synthetic ARV"],
  chronic_conditions: ["Synthetic psychiatric condition"],
};

describe("special-category fields (issue #1043)", () => {
  it("classifies medications and chronic conditions as special category", () => {
    expect(SPECIAL_CATEGORY_FIELDS).toEqual(["medications", "chronic_conditions"]);
    expect(isSpecialCategoryField("medications")).toBe(true);
    expect(isSpecialCategoryField("allergies")).toBe(false);
  });

  it("withholds every special-category field by default", () => {
    const out = withSpecialCategoryWithheld(card);
    expect(out.medications).toBeNull();
    expect(out.chronic_conditions).toBeNull();
    expect(out.allergies).toEqual(["Penicillin"]);
    expect(out.name).toBe("Synthetic Patient");
    expect(card.medications).toEqual(["Synthetic ARV"]); // input not mutated
  });

  it("keeps only the fields explicitly enabled", () => {
    const out = withSpecialCategoryWithheld(card, ["medications"]);
    expect(out.medications).toEqual(["Synthetic ARV"]);
    expect(out.chronic_conditions).toBeNull();
  });
});
