/**
 * Issue #1108: unit-safe medication doses using UCUM.
 *
 * Medication entries are free-text tags today (e.g. "Metformin 500mg"). This
 * module provides the restricted, clinically reviewed UCUM allowlist that new
 * writes must use, a parser that splits a free-text entry into
 * `{ name, amount, unit }`, and localized unambiguous unit labels for cards,
 * PDFs and passes.
 *
 * PENDING CLINICAL REVIEW: the allowlist below is the proposed set and must be
 * signed off by a clinician before it is enforced on writes.
 */

import { DEFAULT_UI_LOCALE, type UiLocale } from "@/lib/i18n/locales";

/** Clinically reviewed UCUM unit codes accepted for medication doses. */
export const UCUM_DOSE_UNITS = [
  "mg",
  "g",
  "mcg",
  "mL",
  "L",
  "mg/mL",
  "mcg/mL",
  "mg/g",
  "%",
  "[IU]",
  "mmol",
  "mEq",
  "mg/kg",
  "mcg/kg",
  "mg/m2",
  "mg/kg/d",
  "mg/d",
  "mcg/d",
  "mL/d",
  "puff",
  "tablet",
  "capsule",
  "drop",
] as const;

export type UcumDoseUnit = (typeof UCUM_DOSE_UNITS)[number];

const UCUM_UNIT_SET: ReadonlySet<string> = new Set(UCUM_DOSE_UNITS);

export function isUcumDoseUnit(value: string): value is UcumDoseUnit {
  return UCUM_UNIT_SET.has(value);
}

/**
 * Localized, unambiguous display labels per locale. The label always carries
 * the UCUM code in parentheses so a reader never has to guess whether "mcg"
 * means micrograms or milligrams.
 */
const UNIT_LABELS: Record<UcumDoseUnit, Record<UiLocale, string>> = {
  mg: { "en-NG": "mg", pcm: "mg", "ha-NG": "mg", "yo-NG": "mg", "ig-NG": "mg" },
  g: { "en-NG": "g", pcm: "g", "ha-NG": "g", "yo-NG": "g", "ig-NG": "g" },
  mcg: {
    "en-NG": "micrograms (mcg)",
    pcm: "micrograms (mcg)",
    "ha-NG": "micrograms (mcg)",
    "yo-NG": "micrograms (mcg)",
    "ig-NG": "micrograms (mcg)",
  },
  mL: { "en-NG": "mL", pcm: "mL", "ha-NG": "mL", "yo-NG": "mL", "ig-NG": "mL" },
  L: { "en-NG": "L", pcm: "L", "ha-NG": "L", "yo-NG": "L", "ig-NG": "L" },
  "mg/mL": {
    "en-NG": "mg/mL",
    pcm: "mg/mL",
    "ha-NG": "mg/mL",
    "yo-NG": "mg/mL",
    "ig-NG": "mg/mL",
  },
  "mcg/mL": {
    "en-NG": "micrograms/mL (mcg/mL)",
    pcm: "micrograms/mL (mcg/mL)",
    "ha-NG": "micrograms/mL (mcg/mL)",
    "yo-NG": "micrograms/mL (mcg/mL)",
    "ig-NG": "micrograms/mL (mcg/mL)",
  },
  "mg/g": {
    "en-NG": "mg/g",
    pcm: "mg/g",
    "ha-NG": "mg/g",
    "yo-NG": "mg/g",
    "ig-NG": "mg/g",
  },
  "%": { "en-NG": "%", pcm: "%", "ha-NG": "%", "yo-NG": "%", "ig-NG": "%" },
  "[IU]": {
    "en-NG": "international units (IU)",
    pcm: "international units (IU)",
    "ha-NG": "international units (IU)",
    "yo-NG": "international units (IU)",
    "ig-NG": "international units (IU)",
  },
  mmol: {
    "en-NG": "mmol",
    pcm: "mmol",
    "ha-NG": "mmol",
    "yo-NG": "mmol",
    "ig-NG": "mmol",
  },
  mEq: { "en-NG": "mEq", pcm: "mEq", "ha-NG": "mEq", "yo-NG": "mEq", "ig-NG": "mEq" },
  "mg/kg": {
    "en-NG": "mg/kg",
    pcm: "mg/kg",
    "ha-NG": "mg/kg",
    "yo-NG": "mg/kg",
    "ig-NG": "mg/kg",
  },
  "mcg/kg": {
    "en-NG": "micrograms/kg (mcg/kg)",
    pcm: "micrograms/kg (mcg/kg)",
    "ha-NG": "micrograms/kg (mcg/kg)",
    "yo-NG": "micrograms/kg (mcg/kg)",
    "ig-NG": "micrograms/kg (mcg/kg)",
  },
  "mg/m2": {
    "en-NG": "mg/m²",
    pcm: "mg/m²",
    "ha-NG": "mg/m²",
    "yo-NG": "mg/m²",
    "ig-NG": "mg/m²",
  },
  "mg/kg/d": {
    "en-NG": "mg/kg/day",
    pcm: "mg/kg/day",
    "ha-NG": "mg/kg/day",
    "yo-NG": "mg/kg/day",
    "ig-NG": "mg/kg/day",
  },
  "mg/d": {
    "en-NG": "mg/day",
    pcm: "mg/day",
    "ha-NG": "mg/day",
    "yo-NG": "mg/day",
    "ig-NG": "mg/day",
  },
  "mcg/d": {
    "en-NG": "micrograms/day (mcg/day)",
    pcm: "micrograms/day (mcg/day)",
    "ha-NG": "micrograms/day (mcg/day)",
    "yo-NG": "micrograms/day (mcg/day)",
    "ig-NG": "micrograms/day (mcg/day)",
  },
  "mL/d": {
    "en-NG": "mL/day",
    pcm: "mL/day",
    "ha-NG": "mL/day",
    "yo-NG": "mL/day",
    "ig-NG": "mL/day",
  },
  puff: {
    "en-NG": "puff",
    pcm: "puff",
    "ha-NG": "puff",
    "yo-NG": "puff",
    "ig-NG": "puff",
  },
  tablet: {
    "en-NG": "tablet",
    pcm: "tablet",
    "ha-NG": "tablet",
    "yo-NG": "tablet",
    "ig-NG": "tablet",
  },
  capsule: {
    "en-NG": "capsule",
    pcm: "capsule",
    "ha-NG": "capsule",
    "yo-NG": "capsule",
    "ig-NG": "capsule",
  },
  drop: {
    "en-NG": "drop",
    pcm: "drop",
    "ha-NG": "drop",
    "yo-NG": "drop",
    "ig-NG": "drop",
  },
};

