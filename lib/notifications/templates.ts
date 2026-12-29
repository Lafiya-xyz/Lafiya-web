/**
 * Localized notification template registry (issue #625).
 *
 * Templates are typed ICU-style messages with named `{variable}` placeholders.
 * A PHI lint is enforced at render time: any variable key in the PHI_BLOCKLIST
 * is rejected before the message is passed to a provider.
 *
 * ## Adding a template
 * 1. Add an entry to TEMPLATES for all four locales (en, ha, ig, yo).
 * 2. Ensure no variable key from PHI_BLOCKLIST appears in any template string.
 * 3. Export a `TemplateId` union member.
 *
 * ## Locale fallback
 * If a requested locale is absent for a template, `en` is used as the fallback.
 */

import { DomainError } from "@/lib/errors/domain-error";

import type { RenderedMessage, SupportedLocale } from "./types";

// ─── PHI lint ───────────────────────────────────────────────────────────────

/**
 * Variable keys that must never appear in notification payloads sent to
 * third-party providers.  Checked at render time; an error is thrown if any
 * of these appear in `vars`.
 */
const PHI_BLOCKLIST = new Set([
  "name",
  "date_of_birth",
  "dob",
  "blood_group",
  "genotype",
  "allergies",
  "medications",
  "chronic_conditions",
  "emergency_contacts",
  "photo_url",
  "language",
  "age",
  "phone",
  "email",
  "card_id",
  "capability",
  "token",
  "commitment",
  "user_id",
]);

function assertNoPhi(vars: Record<string, string>): void {
  for (const key of Object.keys(vars)) {
    if (PHI_BLOCKLIST.has(key.toLowerCase())) {
      // Only the field name is recorded: it is a fixed key, never a value.
      throw new DomainError("NOTIFICATION_PHI_FIELD_BLOCKED", {
        details: { field: key },
      });
    }
  }
}

// ─── Template definitions ───────────────────────────────────────────────────

type LocaleMap = Partial<Record<SupportedLocale, RenderedMessage>>;
export type TemplateMap = Record<string, LocaleMap>;

/**
 * Notification templates keyed by template ID then locale.
 *
 * Only non-PHI, non-sensitive variables are permitted in template strings.
 * Variables are interpolated with {variable_name} syntax.
 */
