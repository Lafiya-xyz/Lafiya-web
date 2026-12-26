/**
 * Patient-facing "where my data goes" map (issue #1049).
 *
 * Combines the static processing register (the same JSON the RoPA is
 * generated from) with the patient's own settings: enabled notification
 * channels, consent choices and active card shares. Pure: callers load the
 * facts, this module only decides which flows apply.
 */

import { DEFAULT_UI_LOCALE, type UiLocale } from "@/lib/i18n/locales";
import {
  EVENT_CLASSES,
  type EventClass,
  type NotificationPreferences,
} from "@/lib/notifications/preferences";
import type { NotificationChannel } from "@/lib/notifications/types";

import registerFile from "./processing-register.json";

export type ProcessingGate =
  | { kind: "always" }
  | { kind: "channel"; channel: NotificationChannel }
  | { kind: "consent"; purpose: string }
  | { kind: "active_shares" };

export interface ProcessingEntry {
  id: string;
  recipient: string;
  kind: "processor" | "recipient";
  categories: string[];
  purpose: string;
  basis: string;
  retention: string;
  gate: ProcessingGate;
  settings_href: string;
  plain: Record<UiLocale, string>;
}

export const PROCESSING_REGISTER: readonly ProcessingEntry[] = (
  registerFile as unknown as { processors: ProcessingEntry[] }
).processors;

/**
 * Channels that carry mandatory notices (new sign-in, emergency card access)
 * regardless of preferences; see `decide()` in preferences.ts. Mandatory
 * templates are routed over SMS (routing.ts), so SMS stays active even when
 * every optional notice is switched off.
 */
const MANDATORY_CHANNELS: readonly NotificationChannel[] = ["sms"];

const CHANNELS: readonly NotificationChannel[] = ["email", "sms", "push"];

export interface PatientFacts {
  prefs: NotificationPreferences;
  /** Latest consent action per purpose, e.g. `{ offline_caching: "acknowledged" }`. */
  consent: Partial<Record<string, "acknowledged" | "withdrawn">>;
  /** Unexpired, unrevoked card shares. */
  activeShareCount: number;
}

export interface DataMapRow {
  id: string;
  recipient: string;
  kind: ProcessingEntry["kind"];
  categories: string[];
  purpose: string;
  basis: string;
  retention: string;
  settingsHref: string;
  /** True when the flow stays on only because of mandatory notices. */
  mandatoryOnly: boolean;
}

/**
 * Channels that can currently carry a notice to this patient, split into
 * optional (user-controllable) and mandatory-only.
 */
export function channelUsage(prefs: NotificationPreferences): {
  optional: Set<NotificationChannel>;
  mandatoryOnly: Set<NotificationChannel>;
} {
  const optional = new Set<NotificationChannel>();
  if (!prefs.safetyMode) {
    for (const cls of Object.keys(EVENT_CLASSES) as EventClass[]) {
      if (EVENT_CLASSES[cls].priority === "mandatory") continue;
      for (const channel of CHANNELS) {
        if (prefs.channels[cls]?.[channel] !== false) optional.add(channel);
      }
    }
  }
  const mandatoryOnly = new Set<NotificationChannel>(
    MANDATORY_CHANNELS.filter((channel) => !optional.has(channel)),
  );
  return { optional, mandatoryOnly };
}

function gateOpen(gate: ProcessingGate, facts: PatientFacts): boolean {
  switch (gate.kind) {
    case "always":
      return true;
    case "channel": {
      const { optional, mandatoryOnly } = channelUsage(facts.prefs);
      return optional.has(gate.channel) || mandatoryOnly.has(gate.channel);
    }
    case "consent":
      return facts.consent[gate.purpose] === "acknowledged";
    case "active_shares":
      return facts.activeShareCount > 0;
  }
}

/** Flows that apply to this patient, in register order. */
export function buildDataMap(
  facts: PatientFacts,
  locale: UiLocale = DEFAULT_UI_LOCALE,
  register: readonly ProcessingEntry[] = PROCESSING_REGISTER,
): DataMapRow[] {
  const { optional } = channelUsage(facts.prefs);
  return register
    .filter((entry) => gateOpen(entry.gate, facts))
    .map((entry) => ({
      id: entry.id,
      recipient: entry.recipient,
      kind: entry.kind,
      categories: entry.categories,
      purpose: entry.plain[locale] ?? entry.plain[DEFAULT_UI_LOCALE],
      basis: entry.basis,
      retention: entry.retention,
      settingsHref: entry.settings_href,
      mandatoryOnly:
        entry.gate.kind === "channel" && !optional.has(entry.gate.channel),
    }));
}
