/**
 * Issue #765: patient-initiated verification visit requests.
 *
 * Pure state machine and privacy projections shared by the patient timeline,
 * the CHW queue and tests. Location is coarse (LGA only) and contact details
 * are only revealed to the matched CHW after explicit patient consent.
 */

export const VISIT_REQUEST_STATUSES = [
  "requested",
  "matched",
  "scheduled",
  "verified",
  "declined",
  "expired",
] as const;

export type VisitRequestStatus = (typeof VISIT_REQUEST_STATUSES)[number];

export const CONTACT_PREFERENCES = ["sms", "phone_call", "whatsapp"] as const;
export type ContactPreference = (typeof CONTACT_PREFERENCES)[number];

export const CLOSED_VISIT_STATUSES: readonly VisitRequestStatus[] = [
  "verified",
  "declined",
  "expired",
];

/** Closed requests are anonymized after this many days (retention policy). */
export const VISIT_REQUEST_RETENTION_DAYS = 30;

const TRANSITIONS: Record<VisitRequestStatus, readonly VisitRequestStatus[]> = {
  requested: ["matched", "declined", "expired"],
  matched: ["scheduled", "requested", "declined", "expired"],
  scheduled: ["verified", "declined", "expired"],
  verified: [],
  declined: [],
  expired: [],
};

export class InvalidVisitTransitionError extends Error {
  constructor(
    readonly from: VisitRequestStatus,
    readonly to: VisitRequestStatus,
  ) {
    super(`Invalid verification request transition: ${from} -> ${to}`);
    this.name = "InvalidVisitTransitionError";
  }
}

export function canTransitionVisit(
  from: VisitRequestStatus,
  to: VisitRequestStatus,
): boolean {
  return TRANSITIONS[from].includes(to);
}

export function transitionVisit(
  from: VisitRequestStatus,
  to: VisitRequestStatus,
): VisitRequestStatus {
  if (!canTransitionVisit(from, to))
    throw new InvalidVisitTransitionError(from, to);
  return to;
}

export function isClosedVisitStatus(status: VisitRequestStatus): boolean {
  return CLOSED_VISIT_STATUSES.includes(status);
}

export type VisitRequest = {
  id: string;
  status: VisitRequestStatus;
  lga: string;
  preferred_language: string | null;
  contact_preference: ContactPreference;
  contact_consent: boolean;
  contact_phone: string | null;
  matched_chw_id: string | null;
  created_at: string;
  updated_at: string;
};

/** What a CHW queue row may contain: the minimum needed to arrange contact. */
export type ChwQueueItem = {
  id: string;
  status: VisitRequestStatus;
  lga: string;
  preferred_language: string | null;
  contact_preference: ContactPreference;
  contact_phone: string | null;
};

/**
 * Projects requests for a CHW: only requests in their assigned areas, and
 * contact details only when the patient consented and this CHW is matched.
 */
export function chwQueue(
  requests: readonly VisitRequest[],
  chwId: string,
  assignedLgas: readonly string[],
): ChwQueueItem[] {
  const areas = new Set(assignedLgas);
  return requests
    .filter((r) => areas.has(r.lga) && !isClosedVisitStatus(r.status))
    .map((r) => ({
      id: r.id,
      status: r.status,
      lga: r.lga,
      preferred_language: r.preferred_language,
      contact_preference: r.contact_preference,
      contact_phone:
        r.contact_consent && r.matched_chw_id === chwId
          ? r.contact_phone
          : null,
    }));
}

/** Retention: strips contact details from a closed request. */
export function anonymizeVisitRequest(request: VisitRequest): VisitRequest {
  if (!isClosedVisitStatus(request.status)) return request;
  return {
    ...request,
    contact_phone: null,
    contact_consent: false,
    preferred_language: null,
    matched_chw_id: null,
  };
}

export const VISIT_STATUS_LABELS: Record<VisitRequestStatus, string> = {
  requested: "Request sent",
  matched: "Health worker matched",
  scheduled: "Visit scheduled",
  verified: "Card verified",
  declined: "Request declined",
  expired: "Request expired",
};

/**
 * Issue #1065: aggregate verification demand for liquidity forecasting.
 * Counts only — no patient identifiers, contact details or LGA breakdowns.
 */
export type VerificationDemandSummary = {
  /** Requests still open (requested, matched or scheduled). */
  open_count: number;
  /** Open requests broken down by status. */
  open_by_status: Record<VisitRequestStatus, number>;
  /** Closed requests that reached `verified` (conversion numerator). */
  verified_count: number;
  /** Closed requests that reached `declined` or `expired`. */
  unsuccessful_count: number;
  /** Closed requests in total (conversion denominator). */
  closed_count: number;
  /**
   * Historic conversion rate: verified / closed. `null` when there is no
   * closed history yet, so callers can fall back to a configured default.
   */
  conversion_rate: number | null;
};

export function summarizeVerificationDemand(
  requests: readonly VisitRequest[],
): VerificationDemandSummary {
  const open_by_status = Object.fromEntries(
    VISIT_REQUEST_STATUSES.map((s) => [s, 0]),
  ) as Record<VisitRequestStatus, number>;

  let open_count = 0;
  let verified_count = 0;
  let unsuccessful_count = 0;

  for (const r of requests) {
    open_by_status[r.status] += 1;
    if (isClosedVisitStatus(r.status)) {
      if (r.status === "verified") verified_count += 1;
      else unsuccessful_count += 1;
    } else {
      open_count += 1;
    }
  }

  const closed_count = verified_count + unsuccessful_count;
  return {
    open_count,
    open_by_status,
    verified_count,
    unsuccessful_count,
    closed_count,
    conversion_rate: closed_count > 0 ? verified_count / closed_count : null,
  };
}

/**
 * Counts open requests created within the trailing `windowDays` of `asOf`,
 * used as the short-term demand signal for the daily forecast.
 */
export function countOpenRequestsInWindow(
  requests: readonly VisitRequest[],
  asOf: Date,
  windowDays: number,
): number {
  const end = asOf.getTime();
  const start = end - windowDays * 24 * 60 * 60 * 1000;
  let count = 0;
  for (const r of requests) {
    if (isClosedVisitStatus(r.status)) continue;
    const created = Date.parse(r.created_at);
    if (Number.isNaN(created)) continue;
    if (created >= start && created <= end) count += 1;
  }
  return count;
}
