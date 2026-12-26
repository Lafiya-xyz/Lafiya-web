/**
 * Approximate dates of birth (issue #1110).
 *
 * Patients in low-resource settings often know only their birth year or an
 * estimated age. Storing a fabricated 1 January date makes every age-dependent
 * clinical rule silently wrong, so we carry an explicit precision alongside
 * the date and derive conservative age bounds when precision is low.
 *
 * Precision levels:
 *  - "day"       — exact calendar date (YYYY-MM-DD)
 *  - "month"     — year and month known, day unknown (stored as YYYY-MM-01)
 *  - "year"      — year known only (stored as YYYY-01-01)
 *  - "estimated" — only an estimated age in years is known; `estimatedAt`
 *                  records the date the estimate was made (stored as
 *                  YYYY-01-01 of the implied birth year)
 */

export type DobPrecision = "day" | "month" | "year" | "estimated";

export const DOB_PRECISIONS: readonly DobPrecision[] = [
  "day",
  "month",
  "year",
  "estimated",
];

export interface DobInput {
  /** ISO date (YYYY-MM-DD) or null when unknown. */
  dateOfBirth: string | null;
  precision: DobPrecision;
  /** ISO date the estimate was recorded; required for "estimated". */
  estimatedAt?: string | null;
}

export interface AgeBounds {
  /** Youngest the patient can be, in completed years. */
  min: number;
  /** Oldest the patient can be, in completed years. */
  max: number;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseIsoDate(value: string): { y: number; m: number; d: number } | null {
  const match = ISO_DATE.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m, d };
}

/** True when the stored date is a placeholder rather than a real birthday. */
export function isPlaceholderDate(dob: DobInput): boolean {
  if (dob.precision === "day") return false;
  if (!dob.dateOfBirth) return false;
  const parsed = parseIsoDate(dob.dateOfBirth);
  if (!parsed) return false;
  if (dob.precision === "year" || dob.precision === "estimated") {
    return parsed.m === 1 && parsed.d === 1;
  }
  return parsed.d === 1;
}

/**
 * Flags legacy rows that carry a 1 January date with no recorded precision.
 * These are surfaced for confirmation and never rewritten automatically.
 */
export function needsPrecisionConfirmation(
  dateOfBirth: string | null,
  precision: DobPrecision | null | undefined,
): boolean {
  if (!dateOfBirth) return false;
  if (precision && precision !== "day") return false;
  const parsed = parseIsoDate(dateOfBirth);
  if (!parsed) return false;
  return parsed.m === 1 && parsed.d === 1;
}

/**
 * Conservative age bounds for a date of birth at a given precision.
 *
 * Low precision widens the interval instead of guessing: a year-only birth
 * date spans the whole year, and an estimated age spans the full year the
 * estimate could be off by. Callers must use `min` for "is this patient an
 * adult / eligible for an adult dose" checks and `max` for paediatric limits.
 */
export function ageBounds(
  dob: DobInput,
  now: Date = new Date(),
): AgeBounds | null {
  if (dob.precision === "estimated") {
    if (!dob.dateOfBirth && !dob.estimatedAt) return null;
    const anchor = dob.estimatedAt ?? dob.dateOfBirth;
    if (!anchor) return null;
    const parsedAnchor = parseIsoDate(anchor);
    if (!parsedAnchor) return null;
    const estimatedAge = dob.dateOfBirth
      ? Math.max(0, parsedAnchor.y - (parseIsoDate(dob.dateOfBirth)?.y ?? parsedAnchor.y))
      : 0;
    const nowYear = now.getUTCFullYear();
    const elapsed = Math.max(0, nowYear - parsedAnchor.y);
    const age = estimatedAge + elapsed;
    return { min: Math.max(0, age - 1), max: age + 1 };
  }

  if (!dob.dateOfBirth) return null;
  const parsed = parseIsoDate(dob.dateOfBirth);
  if (!parsed) return null;

  const nowYear = now.getUTCFullYear();
  const nowMonth = now.getUTCMonth() + 1;
  const nowDay = now.getUTCDate();

  const completed = (y: number, m: number, d: number): number => {
    let age = nowYear - y;
    if (nowMonth < m || (nowMonth === m && nowDay < d)) age -= 1;
    return Math.max(0, age);
  };

  if (dob.precision === "day") {
    const age = completed(parsed.y, parsed.m, parsed.d);
    return { min: age, max: age };
  }

  if (dob.precision === "month") {
    // Day unknown: youngest if born on the last day of the month, oldest if
    // born on the first.
    const lastDay = new Date(Date.UTC(parsed.y, parsed.m, 0)).getUTCDate();
    return {
      min: completed(parsed.y, parsed.m, lastDay),
      max: completed(parsed.y, parsed.m, 1),
    };
  }

  // Year only: youngest if born 31 December, oldest if born 1 January.
  return {
    min: completed(parsed.y, 12, 31),
    max: completed(parsed.y, 1, 1),
  };
}

/** Single conservative age for display: the lower bound, never fabricated. */
export function conservativeAge(
  dob: DobInput,
  now: Date = new Date(),
): number | null {
  const bounds = ageBounds(dob, now);
  return bounds ? bounds.min : null;
}

/**
 * FHIR R4 `Patient.birthDate` only allows a full date, a year-month, or a
 * year. Partial precision maps onto those forms; an estimated age has no
 * valid FHIR representation and is omitted rather than fabricated.
 */
export function toFhirBirthDate(dob: DobInput): string | undefined {
  if (!dob.dateOfBirth) return undefined;
  const parsed = parseIsoDate(dob.dateOfBirth);
  if (!parsed) return undefined;
  const year = String(parsed.y).padStart(4, "0");
  const month = String(parsed.m).padStart(2, "0");
  const day = String(parsed.d).padStart(2, "0");
  switch (dob.precision) {
    case "day":
      return `${year}-${month}-${day}`;
    case "month":
      return `${year}-${month}`;
    case "year":
      return year;
    case "estimated":
      return undefined;
  }
}

/** Validates a FHIR `birthDate` string against the R4 partial-date grammar. */
export function isValidFhirBirthDate(value: string): boolean {
  if (/^\d{4}$/.test(value)) return true;
  if (/^\d{4}-\d{2}$/.test(value)) {
    const [, m] = value.split("-").map(Number);
    return m >= 1 && m <= 12;
  }
  return parseIsoDate(value) !== null;
}

/** Human-readable label that never implies a fabricated exact date. */
export function formatDobForDisplay(dob: DobInput): string | null {
  if (!dob.dateOfBirth) return null;
  const parsed = parseIsoDate(dob.dateOfBirth);
  if (!parsed) return null;
  const year = String(parsed.y).padStart(4, "0");
  const month = String(parsed.m).padStart(2, "0");
  const day = String(parsed.d).padStart(2, "0");
  switch (dob.precision) {
    case "day":
      return `${year}-${month}-${day}`;
    case "month":
      return `${year}-${month}`;
    case "year":
      return year;
    case "estimated":
      return `c. ${year}`;
  }
}
