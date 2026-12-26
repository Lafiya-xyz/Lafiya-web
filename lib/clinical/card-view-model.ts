/**
 * CardViewModel v1 — the single intermediate representation of the emergency
 * card (see contracts/card-view-model-v1.schema.json).
 *
 * Projections produce the emergency envelope; `toCardViewModel` turns it into
 * this model; every renderer consumes only the model. Field order, prominence
 * and high-risk allergy rules are decided here and nowhere else.
 *
 * This module is pure: no I/O, no clock, no PHI reads. It only sees the
 * envelope it is handed, which must already be limited to
 * EMERGENCY_FIELD_ALLOWLIST (lib/emergency/capability.ts).
 */

export const CARD_VIEW_MODEL_CONTRACT = "lafiya.card-view-model" as const;
export const CARD_VIEW_MODEL_VERSION = 1 as const;

/** Fixed section order. Renderers print sections in this order. */
export const CARD_VIEW_SECTION_IDS = [
  "allergies",
  "medications",
  "chronic_conditions",
  "blood_group",
  "genotype",
  "emergency_contacts",
  "language",
] as const;

export type CardViewSectionId = (typeof CARD_VIEW_SECTION_IDS)[number];

export const CARD_VERIFICATION_STATES = [
  "unverified",
  "submitted",
  "confirming",
  "verified",
  "expired",
  "revoked",
  "superseded",
  "conflicted",
  "unavailable",
] as const;

export type CardVerificationState = (typeof CARD_VERIFICATION_STATES)[number];

export type CardDisclosure = "disclosed" | "withheld" | "pin_required";

export type CardViewLocale = "en";

export interface CardViewSection {
  id: CardViewSectionId;
  heading: string;
  prominence: "critical" | "standard";
  severity: "high" | "normal";
  disclosure: CardDisclosure;
  items: string[];
  notice: string | null;
}

export interface CardViewModelV1 {
  contract: typeof CARD_VIEW_MODEL_CONTRACT;
  version: typeof CARD_VIEW_MODEL_VERSION;
  locale: CardViewLocale;
  identity: { name: string | null; ageYears: number | null; line: string };
  freshness: {
    recordUpdatedAt: string | null;
    authorizationExpiresAt: string | null;
  };
  verification: { state: CardVerificationState };
  sections: CardViewSection[];
}

export type AllergyInput =
  | string
  | {
      substance_text: string;
      criticality?: "low" | "high" | "unable-to-assess" | null;
    };

/**
 * The emergency envelope a projection hands over. Structural so the emergency
 * card row and the printable card both fit without an adapter.
 */
export interface CardViewEnvelope {
  name: string | null;
  age: number | null;
  blood_group: string | null;
  genotype: string | null;
  allergies: readonly AllergyInput[] | null;
  medications: readonly string[] | null;
  chronic_conditions: readonly string[] | null;
  emergency_contacts:
    | readonly { name: string; phone: string; relationship: string }[]
    | null;
  language: string | null;
  disclosure_states?: Readonly<Record<string, string>>;
  trust_state?: string | null;
  record_updated_at?: string | null;
  authorization_expires_at?: string | null;
}

export interface CardViewPolicy {
  locale: CardViewLocale;
}

/** Localized strings. Only `en` exists today; add a locale here, not in renderers. */
const STRINGS = {
  en: {
    nameWithheld: "Name withheld",
    ageYears: (years: number) => ` - ${years} years old`,
    withheld: "Withheld by patient",
    pinRequired: "Requires the card PIN",
    noneRecorded: "None recorded",
    notSpecified: "Not specified",
    headings: {
      allergies: "Allergies",
      medications: "Current medications",
      chronic_conditions: "Chronic conditions / implants",
      blood_group: "Blood group",
      genotype: "Genotype",
      emergency_contacts: "Emergency contacts",
      language: "Language spoken",
    } satisfies Record<CardViewSectionId, string>,
  },
} as const;