const TEMPLATES: TemplateMap = {
  /**
   * Sent when a security event (sign-in from new device) is detected.
   * Variables: {device_type}, {timestamp_utc}
   */
  "security.new_signin": {
    en: {
      subject: "New sign-in to your Lafiya account",
      body: "A new sign-in was detected on {device_type} at {timestamp_utc} UTC. If this was not you, please secure your account immediately.",
    },
    ha: {
      subject: "An shiga sabon Lafiya account naka",
      body: "An gano shiga sabon {device_type} a {timestamp_utc} UTC. Idan ba kai ba, da fatan a tsare asusun ka nan take.",
    },
    ig: {
      subject: "Ọbịbịa ọhụrụ n'akanti Lafiya gị",
      body: "Achọpụtara ọbịbịa ọhụrụ na {device_type} na {timestamp_utc} UTC. Ọ bụrụ na ị nweghị ihe ọ bụla, biko chebe akanti gị ozugbo.",
    },
    yo: {
      subject: "Ìwọlé tuntun sí àkántì Lafiya rẹ",
      body: "A ṣàwárí ìwọlé tuntun lórí {device_type} ní {timestamp_utc} UTC. Tí ó kò bá jẹ́ ìwọ, jọ̀wọ́ dáàbò bo àkántì rẹ lẹ́sẹ̀kẹsẹ̀.",
    },
    pcm: {
      subject: "New sign-in to your Lafiya account",
      body: "We see one new sign-in from {device_type} at {timestamp_utc} UTC. If na not you, abeg protect your account sharp sharp.",
    },
  },

  /**
   * Sent to emergency contacts when a card is accessed.
   * Variables: {access_time_utc}
   * Note: the contact's name is never included to avoid transmitting PHI.
   */
  "emergency.card_accessed": {
    en: {
      body: "A Lafiya emergency card was accessed at {access_time_utc} UTC. No medical data was sent to us.",
    },
    ha: {
      body: "An duba katin gaggawa na Lafiya a {access_time_utc} UTC. Ba a aika mana da bayanan lafiya ba.",
    },
    ig: {
      body: "Enyere ahụike Lafiya ihe oge mberede na {access_time_utc} UTC. Ezigharịghị anyị data ahụike ọ bụla.",
    },
    yo: {
      body: "Káàdì pàjáwìrì Lafiya kan ni wọ́n wọlé rẹ ni {access_time_utc} UTC. A kò firanṣẹ data ìlera kankan sí wa.",
    },
    pcm: {
      body: "Somebody open one Lafiya emergency card at {access_time_utc} UTC. We no send any medical data to us.",
    },
  },

  /**
   * Sent when a CHW completes a verification.
   * Variables: {completed_at_utc}
   */
  "chw.verification_complete": {
    en: {
      subject: "Your Lafiya record has been verified",
      body: "A community health worker completed verification of your record at {completed_at_utc} UTC.",
    },
    ha: {
      subject: "An tabbatar da rikodin Lafiya naka",
      body: "Ma'aikacin lafiya na al'umma ya tabbatar da rikodinku a {completed_at_utc} UTC.",
    },
    ig: {
      subject: "Ejiri ndekọ Lafiya gị gosipụta",
      body: "Onye ọrụ ahụike obodo mezụrụ nkwado nke ndekọ gị na {completed_at_utc} UTC.",
    },
    yo: {
      subject: "Wọ́n ti fọwọ́ sí àkọsílẹ̀ Lafiya rẹ",
      body: "Òṣìṣẹ́ ìlera àwùjọ parí ìfọwọ́sí àkọsílẹ̀ rẹ ní {completed_at_utc} UTC.",
    },
  },

  /**
   * Sent when a reattestation request requires attention.
   * Variables: {requested_at_utc}
   */
  "chw.reattestation_requested": {
    en: {
      subject: "Verification request received",
      body: "A request to verify a Lafiya record was received at {requested_at_utc} UTC and is awaiting review.",
    },
    ha: {
      subject: "An karbi bukata don tabbatarwa",
      body: "An karbi bukata don tabbatar da rikodin Lafiya a {requested_at_utc} UTC kuma yana jiran dubawa.",
    },
    ig: {
      subject: "Nnọchite anya maka nkwado natara",
      body: "A natara arịọ iji gosipụta ndekọ Lafiya na {requested_at_utc} UTC ma ọ na-atọ ule.",
    },
    yo: {
      subject: "Gba ìbéèrè fọwọ́ sí",
      body: "A gba ìbéèrè lati fọwọ́ sí àkọsílẹ̀ Lafiya ní {requested_at_utc} UTC, ó sì ń dúró fún àgbeyẹwò.",
    },
  },

  /**
   * Sent to a patient after a CHW visit is verified (issue #915).
   * Variables: {chw_ref} (opaque CHW reference, never a name).
   */
  "chw.visit_feedback_request": {
    en: {
      body: "Lafiya: did a community health worker visit you today? Reply YES or NO. Reply STOP to opt out.",
    },
    ha: {
      body: "Lafiya: ma'aikacin lafiya na al'umma ya ziyarce ka yau? Amsa EH ko A'A. Amsa STOP don fita.",
    },
    ig: {
      body: "Lafiya: onye ọrụ ahụike obodo bịara gị taa? Zaa EE ma ọ bụ MBÀ. Zaa STOP iji pụọ.",
    },
    yo: {
      body: "Lafiya: oṣiṣẹ ìlera àdúgbò ṣèbẹ̀wò sí ọ lónìí? Dáhùn BẸ́Ẹ̀NI tàbí RÁRÁ. Dáhùn STOP láti jáde.",
    },
  },

  /**
   * Sent when a payout settles (issue #1064).
   * Variables: {amount_usdc}, {amount_ngn}, {fx_timestamp_utc}, {period},
   * {short_link}. Never includes the CHW's name or phone number.
   */
  "payout.settled": {
    en: {
      body: "Lafiya payout settled: {amount_usdc} USDC (~NGN {amount_ngn} at {fx_timestamp_utc} UTC) for {period}. Verify: {short_link}",
    },
    ha: {
      body: "An biya kuɗin Lafiya: {amount_usdc} USDC (~NGN {amount_ngn} a {fx_timestamp_utc} UTC) na {period}. Tabbatar: {short_link}",
    },
    ig: {
      body: "Ekwuola ụgwọ Lafiya: {amount_usdc} USDC (~NGN {amount_ngn} na {fx_timestamp_utc} UTC) maka {period}. Nyochaa: {short_link}",
    },
    yo: {
      body: "A ti san owó Lafiya: {amount_usdc} USDC (~NGN {amount_ngn} ní {fx_timestamp_utc} UTC) fún {period}. Ṣàyẹ̀wò: {short_link}",
    },
  },

  /**
   * Sent to a CHW when a payout batch is scheduled, telling them when to
   * expect funds in their account (issue #1063).
   * Variables: {expected_date} (business-day date, e.g. "Mon, 3 Feb 2025"),
   *   {amount} (formatted payout amount), {currency}.
   */
  "payout.expected_arrival": {
    en: {
      subject: "Your payout is on the way",
      body: "Lafiya: your payout of {amount} {currency} is scheduled. Expected in your account by {expected_date}. No action needed.",
    },
    ha: {
      subject: "Biyan kuɗinka yana zuwa",
      body: "Lafiya: an tsara biyan kuɗinka na {amount} {currency}. Ana sa ran shi a asusunka zuwa {expected_date}. Babu abin da za ka yi.",
    },
    ig: {
      subject: "Ịkwụ ụgwọ gị na-abịa",
      body: "Lafiya: e mere ndokwa maka ịkwụ ụgwọ gị nke {amount} {currency}. A na-atụ anya ya n'akanti gị tupu {expected_date}. Ọ dịghị ihe ị ga-eme.",
    },
    yo: {
      subject: "Ìsanwó rẹ ń bọ̀",
      body: "Lafiya: a ti ṣètò ìsanwó rẹ tí ó jẹ́ {amount} {currency}. A ń retí rẹ̀ nínú àkántì rẹ ní {expected_date}. Kò sí ohun tí o ní láti ṣe.",
    },
    pcm: {
      subject: "Your payout dey come",
      body: "Lafiya: we don schedule your payout of {amount} {currency}. You go see am for your account by {expected_date}. Nothing you need do.",
    },
  },
};

