import type { EmergencyCardRow } from "@/lib/supabase/types";

import { isSpecialCategoryField } from "./special-category";

type OfflineEnvelopeSourceProps = {
  card: EmergencyCardRow;
  authorizationKind: "legacy" | "capability";
  /**
   * Server time (ms since epoch) captured when this envelope was signed.
   * Used as the signed time anchor for offline freshness decisions.
   */
  signedAt?: number | string | null;
  /**
   * True when the device clock cannot be trusted (e.g. it moved backwards
   * relative to the last seen max time). In that state the card is still
   * shown, but freshness is never reported as "fresh".
   */
  timeUnknown?: boolean;
};

/**
 * Reviewed copy for the "freshness unknown" state. Shown prominently when the
 * device clock cannot be trusted, so the user knows the card may be stale
 * without implying it is fresh.
 */
export const FRESHNESS_UNKNOWN_COPY = {
  label: "Freshness unknown",
  detail:
    "This device's clock could not be trusted, so we can't confirm how recent this cached card is. It may be out of date. Reconnect to refresh.",
} as const;

export type EmergencyCardSourceResult<T> = {
  source: "live" | "cache";
  data: T;
};

/**
 * Decides whether to serve a live network fetch of the emergency card or the
 * cached/offline copy already in Cache Storage. Used by the service worker
 * fetch handler so a "last updated" timestamp from the offline envelope is
 * never presented as if it were fresh when a fast network was actually
 * available.
 *
 * Online + fast: the live fetch wins the race and its data is used.
 * Offline: the live fetch never resolves (or rejects) so the cache read
 * wins.
 * Slow connection: the live fetch is raced against `timeoutMs`; if it does
 * not resolve in time, the cache read is used instead so the caller never
 * hangs waiting on a stalled network.
 */
export async function resolveEmergencyCardSource<T>(
  fetchLive: () => Promise<T>,
  readCache: () => Promise<T>,
  timeoutMs = 3000,
): Promise<EmergencyCardSourceResult<T>> {
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(
      () => reject(new Error("EMERGENCY_CARD_SOURCE_TIMEOUT")),
      timeoutMs,
    );
  });

  try {
    const data = await Promise.race([fetchLive(), timeout]);
    return { source: "live", data };
  } catch {
    const data = await readCache();
    return { source: "cache", data };
  }
}

/**
 * Issue #1043: special-category values are withheld from the offline source
 * (null) so the service worker never caches them. Online views are unchanged.
 */
function offlineValue<T>(field: string, value: T): T | null {
  return isSpecialCategoryField(field) ? null : value;
}

/**
 * An inert, structured source document for the service worker. The worker
 * extracts this exact JSON into its own versioned Cache Storage envelope; it
 * never retains this page's rendered HTML. `</` is escaped to keep patient
 * supplied strings from terminating the script element.
 */
export function OfflineEnvelopeSource({
  card,
  authorizationKind,
  signedAt = null,
  timeUnknown = false,
}: OfflineEnvelopeSourceProps) {
  const freshness = timeUnknown
    ? {
        state: "unknown" as const,
        label: FRESHNESS_UNKNOWN_COPY.label,
        detail: FRESHNESS_UNKNOWN_COPY.detail,
      }
    : null;

  const source = JSON.stringify({
    version: 1,
    authorizationKind,
    signedAt,
    offlineAllowed: card.offline_cache_allowed,
    authorizationExpiresAt: card.authorization_expires_at,
    recordUpdatedAt: card.record_updated_at,
    trust: { state: card.trust_state, updatedAt: card.trust_updated_at },
    freshness,
    projection: {
      name: card.name,
      age: card.age,
      bloodGroup: card.blood_group,
      genotype: card.genotype,
      allergies: card.allergies,
      medications: offlineValue("medications", card.medications),
      chronicConditions: offlineValue(
        "chronic_conditions",
        card.chronic_conditions,
      ),
      emergencyContacts: card.emergency_contacts,
      language: card.language,
    },
  }).replace(/</g, "\\u003c");

  const script = (
    <script
      id="lafiya-offline-envelope-source"
      type="application/json"
      // JSON is generated server-side from a constrained projection. Escaping
      // `<` above prevents a user string from breaking out of this inert tag.
      dangerouslySetInnerHTML={{ __html: source }}
    />
  );
  if (!timeUnknown) return script;

  return (
    <>
      {script}
      <div
        id="lafiya-freshness-unknown"
        role="status"
        aria-live="polite"
        data-freshness-state="unknown"
        style={{
          margin: "0.75rem 0",
          padding: "0.75rem 1rem",
          border: "2px solid #b45309",
          borderRadius: "0.5rem",
          background: "#fffbeb",
          color: "#78350f",
          fontWeight: 600,
        }}
      >
        <strong>{FRESHNESS_UNKNOWN_COPY.label}</strong>
        <p style={{ margin: "0.25rem 0 0", fontWeight: 400 }}>
          {FRESHNESS_UNKNOWN_COPY.detail}
        </p>
      </div>
    </>
  );
}
