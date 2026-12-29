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

export const VISIT_REQUEST_SOURCES = ["patient", "reverification"] as const;
export type VisitRequestSource = (typeof VISIT_REQUEST_SOURCES)[number];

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
  /** Where the request came from; defaults to a patient-initiated request. */
  source?: VisitRequestSource;
  /** Deterministic key preventing duplicate re-verification requests. */
  idempotency_key?: string | null;
  /** Higher means more urgent; used to order the CHW queue. */
  priority?: number;
  /** Attestation expiry this request is racing against, if any. */
  attestation_expires_at?: string | null;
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

/* -------------------------------------------------------------------------- */
/* Issue #1054: expiry-driven re-verification scheduling                      */
/* -------------------------------------------------------------------------- */

/** Default look-ahead window (days) when a policy does not configure one. */
export const DEFAULT_REVERIFICATION_WINDOW_DAYS = 14;

/** Clinical risk flags that raise the priority of a re-verification visit. */
export const CLINICAL_RISK_FLAGS = [
  "pregnancy",
  "infant_under_5",
  "chronic_condition",
  "immunocompromised",
  "recent_hospitalization",
] as const;
export type ClinicalRiskFlag = (typeof CLINICAL_RISK_FLAGS)[number];

export type ReverificationPolicy = {
  /** Attestations expiring within this many days are scheduled. */
  window_days: number;
};

export type AttestationSnapshot = {
  id: string;
  patient_id: string;
  lga: string;
  expires_at: string;
  renewed_at?: string | null;
  risk_flags?: readonly ClinicalRiskFlag[];
};

export type ReverificationCandidate = {
  attestation_id: string;
  patient_id: string;
  lga: string;
  expires_at: string;
  days_until_expiry: number;
  idempotency_key: string;
  priority: number;
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function toTime(value: string): number {
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`Invalid timestamp: ${value}`);
  return t;
}

/**
 * Deterministic key per (patient, attestation expiry). Re-running the job for
 * the same expiry always yields the same key, so duplicates can be detected.
 */
export function reverificationIdempotencyKey(
  patientId: string,
  attestationExpiresAt: string,
): string {
  return `reverify:${patientId}:${attestationExpiresAt}`;
}

/**
 * Priority score from clinical risk flags and distance to the patient.
 * Higher is more urgent. Distance is in kilometres and is clamped at 0.
 */
export function reverificationPriority(
  riskFlags: readonly ClinicalRiskFlag[] = [],
  distanceKm = 0,
): number {
  const riskScore = riskFlags.reduce((sum, flag) => {
    switch (flag) {
      case "immunocompromised":
        return sum + 40;
      case "pregnancy":
        return sum + 30;
      case "infant_under_5":
        return sum + 25;
      case "recent_hospitalization":
        return sum + 20;
      case "chronic_condition":
        return sum + 15;
      default:
        return sum;
    }
  }, 0);
  const distanceScore = Math.max(0, 20 - Math.max(0, distanceKm));
  return Math.round(riskScore + distanceScore);
}

/**
 * Selects attestations expiring within the policy window that have no open
 * visit request. Pure and idempotent: the same inputs always produce the same
 * candidates with the same idempotency keys.
 */