export type TemplateId = keyof typeof TEMPLATES;

/** All registered template IDs (used by startup routing validation, #805). */
export const TEMPLATE_IDS = Object.keys(TEMPLATES) as TemplateId[];

/** All locales the registry is expected to cover (issue #955). */
export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ["en", "ha", "ig", "yo"];

/**
 * Raw (uninterpolated) template definitions, keyed by template ID then locale.
 * Read-only view used by the golden snapshot / segment-budget tests (#955).
 */
export function getTemplateDefinitions(): Readonly<TemplateMap> {
  return TEMPLATES;
}

/**
 * Variable names referenced by a template string (`{variable}` placeholders).
 */
export function templateVariables(message: RenderedMessage): string[] {
  const keys = new Set<string>();
  for (const text of [message.subject ?? "", message.body]) {
    for (const match of text.matchAll(/\{(\w+)\}/g)) keys.add(match[1]);
  }
  return [...keys].sort();
}

/**
 * Per-template SMS segment budgets (issue #955).
 *
 * A segment is one billable SMS part: 160 GSM-7 characters, or 70 UCS-2
 * characters when the message needs Unicode (Hausa/Igbo/Yoruba diacritics).
 * Multi-part messages lose 7 (GSM-7) / 3 (UCS-2) characters per segment to the
 * concatenation header. Budgets are enforced by
 * `lib/notifications/templates.golden.test.ts`; raising one is a deliberate,
 * reviewed decision.
 */
export const SMS_SEGMENT_BUDGETS: Record<TemplateId, number> = {
  "security.new_signin": 2,
  "emergency.card_accessed": 2,
  "chw.verification_complete": 2,
  "chw.reattestation_requested": 2,
  "chw.visit_feedback_request": 2,
  "payout.settled": 2,
  "payout.expected_arrival": 2,
};

// ─── Renderer ───────────────────────────────────────────────────────────────

/**
 * Renders a notification template to a provider-ready message.
 *
 * @throws if the template ID is unknown, the locale has no definition, or
 *   any variable key is on the PHI blocklist.
 */
export function renderTemplate(
  templateId: TemplateId,
  locale: SupportedLocale,
  vars: Record<string, string>,
): RenderedMessage {
  assertNoPhi(vars);

  const localeMap = TEMPLATES[templateId];
  if (!localeMap) {
    throw new DomainError("NOTIFICATION_TEMPLATE_UNKNOWN", {
      details: { templateId },
    });
  }

  // Locale fallback: requested locale → "en".
  const message = localeMap[locale] ?? localeMap["en"];
  if (!message) {
    throw new DomainError("NOTIFICATION_TEMPLATE_LOCALE_MISSING", {
      details: { templateId, locale },
    });
  }

  const interpolate = (str: string) =>
    str.replace(/\{(\w+)\}/g, (_, key: string) => vars[key] ?? `{${key}}`);

  return {
    subject: message.subject ? interpolate(message.subject) : undefined,
    body: interpolate(message.body),
  };
}
