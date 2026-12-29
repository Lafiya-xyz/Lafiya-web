/**
 * Issue #1114: time-limited travel mode.
 *
 * A patient picks a destination country and a date window. While the window is
 * open the emergency card renders bilingually (patient language + destination
 * language) and shows the destination's local emergency numbers. The mode
 * expires on its own: every read is gated on an injected clock, so a stale
 * window can never keep rendering travel content.
 *
 * This module is pure (no browser APIs) so it can be unit-tested with an
 * injected clock and reused by the card renderer and the offline precache.
 */

import { isUiLocale, type UiLocale } from "@/lib/i18n/locales";

/** Destination countries with a reviewed locale pack and emergency numbers. */
export type DestinationCountry = "NG" | "GH" | "KE" | "ZA" | "GB" | "US";

export type DestinationPack = {
  country: DestinationCountry;
  /** Destination language used for the second half of the bilingual card. */
  locale: UiLocale;
  /** Local emergency numbers, most urgent first. */
  emergencyNumbers: { label: string; number: string }[];
  /** Offline pack names (see lib/offline/packs.ts) to precache. */
  packs: string[];
};

export const DESTINATION_PACKS: Record<DestinationCountry, DestinationPack> = {
  NG: {
    country: "NG",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "112" },
      { label: "Ambulance", number: "112" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
  GH: {
    country: "GH",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "112" },
      { label: "Ambulance", number: "193" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
  KE: {
    country: "KE",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "999" },
      { label: "Ambulance", number: "112" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
  ZA: {
    country: "ZA",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "10111" },
      { label: "Ambulance", number: "10177" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
  GB: {
    country: "GB",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "999" },
      { label: "Ambulance", number: "112" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
  US: {
    country: "US",
    locale: "en-NG",
    emergencyNumbers: [
      { label: "Emergency", number: "911" },
      { label: "Ambulance", number: "911" },
    ],
    packs: ["locale-en-NG", "fonts-latin"],
  },
};

export const TRAVEL_MODE_STORAGE_KEY = "lafiya-travel-mode-v1";
/** Hard cap on a travel window so a forgotten activation cannot linger. */
export const MAX_TRAVEL_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export type TravelMode = {
  country: DestinationCountry;
  /** Patient's own language, rendered first. */
  patientLocale: UiLocale;
  /** Inclusive start of the window (ms since epoch). */
  startsAt: number;
  /** Exclusive end of the window (ms since epoch). */
  endsAt: number;
};

export type TravelModeInput = {
  country: DestinationCountry;
  patientLocale: UiLocale;
  startsAt: number;
  endsAt: number;
};

export function isDestinationCountry(
  value: string | null | undefined,
): value is DestinationCountry {
  return !!value && value in DESTINATION_PACKS;
}

/**
 * Validate and clamp a requested window. Returns null when the request is
 * unusable (unknown country/locale, empty or inverted window).
 */
export function createTravelMode(input: TravelModeInput): TravelMode | null {
  if (!isDestinationCountry(input.country)) return null;
  if (!isUiLocale(input.patientLocale)) return null;
  const { startsAt, endsAt } = input;
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) return null;
  if (endsAt <= startsAt) return null;
  return {
    country: input.country,
    patientLocale: input.patientLocale,
    startsAt,
    endsAt: Math.min(endsAt, startsAt + MAX_TRAVEL_WINDOW_MS),
  };
}

/** True while `now` is inside the window. Expiry is automatic. */
export function isTravelModeActive(
  mode: TravelMode | null | undefined,
  now: number = Date.now(),
): mode is TravelMode {
  if (!mode) return false;
  return now >= mode.startsAt && now < mode.endsAt;
}

export type TravelCardView = {
  /** Locales to render, patient language first. */
  locales: [UiLocale, UiLocale];
  emergencyNumbers: DestinationPack["emergencyNumbers"];
  packs: string[];
  /** When the mode stops applying (ms since epoch). */
  expiresAt: number;
};

/**
 * Resolve what the card should render right now. Returns null once the window
 * has closed, so callers fall back to the normal single-language card.
 */
export function resolveTravelCard(
  mode: TravelMode | null | undefined,
  now: number = Date.now(),
): TravelCardView | null {
  if (!isTravelModeActive(mode, now)) return null;
  const pack = DESTINATION_PACKS[mode.country];
  return {
    locales: [mode.patientLocale, pack.locale],
    emergencyNumbers: pack.emergencyNumbers,
    packs: pack.packs,
    expiresAt: mode.endsAt,
  };
}

/** Serialize for storage; expired modes are dropped rather than persisted. */
export function serializeTravelMode(
  mode: TravelMode,
  now: number = Date.now(),
): string | null {
  if (!isTravelModeActive(mode, now)) return null;
  return JSON.stringify(mode);
}

/** Parse a stored value, discarding anything malformed or already expired. */
export function parseTravelMode(
  raw: string | null | undefined,
  now: number = Date.now(),
): TravelMode | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as Partial<TravelMode>;
  const mode = createTravelMode({
    country: candidate.country as DestinationCountry,
    patientLocale: candidate.patientLocale as UiLocale,
    startsAt: Number(candidate.startsAt),
    endsAt: Number(candidate.endsAt),
  });
  return isTravelModeActive(mode, now) ? mode : null;
}