export function selectReverificationCandidates(
  attestations: readonly AttestationSnapshot[],
  openRequests: readonly VisitRequest[],
  policy: ReverificationPolicy,
  now: Date | string,
  distanceByPatient: Readonly<Record<string, number>> = {},
): ReverificationCandidate[] {
  const nowMs = typeof now === "string" ? toTime(now) : now.getTime();
  const windowMs = policy.window_days * MS_PER_DAY;

  const openPatientIds = new Set(
    openRequests
      .filter((r) => !isClosedVisitStatus(r.status))
      .map((r) => r.patient_id ?? ""),
  );
  const openKeys = new Set(
    openRequests
      .filter((r) => !isClosedVisitStatus(r.status) && r.idempotency_key)
      .map((r) => r.idempotency_key as string),
  );

  const candidates: ReverificationCandidate[] = [];
  for (const attestation of attestations) {
    if (attestation.renewed_at) continue;
    const expiresMs = toTime(attestation.expires_at);
    const remaining = expiresMs - nowMs;
    if (remaining < 0 || remaining > windowMs) continue;

    const key = reverificationIdempotencyKey(
      attestation.patient_id,
      attestation.expires_at,
    );
    if (openKeys.has(key) || openPatientIds.has(attestation.patient_id)) {
      continue;
    }

    candidates.push({
      attestation_id: attestation.id,
      patient_id: attestation.patient_id,
      lga: attestation.lga,
      expires_at: attestation.expires_at,
      days_until_expiry: Math.floor(remaining / MS_PER_DAY),
      idempotency_key: key,
      priority: reverificationPriority(
        attestation.risk_flags,
        distanceByPatient[attestation.patient_id] ?? 0,
      ),
    });
  }

  return candidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.days_until_expiry - b.days_until_expiry ||
      a.attestation_id.localeCompare(b.attestation_id),
  );
}

/** Builds a re-verification visit request from a candidate. */
export function buildReverificationRequest(
  candidate: ReverificationCandidate,
  id: string,
  now: Date | string,
  contact: {
    preferred_language: string | null;
    contact_preference: ContactPreference;
    contact_consent: boolean;
    contact_phone: string | null;
  },
): VisitRequest {
  const timestamp = typeof now === "string" ? now : now.toISOString();
  return {
    id,
    status: "requested",
    lga: candidate.lga,
    preferred_language: contact.preferred_language,
    contact_preference: contact.contact_preference,
    contact_consent: contact.contact_consent,
    contact_phone: contact.contact_phone,
    matched_chw_id: null,
    created_at: timestamp,
    updated_at: timestamp,
    source: "reverification",
    idempotency_key: candidate.idempotency_key,
    priority: candidate.priority,
    attestation_expires_at: candidate.expires_at,
  };
}

export type AreaCoverage = {
  lga: string;
  total: number;
  renewed_before_expiry: number;
  /** Share in [0, 1]; 0 when there are no attestations in the area. */
  coverage: number;
};

/**
 * Share of attestations renewed before expiry, per area (LGA).
 * An attestation counts as renewed when `renewed_at` is present and is not
 * later than `expires_at`.
 */
export function renewalCoverageByArea(
  attestations: readonly AttestationSnapshot[],
): AreaCoverage[] {
  const buckets = new Map<string, { total: number; renewed: number }>();
  for (const attestation of attestations) {
    const bucket = buckets.get(attestation.lga) ?? { total: 0, renewed: 0 };
    bucket.total += 1;
    if (
      attestation.renewed_at &&
      toTime(attestation.renewed_at) <= toTime(attestation.expires_at)
    ) {
      bucket.renewed += 1;
    }
    buckets.set(attestation.lga, bucket);
  }
  return [...buckets.entries()]
    .map(([lga, { total, renewed }]) => ({
      lga,
      total,
      renewed_before_expiry: renewed,
      coverage: total === 0 ? 0 : renewed / total,
    }))
    .sort((a, b) => a.lga.localeCompare(b.lga));
}

export type ReverificationMetrics = {
  scheduled_requests: number;
  notifications_sent: number;
  renewals_before_expiry: number;
};

/** In-memory metrics counters exported for the re-verification job. */
export class ReverificationMetricsRegistry {
  private counters: ReverificationMetrics = {
    scheduled_requests: 0,
    notifications_sent: 0,
    renewals_before_expiry: 0,
  };

  incrementScheduledRequests(n = 1): void {
    this.counters.scheduled_requests += n;
  }

  incrementNotificationsSent(n = 1): void {
    this.counters.notifications_sent += n;
  }

  incrementRenewalsBeforeExpiry(n = 1): void {
    this.counters.renewals_before_expiry += n;
  }

  snapshot(): ReverificationMetrics {
    return { ...this.counters };
  }

  reset(): void {
    this.counters = {
      scheduled_requests: 0,
      notifications_sent: 0,
      renewals_before_expiry: 0,
    };
  }
}

export const reverificationMetrics = new ReverificationMetricsRegistry();
