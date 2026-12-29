/**
 * Patient-facing verification history timeline (issue #766).
 *
 * Merges attestation events and record revisions into plain-language state
 * transitions. Only fields permitted by the verifier-display policy are
 * surfaced; raw on-chain data (tx hashes, ledger numbers, keys) never is.
 */

export type VerifierDisplayPolicy = "hidden" | "organization" | "named";

export type AttestationEvent = {
  kind: "attested" | "revoked";
  at: string;
  recordVersion: number;
  verifierName?: string | null;
  verifierOrganization?: string | null;
  /** Indexed events may lag the ledger; false while not yet confirmed. */
  indexed?: boolean;
  /** Ledger close time (ISO-8601) of the ledger that included this event. */
  ledgerCloseTime?: string | null;
  /** Expiry (ISO-8601) judged against ledger time, when known. */
  expiresAt?: string | null;
};

/**
 * Time authority for timeline decisions.
 *
 * On-chain validity (expiry, ledger ordering) is judged by ledger time; the
 * server clock is only used for off-chain policy and is bounded by an explicit
 * skew budget. When the RPC's latest ledger is older than the lag budget the
 * timeline fails closed and reports a pending state instead of "verified".
 */
export type TimelineClock = {
  /** Server wall-clock time, ISO-8601. */
  now: () => string;
  /** Latest ledger close time reported by RPC, ISO-8601, or null if unknown. */
  latestLedgerCloseTime: string | null;
  /** Maximum tolerated lag between server time and latest ledger close time. */
  maxLedgerLagMs?: number;
};

export const DEFAULT_MAX_LEDGER_LAG_MS = 30_000;

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * True when the latest ledger close time is missing or lags server time by
 * more than the skew budget, meaning ledger-time decisions cannot be trusted.
 */
export function isLedgerLagging(
  clock: TimelineClock,
  maxLedgerLagMs: number = clock.maxLedgerLagMs ?? DEFAULT_MAX_LEDGER_LAG_MS,
): boolean {
  const ledgerMs = parseTime(clock.latestLedgerCloseTime);
  const nowMs = parseTime(clock.now());
  if (ledgerMs === null || nowMs === null) return true;
  return nowMs - ledgerMs > maxLedgerLagMs;
}

export type RecordRevision = { version: number; at: string };

export type TransitionType =
  "verified" | "revoked" | "stale_after_edit" | "pending_index";

export type TimelineEntry = {
  type: TransitionType;
  at: string;
  recordVersion: number;
  verifier: string | null;
  message: string;
  canRequestReverification: boolean;
};

export const TRANSITION_MESSAGES: Record<
  string,
  Record<TransitionType, (verifier: string | null) => string>
> = {
  en: {
    verified: (v) =>
      v ? `Your card was verified by ${v}.` : "Your card was verified.",
    revoked: (v) =>
      v
        ? `${v} withdrew their verification of your card.`
        : "A verification of your card was withdrawn.",
    stale_after_edit: () =>
      "Verification no longer matches your latest edit. Request re-verification to restore your verified badge.",
    pending_index: () =>
      "A verification change is being confirmed and may take a few minutes to appear.",
  },
};

export function displayVerifier(
  event: AttestationEvent,
  policy: VerifierDisplayPolicy,
): string | null {
  if (policy === "named")
    return event.verifierName ?? event.verifierOrganization ?? null;
  if (policy === "organization") return event.verifierOrganization ?? null;
  return null;
}

export function buildVerificationTimeline(
  events: AttestationEvent[],
  revisions: RecordRevision[],
  policy: VerifierDisplayPolicy,
  locale = "en",
  clock?: TimelineClock,
): TimelineEntry[] {
  const messages = TRANSITION_MESSAGES[locale] ?? TRANSITION_MESSAGES.en;
  const entry = (
    type: TransitionType,
    at: string,
    recordVersion: number,
    verifier: string | null,
  ): TimelineEntry => ({
    type,
    at,
    recordVersion,
    verifier,
    message: messages[type](verifier),
    canRequestReverification: type === "stale_after_edit",
  });

  // Without a clock we cannot judge ledger time, so fail closed: every
  // attestation is reported as pending rather than "verified".
  const ledgerLagging = clock ? isLedgerLagging(clock) : true;
  const ledgerNowMs = clock ? parseTime(clock.latestLedgerCloseTime) : null;

  const isExpiredByLedgerTime = (event: AttestationEvent): boolean => {
    const expiresMs = parseTime(event.expiresAt);
    if (expiresMs === null) return false;
    if (ledgerNowMs === null) return true; // fail closed
    return ledgerNowMs >= expiresMs;
  };

  const entries: TimelineEntry[] = events.map((event) => {
    const verifier = displayVerifier(event, policy);
    if (event.indexed === false)
      return entry("pending_index", event.at, event.recordVersion, verifier);
    if (event.kind === "attested") {
      // Fail closed when ledger time is unavailable/lagging or the attestation
      // is at/after expiry in ledger time.
      if (ledgerLagging || isExpiredByLedgerTime(event))
        return entry("pending_index", event.at, event.recordVersion, verifier);
      return entry("verified", event.at, event.recordVersion, verifier);
    }
    return entry("revoked", event.at, event.recordVersion, verifier);
  });

  const lastAttested = events
    .filter(
      (e) =>
        e.kind === "attested" &&
        e.indexed !== false &&
        !ledgerLagging &&
        !isExpiredByLedgerTime(e),
    )
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  if (lastAttested) {
    const staleRevision = revisions
      .filter((r) => r.version > lastAttested.recordVersion)
      .sort((a, b) => a.version - b.version)[0];
    if (staleRevision)
      entries.push(
        entry(
          "stale_after_edit",
          staleRevision.at,
          staleRevision.version,
          null,
        ),
      );
  }

  return entries.sort((a, b) => a.at.localeCompare(b.at));
}