/** Sort rank for allergies: life-threatening entries surface first. */
const CRITICALITY_RANK = { high: 0, "unable-to-assess": 1, low: 2 } as const;

/** Sections drawn with emphasis. Single source for the "boxed" rule. */
const CRITICAL_SECTIONS: ReadonlySet<CardViewSectionId> = new Set([
  "allergies",
  "medications",
  "chronic_conditions",
  "blood_group",
  "genotype",
]);

function scalar(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function textList(values: readonly unknown[] | null | undefined): string[] {
  return (values ?? [])
    .map(scalar)
    .filter((v): v is string => v !== null);
}

function declaredDisclosure(
  states: CardViewEnvelope["disclosure_states"],
  id: CardViewSectionId,
): CardDisclosure | null {
  const declared = states?.[id];
  return declared === "withheld" || declared === "pin_required"
    ? declared
    : null;
}

function buildSection(
  id: CardViewSectionId,
  present: boolean,
  states: CardViewEnvelope["disclosure_states"],
  items: string[],
  emptyNotice: string,
  severity: CardViewSection["severity"] = "normal",
): CardViewSection {
  const declared = declaredDisclosure(states, id);
  const disclosure: CardDisclosure =
    declared ?? (present ? "disclosed" : "withheld");
  const strings = STRINGS.en;

  let shown: string[] = items;
  let notice: string | null = null;
  if (disclosure === "withheld") {
    shown = [];
    notice = strings.withheld;
  } else if (disclosure === "pin_required") {
    shown = [];
    notice = strings.pinRequired;
  } else if (items.length === 0) {
    notice = emptyNotice;
  }

  return {
    id,
    heading: strings.headings[id],
    prominence: CRITICAL_SECTIONS.has(id) ? "critical" : "standard",
    severity,
    disclosure,
    items: shown,
    notice,
  };
}

function normaliseAllergies(
  values: readonly AllergyInput[],
): { text: string; rank: number; index: number }[] {
  const entries: { text: string; rank: number; index: number }[] = [];
  values.forEach((value, index) => {
    const text = scalar(typeof value === "string" ? value : value.substance_text);
    if (text === null) return;
    const criticality =
      typeof value === "string" ? undefined : value.criticality;
    const rank =
      criticality && criticality in CRITICALITY_RANK
        ? CRITICALITY_RANK[criticality]
        : CRITICALITY_RANK["unable-to-assess"];
    entries.push({ text, rank, index });
  });
  return entries.sort((a, b) => a.rank - b.rank || a.index - b.index);
}

/**
 * Projects an emergency envelope into CardViewModel v1. Pure and total: a
 * missing or blank value becomes a withheld/not-specified section rather than
 * an error, so a responder never sees a silently dropped field.
 */
export function toCardViewModel(
  envelope: CardViewEnvelope,
  policy: CardViewPolicy,
): CardViewModelV1 {
  const states = envelope.disclosure_states;
  const name = scalar(envelope.name);
  const ageYears =
    Number.isInteger(envelope.age) && envelope.age! >= 0 && envelope.age! <= 150
      ? envelope.age!
      : null;
  const strings = STRINGS[policy.locale];

  const allergyValues = envelope.allergies ?? null;
  const allergies = allergyValues ? normaliseAllergies(allergyValues) : [];
  const allergySeverity = allergies.some((a) => a.rank === 0) ? "high" : "normal";

  const trust = envelope.trust_state ?? "unverified";
  const verificationState: CardVerificationState = (
    CARD_VERIFICATION_STATES as readonly string[]
  ).includes(trust)
    ? (trust as CardVerificationState)
    : "unavailable";

  const bloodGroup = scalar(envelope.blood_group);
  const genotype = scalar(envelope.genotype);
  const language = scalar(envelope.language);
  const contacts = envelope.emergency_contacts ?? null;

  return {
    contract: CARD_VIEW_MODEL_CONTRACT,
    version: CARD_VIEW_MODEL_VERSION,
    locale: policy.locale,
    identity: {
      name,
      ageYears,
      line: `${name ?? strings.nameWithheld}${ageYears !== null ? strings.ageYears(ageYears) : ""}`,
    },
    freshness: {
      recordUpdatedAt: envelope.record_updated_at ?? null,
      authorizationExpiresAt: envelope.authorization_expires_at ?? null,
    },
    verification: { state: verificationState },
    sections: [
      buildSection(
        "allergies",
        allergyValues !== null,
        states,
        allergies.map((a) => a.text),
        strings.noneRecorded,
        allergySeverity,
      ),
      buildSection(
        "medications",
        envelope.medications != null,
        states,
        textList(envelope.medications),
        strings.noneRecorded,
      ),
      buildSection(
        "chronic_conditions",
        envelope.chronic_conditions != null,
        states,
        textList(envelope.chronic_conditions),
        strings.noneRecorded,
      ),
      buildSection(
        "blood_group",
        bloodGroup !== null,
        states,
        bloodGroup ? [bloodGroup] : [],
        strings.noneRecorded,
      ),
      buildSection(
        "genotype",
        genotype !== null,
        states,
        genotype ? [genotype] : [],
        strings.noneRecorded,
      ),
      buildSection(
        "emergency_contacts",
        contacts !== null,
        states,
        (contacts ?? []).map(
          (c) => `${c.name} (${c.relationship}): ${c.phone}`,
        ),
        strings.noneRecorded,
      ),
      // Language is never "withheld" by absence; an empty value reads as "not specified".
      buildSection(
        "language",
        true,
        states,
        language ? [language] : [],
        strings.notSpecified,
      ),
    ],
  };
}

/**
 * Runtime guard for a cached (possibly older) CardViewModel v1, e.g. one read
 * back from the offline cache. Checks the closed structure the renderers rely
 * on; it does not accept any other contract or version.
 */
export function isCardViewModelV1(value: unknown): value is CardViewModelV1 {
  if (typeof value !== "object" || value === null) return false;
  const vm = value as Record<string, unknown>;
  if (vm.contract !== CARD_VIEW_MODEL_CONTRACT) return false;
  if (vm.version !== CARD_VIEW_MODEL_VERSION) return false;
  if (vm.locale !== "en") return false;

  const identity = vm.identity as Record<string, unknown> | undefined;
  if (
    !identity ||
    !(identity.name === null || typeof identity.name === "string") ||
    !(identity.ageYears === null || Number.isInteger(identity.ageYears)) ||
    typeof identity.line !== "string"
  ) {
    return false;
  }

  const freshness = vm.freshness as Record<string, unknown> | undefined;
  if (
    !freshness ||
    !isNullableString(freshness.recordUpdatedAt) ||
    !isNullableString(freshness.authorizationExpiresAt)
  ) {
    return false;
  }

  const verification = vm.verification as Record<string, unknown> | undefined;
  if (
    !verification ||
    !(CARD_VERIFICATION_STATES as readonly unknown[]).includes(verification.state)
  ) {
    return false;
  }

  if (!Array.isArray(vm.sections)) return false;
  if (vm.sections.length !== CARD_VIEW_SECTION_IDS.length) return false;
  return vm.sections.every((raw, i) => isSection(raw, CARD_VIEW_SECTION_IDS[i]));
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isSection(raw: unknown, expectedId: CardViewSectionId): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const s = raw as Record<string, unknown>;
  return (
    s.id === expectedId &&
    typeof s.heading === "string" &&
    (s.prominence === "critical" || s.prominence === "standard") &&
    (s.severity === "high" || s.severity === "normal") &&
    (s.disclosure === "disclosed" ||
      s.disclosure === "withheld" ||
      s.disclosure === "pin_required") &&
    Array.isArray(s.items) &&
    s.items.every((item) => typeof item === "string") &&
    isNullableString(s.notice)
  );
}
