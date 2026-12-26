import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { phiProfile: { findUnique } } }));

import { getPdfData } from "./index";

describe("getPdfData (issue #1043)", () => {
  beforeEach(() => {
    findUnique.mockResolvedValue({
      id: "synthetic-subject",
      fullName: "Synthetic Patient",
      dateOfBirth: null,
      sex: null,
      bloodType: "O+",
      phone: null,
      email: null,
      allergies: ["Penicillin"],
      conditions: ["Synthetic psychiatric condition"],
      medications: ["Synthetic ARV"],
      criticalMedications: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      immunizations: [],
      updatedAt: null,
    });
  });

  it("omits special-category medications and conditions from the PDF projection", async () => {
    const pdf = await getPdfData("synthetic-subject");

    expect(pdf).not.toBeNull();
    expect(pdf).not.toHaveProperty("medications");
    expect(pdf).not.toHaveProperty("conditions");
    expect(JSON.stringify(pdf)).not.toContain("Synthetic ARV");
    expect(JSON.stringify(pdf)).not.toContain("Synthetic psychiatric");
    expect(pdf!.allergies).toEqual(["Penicillin"]);
  });
});