/** Localized, unambiguous label for a UCUM dose unit. */
export function doseUnitLabel(unit: UcumDoseUnit, locale?: string | null): string {
  const resolved = (locale ?? DEFAULT_UI_LOCALE) as UiLocale;
  const table = UNIT_LABELS[unit];
  return table[resolved] ?? table[DEFAULT_UI_LOCALE];
}

/** A structured medication entry: name plus an optional UCUM dose. */
export type MedicationDose = {
  name: string;
  amount: number | null;
  unit: UcumDoseUnit | null;
  /** True when the source text carried a unit we could not map to UCUM. */
  ambiguous: boolean;
};

const DOSE_PATTERN = /^(.*?)\s*(\d+(?:\.\d+)?)\s*([A-Za-zµμ%][A-Za-z0-9/²^.]*)\s*$/;

/**
 * Parse a free-text medication tag into a structured dose. Entries without a
 * trailing dose are returned with `amount: null, unit: null`. A trailing unit
 * that is not on the allowlist is flagged `ambiguous` so the migration report
 * can list it for patient confirmation.
 */
export function parseMedicationDose(entry: string): MedicationDose {
  const text = entry.trim();
  const match = DOSE_PATTERN.exec(text);
  if (!match) {
    return { name: text, amount: null, unit: null, ambiguous: false };
  }
  const [, rawName, rawAmount, rawUnit] = match;
  const amount = Number(rawAmount);
  const unit = normalizeUnit(rawUnit);
  if (!unit) {
    return { name: text, amount: null, unit: null, ambiguous: true };
  }
  return { name: rawName.trim(), amount, unit, ambiguous: false };
}

/** Map common free-text spellings onto the UCUM allowlist. */
function normalizeUnit(raw: string): UcumDoseUnit | null {
  const cleaned = raw
    .replace(/µ/g, "u")
    .replace(/μ/g, "u")
    .replace(/^ug$/i, "mcg")
    .replace(/^mcg$/i, "mcg")
    .replace(/^mg$/i, "mg")
    .replace(/^g$/i, "g")
    .replace(/^ml$/i, "mL")
    .replace(/^l$/i, "L")
    .replace(/^iu$/i, "[IU]")
    .replace(/^u$/i, "[IU]");
  return isUcumDoseUnit(cleaned) ? cleaned : null;
}

/** Render a structured dose with a localized, unambiguous unit label. */
export function formatMedicationDose(
  dose: MedicationDose,
  locale?: string | null,
): string {
  if (dose.amount === null || dose.unit === null) return dose.name;
  return `${dose.name} ${dose.amount} ${doseUnitLabel(dose.unit, locale)}`.trim();
}

/**
 * Format a list of stored medication entries for display. Accepts both the
 * legacy free-text strings and structured `{name, amount, unit}` objects.
 */
export function formatMedications(
  entries: readonly unknown[] | null,
  locale?: string | null,
): string[] | null {
  if (entries === null) return null;
  return entries.map((entry) => {
    if (typeof entry === "string") {
      return formatMedicationDose(parseMedicationDose(entry), locale);
    }
    if (typeof entry === "object" && entry !== null) {
      const record = entry as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : "";
      const amount = typeof record.amount === "number" ? record.amount : null;
      const unit =
        typeof record.unit === "string" && isUcumDoseUnit(record.unit)
          ? record.unit
          : null;
      return formatMedicationDose({ name, amount, unit, ambiguous: false }, locale);
    }
    return String(entry);
  });
}

/** Result of migrating a list of free-text medication entries. */
export type MedicationMigrationReport = {
  migrated: MedicationDose[];
  /** Entries whose unit could not be mapped to UCUM; need patient confirmation. */
  ambiguous: string[];
};

/**
 * Migrate legacy free-text medication entries to structured UCUM doses and
 * report the ambiguous records for patient confirmation.
 */
export function migrateMedicationEntries(
  entries: readonly string[],
): MedicationMigrationReport {
  const migrated: MedicationDose[] = [];
  const ambiguous: string[] = [];
  for (const entry of entries) {
    const parsed = parseMedicationDose(entry);
    migrated.push(parsed);
    if (parsed.ambiguous) ambiguous.push(entry);
  }
  return { migrated, ambiguous };
}
