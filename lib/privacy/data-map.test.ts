import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { UI_LOCALES } from "@/lib/i18n/locales";
import { DEFAULT_PREFERENCES, type NotificationPreferences } from "@/lib/notifications/preferences";

import {
  PROCESSING_REGISTER,
  buildDataMap,
  type PatientFacts,
} from "./data-map";

const OPTIONAL_CLASSES = [
  "account_updates",
  "reminders",
  "payout_settled",
] as const;

function facts(overrides: Partial<PatientFacts> & { channels?: NotificationPreferences["channels"] } = {}): PatientFacts {
  const { channels, ...rest } = overrides;
  return {
    prefs: { ...DEFAULT_PREFERENCES, channels: channels ?? {} },
    consent: {},
    activeShareCount: 0,
    ...rest,
  };
}

function allOptionalChannelsOff(channel: "sms" | "email" | "push") {
  return Object.fromEntries(
    OPTIONAL_CLASSES.map((cls) => [cls, { [channel]: false }]),
  ) as NotificationPreferences["channels"];
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("buildDataMap", () => {
  it("shows the default flows for a new patient", () => {
    const rows = ids(buildDataMap(facts()));
    expect(rows).toEqual(["sms_provider", "email_provider", "stellar_network"]);
  });

  it("marks the SMS provider as mandatory-only once optional SMS is switched off", () => {
    const rows = buildDataMap(facts({ channels: allOptionalChannelsOff("sms") }));
    const sms = rows.find((r) => r.id === "sms_provider");
    expect(sms?.mandatoryOnly).toBe(true);
  });

  it("removes the email provider when email is switched off for every optional class", () => {
    const rows = ids(buildDataMap(facts({ channels: allOptionalChannelsOff("email") })));
    expect(rows).not.toContain("email_provider");
    expect(rows).toContain("sms_provider");
  });

  it("removes optional flows under safety mode but keeps mandatory SMS", () => {
    const rows = buildDataMap(facts({ prefs: { ...DEFAULT_PREFERENCES, safetyMode: true } }));
    expect(ids(rows)).not.toContain("email_provider");
    expect(rows.find((r) => r.id === "sms_provider")?.mandatoryOnly).toBe(true);
  });

  it("shows offline caching only after the patient acknowledges it", () => {
    expect(ids(buildDataMap(facts()))).not.toContain("offline_cache_responder_devices");
    const rows = ids(
      buildDataMap(facts({ consent: { offline_caching: "acknowledged" } })),
    );
    expect(rows).toContain("offline_cache_responder_devices");
  });

  it("shows card-share recipients only while the patient has an active share", () => {
    expect(ids(buildDataMap(facts()))).not.toContain("responders_card_share");
    expect(ids(buildDataMap(facts({ activeShareCount: 1 })))).toContain("responders_card_share");
  });

  it("links every row to the setting that controls it", () => {
    for (const row of buildDataMap(facts({ activeShareCount: 1, consent: { offline_caching: "acknowledged" } }))) {
      expect(row.settingsHref).toMatch(/^\/profile/);
    }
  });

  it("renders the purpose in the requested locale and falls back to English", () => {
    const pidgin = buildDataMap(facts(), "pcm").find((r) => r.id === "sms_provider");
    const entry = PROCESSING_REGISTER.find((r) => r.id === "sms_provider");
    expect(pidgin?.purpose).toBe(entry?.plain.pcm);
    expect(pidgin?.purpose).not.toBe(entry?.plain["en-NG"]);
  });
});

describe("processing register", () => {
  it("has a plain-language purpose in every supported UI locale", () => {
    for (const entry of PROCESSING_REGISTER) {
      for (const locale of UI_LOCALES) {
        expect(entry.plain[locale], `${entry.id} / ${locale}`).toBeTruthy();
      }
    }
  });

  it("has unique ids", () => {
    const all = PROCESSING_REGISTER.map((e) => e.id);
    expect(new Set(all).size).toBe(all.length);
  });

  it("appears in the committed RoPA, so the ROPA and the data map cannot disagree", () => {
    const ropa = readFileSync(resolve(__dirname, "../../docs/compliance/ropa.md"), "utf8");
    for (const entry of PROCESSING_REGISTER) {
      expect(ropa, entry.recipient).toContain(`| ${entry.recipient} |`);
    }
  });
});
