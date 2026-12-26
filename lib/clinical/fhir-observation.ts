/**
 * Issue #1113: FHIR R4 Observation validation for facility-pushed,
 * lab-confirmed facts (blood group, genotype).
 *
 * Only the subset of Observation that Lafiya accepts is validated here:
 *   - resourceType === "Observation"
 *   - status in ("final", "amended", "corrected")
 *   - code.coding[] carries a LOINC code we map to a card field
 *   - valueCodeableConcept.coding[].code maps to a known card value
 *   - subject.identifier.value is the patient's card_public_id
 *
 * Errors are returned as a flat list of `{ path, message }` so the API can
 * surface useful, field-level messages without leaking PHI.
 */

import type { BloodGroup, Genotype } from "@/lib/supabase/types";

export type LabFactField = "blood_group" | "genotype";

export interface LabFact {
  field: LabFactField;
  value: BloodGroup | Genotype;
  /** LOINC code that identified the field, kept for provenance. */
  loinc: string;
  /** Raw code from the payload, kept for provenance. */
  rawValue: string;
}

export interface FhirValidationError {
  path: string;
  message: string;
}

export type FhirValidationResult =
  | { ok: true; facts: LabFact[]; subjectCardId: string }
  | { ok: false; errors: FhirValidationError[] };

/** LOINC codes accepted for each card field. */
const LOINC_TO_FIELD: Record<string, LabFactField> = {
  "883-9": "blood_group", // ABO group
  "34530-6": "blood_group", // ABO + Rh group
  "34531-4": "genotype", // Hemoglobin S genotype
};

const BLOOD_GROUPS: readonly BloodGroup[] = [
  "A+",
  "A-",
  "B+",
  "B-",
  "AB+",
  "AB-",
  "O+",
  "O-",
];

const GENOTYPES: readonly Genotype[] = ["AA", "AS", "SS", "SC", "AC"];

const ACCEPTED_STATUS = new Set(["final", "amended", "corrected"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeBloodGroup(raw: string): BloodGroup | null {
  const upper = raw.trim().toUpperCase().replace(/\s+/g, "");
  return (BLOOD_GROUPS as readonly string[]).includes(upper) ? (upper as BloodGroup) : null;
}

function normalizeGenotype(raw: string): Genotype | null {
  const upper = raw.trim().toUpperCase();
  return (GENOTYPES as readonly string[]).includes(upper) ? (upper as Genotype) : null;
}

/**
 * Validates a FHIR Observation payload. Returns every problem found rather
 * than stopping at the first, so a partner can fix the whole payload at once.
 */
export function validateFhirObservation(payload: unknown): FhirValidationResult {
  const errors: FhirValidationError[] = [];

  if (!isRecord(payload)) {
    return { ok: false, errors: [{ path: "", message: "body must be a JSON object" }] };
  }

  if (payload.resourceType !== "Observation") {
    errors.push({
      path: "resourceType",
      message: 'must be "Observation"',
    });
  }

  const status = typeof payload.status === "string" ? payload.status : "";
  if (!ACCEPTED_STATUS.has(status)) {
    errors.push({
      path: "status",
      message: 'must be one of "final", "amended", "corrected"',
    });
  }

  // subject.identifier.value carries the patient's card_public_id.
  const subject = isRecord(payload.subject) ? payload.subject : null;
  const identifier = subject && isRecord(subject.identifier) ? subject.identifier : null;
  const subjectCardId =
    identifier && typeof identifier.value === "string" ? identifier.value.trim() : "";
  if (!subjectCardId) {
    errors.push({
      path: "subject.identifier.value",
      message: "must be the patient's card public id",
    });
  }

  // code.coding[] → which card field this observation is about.
  const code = isRecord(payload.code) ? payload.code : null;
  const codings = asArray(code?.coding).filter(isRecord);
  const matched = codings
    .map((coding) => (typeof coding.code === "string" ? coding.code.trim() : ""))
    .filter((c) => c.length > 0)
    .map((c) => ({ loinc: c, field: LOINC_TO_FIELD[c] }))
    .filter((m): m is { loinc: string; field: LabFactField } => Boolean(m.field));

  if (matched.length === 0) {
    errors.push({
      path: "code.coding",
      message: `must include a supported LOINC code (${Object.keys(LOINC_TO_FIELD).join(", ")})`,
    });
  }

  // valueCodeableConcept.coding[].code → the lab-confirmed value.
  const value = isRecord(payload.valueCodeableConcept) ? payload.valueCodeableConcept : null;
  const valueCodings = asArray(value?.coding).filter(isRecord);
  const rawValue =
    valueCodings
      .map((coding) => (typeof coding.code === "string" ? coding.code.trim() : ""))
      .find((c) => c.length > 0) ?? "";
  if (!rawValue) {
    errors.push({
      path: "valueCodeableConcept.coding",
      message: "must include a coding with a non-empty code",
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const facts: LabFact[] = [];
  for (const { loinc, field } of matched) {
    const normalized =
      field === "blood_group" ? normalizeBloodGroup(rawValue) : normalizeGenotype(rawValue);
    if (!normalized) {
      errors.push({
        path: "valueCodeableConcept.coding",
        message:
          field === "blood_group"
            ? `"${rawValue}" is not a recognised blood group (${BLOOD_GROUPS.join(", ")})`
            : `"${rawValue}" is not a recognised genotype (${GENOTYPES.join(", ")})`,
      });
      continue;
    }
    facts.push({ field, value: normalized, loinc, rawValue });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, facts, subjectCardId };
}
