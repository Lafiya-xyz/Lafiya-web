import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { validate } from "../../scripts/check-schema-compat.mjs";

import {
  CARD_VIEW_SECTION_IDS,
  isCardViewModelV1,
  toCardViewModel,
  type CardViewEnvelope,
} from "./card-view-model";

function contract(name: string) {
  return JSON.parse(
    readFileSync(new URL(`../../contracts/${name}`, import.meta.url), "utf8"),
  );
}

const policy = { locale: "en" as const };

const fixture: CardViewEnvelope = {
  name: "Adaeze Okafor",
  age: 34,
  blood_group: "O+",
  genotype: "AS",
  allergies: [
    { substance_text: "Peanuts", criticality: "low" },
    { substance_text: "Penicillin", criticality: "high" },
  ],
  medications: ["Metformin 500mg"],
  chronic_conditions: ["Type 2 diabetes"],
  emergency_contacts: [
    { name: "Chidi Okafor", phone: "+2348000000000", relationship: "Brother" },
  ],
  language: "Igbo",
  trust_state: "verified",
  record_updated_at: "2026-12-01T00:00:00.000Z",
  authorization_expires_at: "2026-12-04T00:00:00.000Z",
};

function section(vm: ReturnType<typeof toCardViewModel>, id: string) {
  const found = vm.sections.find((s) => s.id === id);
  if (!found) throw new Error(`missing section ${id}`);
  return found;
}

describe("toCardViewModel (CardViewModel v1)", () => {
  it("matches the published v1 test vector", () => {
    expect(toCardViewModel(fixture, policy)).toEqual(
      contract("card-view-model-v1.json"),
    );
  });

  it("validates against the published schema", () => {
    expect(
      validate(
        contract("card-view-model-v1.schema.json"),
        toCardViewModel(fixture, policy),
      ),
    ).toEqual([]);
  });

  it("uses one fixed section order for every projection", () => {
    const vm = toCardViewModel({ ...fixture, allergies: null }, policy);
    expect(vm.sections.map((s) => s.id)).toEqual([...CARD_VIEW_SECTION_IDS]);
  });

  it("puts high-risk allergies first and flags the section as high severity", () => {
    const allergies = section(toCardViewModel(fixture, policy), "allergies");
    expect(allergies.items).toEqual(["Penicillin", "Peanuts"]);
    expect(allergies.severity).toBe("high");
    expect(allergies.prominence).toBe("critical");
  });

  it("keeps low-risk-only allergies at normal severity in input order", () => {
    const vm = toCardViewModel(
      { ...fixture, allergies: ["Peanuts", "Dust"] },
      policy,
    );
    const allergies = section(vm, "allergies");
    expect(allergies.items).toEqual(["Peanuts", "Dust"]);
    expect(allergies.severity).toBe("normal");
  });

  it("marks absent values as withheld rather than inventing data", () => {
    const vm = toCardViewModel(
      { ...fixture, allergies: null, blood_group: null },
      policy,
    );
    for (const id of ["allergies", "blood_group"]) {
      const s = section(vm, id);
      expect(s.disclosure).toBe("withheld");
      expect(s.items).toEqual([]);
      expect(s.notice).toBe("Withheld by patient");
    }
  });

  it("treats a blank blood group as withheld", () => {
    const vm = toCardViewModel({ ...fixture, blood_group: "   " }, policy);
    expect(section(vm, "blood_group").disclosure).toBe("withheld");
  });

  it("honours a pin_required disclosure state from the envelope", () => {
    const vm = toCardViewModel(
      {
        ...fixture,
        disclosure_states: { medications: "pin_required" },
      },
      policy,
    );
    const meds = section(vm, "medications");
    expect(meds.disclosure).toBe("pin_required");
    expect(meds.items).toEqual([]);
    expect(meds.notice).toBe("Requires the card PIN");
  });

  it("says none recorded for empty lists and not specified for missing language", () => {
    const vm = toCardViewModel(
      {
        ...fixture,
        medications: [],
        emergency_contacts: [],
        language: null,
      },
      policy,
    );
    expect(section(vm, "medications").notice).toBe("None recorded");
    expect(section(vm, "emergency_contacts").notice).toBe("None recorded");
    const language = section(vm, "language");
    expect(language.disclosure).toBe("disclosed");
    expect(language.notice).toBe("Not specified");
  });

  it("falls back to a withheld name and drops an out-of-range age", () => {
    const vm = toCardViewModel({ ...fixture, name: null, age: 999 }, policy);
    expect(vm.identity).toEqual({
      name: null,
      ageYears: null,
      line: "Name withheld",
    });
  });

  it("maps an unknown trust state to unavailable", () => {
    const vm = toCardViewModel(
      { ...fixture, trust_state: "something-new" },
      policy,
    );
    expect(vm.verification.state).toBe("unavailable");
  });

  it("is pure: the same envelope always yields the same model", () => {
    expect(toCardViewModel(fixture, policy)).toEqual(
      toCardViewModel(fixture, policy),
    );
  });
});

describe("isCardViewModelV1", () => {
  it("accepts a cached v1 copy", () => {
    expect(isCardViewModelV1(contract("card-view-model-v1.json"))).toBe(true);
  });

  it("rejects another version or contract", () => {
    const vector = contract("card-view-model-v1.json");
    expect(isCardViewModelV1({ ...vector, version: 2 })).toBe(false);
    expect(isCardViewModelV1({ ...vector, contract: "other" })).toBe(false);
  });

  it("rejects sections that are reordered or missing", () => {
    const vector = contract("card-view-model-v1.json");
    const reordered = {
      ...vector,
      sections: [vector.sections[1], vector.sections[0], ...vector.sections.slice(2)],
    };
    expect(isCardViewModelV1(reordered)).toBe(false);
    expect(
      isCardViewModelV1({ ...vector, sections: vector.sections.slice(1) }),
    ).toBe(false);
  });
});
