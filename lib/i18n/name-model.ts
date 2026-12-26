/**
 * Issue #1109: culturally neutral name model.
 *
 * The app previously assumed a name splits into "first" and "last" parts.
 * That breaks single-name people ("Cher", "Ọlá"), mononyms, and names whose
 * order or structure differs from the Western given/family convention.
 *
 * The model here is:
 *   - `fullName` — the display name exactly as the person writes it. Always
 *     present, never reordered, never split for display.
 *   - `preferredName` — optional responder-preferred name (what a clinician
 *     should call them), e.g. a short form or a chosen name.
 *   - `parts` — optional structured parts, only when the person (or an
 *     importer) supplies them. Each part carries a `type` so a name with no
 *     family name, or with several given names, round-trips losslessly.
 *   - `script` / `locale` — BCP 47 language tag and ISO 15924 script code so
 *     tone marks and non-Latin scripts are preserved and rendered correctly.
 *
 * Nothing in this module ever derives a "first" or "last" name from
 * `fullName`: splitting is lossy and is exactly the assumption being removed.
 */

/** FHIR HumanName part types we accept, plus a neutral fallback. */
export const NAME_PART_TYPES = [
  "given",
  "family",
  "middle",
  "prefix",
  "suffix",
  "nickname",
] as const;

export type NamePartType = (typeof NAME_PART_TYPES)[number];

export type NamePart = {
  type: NamePartType;
  value: string;
};

export type PersonName = {
  /** Display name as written by the person. Required, never reordered. */
  fullName: string;
  /** Optional name the person prefers to be addressed by. */
  preferredName?: string | null;
  /** Optional structured parts; absent when the person did not supply them. */
  parts?: NamePart[] | null;
  /** BCP 47 language tag, e.g. "yo-NG", "ig-NG", "en-NG". */
  locale?: string | null;
  /** ISO 15924 script code, e.g. "Latn", "Arab", "Cyrl". */
  script?: string | null;
};

const MAX_NAME_LENGTH = 200;
const MAX_PARTS = 8;

/** Collapse runs of whitespace and trim, preserving internal spacing. */
export function normalizeNameText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * True when a string is a plausible BCP 47 language tag. Deliberately
 * permissive: we only need to reject obvious junk, not police the registry.
 */
export function isLocaleTag(value: string): boolean {
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value);
}

/** True when a string is a plausible ISO 15924 script code (four letters). */
export function isScriptCode(value: string): boolean {
  return /^[A-Za-z]{4}$/.test(value);
}

/**
 * Build a `PersonName` from loose input, dropping empty parts and rejecting
 * values that cannot be represented. Returns null when there is no usable
 * full name — callers surface that as a validation error rather than
 * inventing a placeholder.
 */
export function toPersonName(input: {
  fullName?: string | null;
  preferredName?: string | null;
  parts?: readonly { type?: string | null; value?: string | null }[] | null;
  locale?: string | null;
  script?: string | null;
}): PersonName | null {
  const fullName = normalizeNameText(input.fullName ?? "");
  if (fullName === "" || fullName.length > MAX_NAME_LENGTH) return null;

  const preferredRaw = normalizeNameText(input.preferredName ?? "");
  const preferredName =
    preferredRaw !== "" && preferredRaw.length <= MAX_NAME_LENGTH
      ? preferredRaw
      : null;

  const parts: NamePart[] = [];
  for (const part of input.parts ?? []) {
    const value = normalizeNameText(part.value ?? "");
    const type = (part.type ?? "") as NamePartType;
    if (value === "" || value.length > MAX_NAME_LENGTH) continue;
    if (!NAME_PART_TYPES.includes(type)) continue;
    parts.push({ type, value });
    if (parts.length >= MAX_PARTS) break;
  }

  const localeRaw = (input.locale ?? "").trim();
  const locale = localeRaw !== "" && isLocaleTag(localeRaw) ? localeRaw : null;

  const scriptRaw = (input.script ?? "").trim();
  const script =
    scriptRaw !== "" && isScriptCode(scriptRaw)
      ? scriptRaw[0].toUpperCase() + scriptRaw.slice(1).toLowerCase()
      : null;

  return {
    fullName,
    preferredName,
    parts: parts.length > 0 ? parts : null,
    locale,
    script,
  };
}

/**
 * The name to show in a UI or on an emergency card. Always the full name as
 * written; the preferred name is offered separately, never substituted.
 */
export function displayName(name: PersonName): string {
  return name.fullName;
}

/**
 * The name a responder should use when addressing the person: the preferred
 * name when supplied, otherwise the full name.
 */
export function responderName(name: PersonName): string {
  return name.preferredName ?? name.fullName;
}

/**
 * Every spelling of the name that should be considered when matching, in
 * priority order: full name, preferred name, then each structured part.
 * Used by duplicate detection so a person recorded as "Ọlá Adébáyọ̀" and
 * "Ola Adebayo" still collides, and a mononym still matches itself.
 */
export function nameVariants(name: PersonName): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | null | undefined) => {
    const normalized = normalizeNameText(value ?? "");
    if (normalized === "" || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };

  push(name.fullName);
  push(name.preferredName);
  for (const part of name.parts ?? []) push(part.value);
  return out;
}

/**
 * FHIR R4 `HumanName` for this person.
 *
 * `text` always carries the full name verbatim so a consumer that ignores
 * structured parts still renders the name correctly. `family`/`given` are
 * emitted only when the person actually supplied structured parts — we never
 * guess them from `fullName`.
 */
export function toFhirHumanName(name: PersonName): {
  use: "official";
  text: string;
  family?: string;
  given?: string[];
  prefix?: string[];
  suffix?: string[];
  period?: never;
} {
  const humanName: {
    use: "official";
    text: string;
    family?: string;
    given?: string[];
    prefix?: string[];
    suffix?: string[];
  } = { use: "official", text: name.fullName };

  const parts = name.parts ?? [];
  const family = parts
    .filter((part) => part.type === "family")
    .map((part) => part.value);
  const given = parts
    .filter((part) => part.type === "given" || part.type === "middle")
    .map((part) => part.value);
  const prefix = parts
    .filter((part) => part.type === "prefix")
    .map((part) => part.value);
  const suffix = parts
    .filter((part) => part.type === "suffix")
    .map((part) => part.value);

  if (family.length > 0) humanName.family = family.join(" ");
  if (given.length > 0) humanName.given = given;
  if (prefix.length > 0) humanName.prefix = prefix;
  if (suffix.length > 0) humanName.suffix = suffix;

  return humanName;
}
