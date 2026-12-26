/**
 * Mirrors the planned Soroban Attestation struct (README.md > Soroban Smart
 * Contract Layer). Never carries patient data — only a hash, an attester
 * identity, and a timestamp.
 */
export type Attestation = {
  recordHash: string;
  /** Stellar address of the allowlisted health worker who attested. */
  attester: string;
  /** Unix seconds. */
  timestamp: number;
  /** Optional expiry timestamp (Unix seconds). */
  expiry?: number;
  /** Optional revocation flag. */
  revoked?: boolean;
  /**
   * Canonicalization version the recordHash was computed under (issue #1052).
   * Absent on attestations made before versioning; those are v1.
   */
  canonicalizationVersion?: number;
};

/**
 * Time authority rule (see docs/ledger-aware-attestation-consistency.md):
 *
 * - On-chain validity (expiry, revocation) is judged by **ledger time**, i.e.
 *   the close time of the latest ledger observed from the RPC.
 * - Off-chain policy (rate limits, audit retention, UI copy) is judged by
 *   **server time**, obtained exclusively through the {@link Clock}
 *   abstraction, with an explicit skew budget.
 *
 * Mixing `Date.now()`, Postgres `now()` and ledger close times near a boundary
 * makes the UI badge and the audit decision disagree. Every decision must
 * therefore name exactly one authority and bound its tolerance explicitly.
 */

/** Milliseconds since the Unix epoch. */
export type UnixMs = number;

/** Seconds since the Unix epoch. */
export type UnixSeconds = number;

/**
 * Single source of "now" for off-chain policy decisions.
 *
 * Implementations must be injectable so tests can simulate clock drift
 * without touching global state. Raw `Date.now()` is banned in
 * `lib/attestation` and `lib/stellar` (see the lint rule in
 * `.eslintrc` / `eslint.config.*`).
 */
export interface Clock {
  /** Current server wall-clock time in milliseconds since the Unix epoch. */
  nowMs(): UnixMs;
  /** Current server wall-clock time in seconds since the Unix epoch. */
  nowSeconds(): UnixSeconds;
}

/**
 * Default production clock. This is the only place in `lib/attestation` that
 * is permitted to read the host clock, and it is wrapped so callers depend on
 * the {@link Clock} interface rather than on `Date` directly.
 */
export const systemClock: Clock = {
  nowMs: () => new Date().getTime(),
  nowSeconds: () => Math.floor(new Date().getTime() / 1000),
};

/**
 * Maximum tolerated difference between server wall-clock time and ledger
 * close time before a decision is considered ambiguous. Beyond this budget we
 * fail closed rather than guess.
 */
export const CLOCK_SKEW_BUDGET_MS = 30_000;

/** Same budget expressed in seconds, for ledger-time comparisons. */
export const CLOCK_SKEW_BUDGET_SECONDS = CLOCK_SKEW_BUDGET_MS / 1000;

/**
 * Maximum tolerated staleness of the RPC's latest ledger close time relative
 * to server time. A lagging RPC (more than this far behind) must never yield
 * "verified" for an attestation within the skew window of expiry.
 */
export const RPC_LEDGER_LAG_BUDGET_MS = 30_000;

/** Same lag budget expressed in seconds. */
export const RPC_LEDGER_LAG_BUDGET_SECONDS = RPC_LEDGER_LAG_BUDGET_MS / 1000;

/**
 * Freshness/expiry verdict shared by the UI badge and the audit decision so
 * the two can never disagree for the same inputs.
 *
 * - `verified`: within expiry, judged by ledger time, and the RPC ledger is
 *   fresh enough to trust.
 * - `expired`: ledger time is past the attestation expiry.
 * - `revoked`: the attestation carries a revocation flag.
 * - `unverified-checking`: fail-closed state. The RPC's latest ledger is older
 *   than the lag budget, or no ledger close time is available, so we cannot
 *   safely judge expiry. UI renders "unverified, checking…".
 */
export type AttestationFreshness =
  | 'verified'
  | 'expired'
  | 'revoked'
  | 'unverified-checking';

/** Human-readable label for the fail-closed state. */
export const UNVERIFIED_CHECKING_LABEL = 'unverified, checking…';

/**
 * Attestation as read from the chain, together with the ledger context needed
 * to judge expiry against ledger time rather than server time.
 */
export type AttestationRead = Attestation & {
  /**
   * Close time (Unix seconds) of the latest ledger observed from the RPC when
   * this attestation was read. `undefined` when the RPC did not report one,
   * which forces the fail-closed `unverified-checking` state.
   */
  latestLedgerCloseTime?: UnixSeconds;
  /**
   * Server wall-clock time (Unix seconds) at which the read was performed,
   * captured via {@link Clock}. Used only for off-chain policy and for
   * detecting a lagging RPC — never for expiry.
   */
  observedAt?: UnixSeconds;
};

/** Inputs to a freshness decision. Both UI and audit must pass the same value. */
export type FreshnessInput = {
  attestation: AttestationRead;
  /** Server time, from {@link Clock}. */
  nowSeconds: UnixSeconds;
  /** Optional overrides for tests; default to the module budgets. */
  skewBudgetSeconds?: number;
  lagBudgetSeconds?: number;
};

/**
 * True when the RPC's latest ledger close time is too far behind server time
 * to trust for an expiry decision.
 */
export function isRpcLagging(
  latestLedgerCloseTime: UnixSeconds | undefined,
  nowSeconds: UnixSeconds,
  lagBudgetSeconds: number = RPC_LEDGER_LAG_BUDGET_SECONDS,
): boolean {
  if (latestLedgerCloseTime === undefined || !Number.isFinite(latestLedgerCloseTime)) {
    return true;
  }
  return nowSeconds - latestLedgerCloseTime > lagBudgetSeconds;
}

/**
 * Single freshness decision used by both the UI badge and the audit log.
 *
 * Expiry is computed against **ledger time** (`latestLedgerCloseTime`). When
 * the ledger is lagging beyond the lag budget, or no ledger close time is
 * available, the decision fails closed to `unverified-checking` — including
 * for attestations within the skew window of expiry.
 */
export function decideFreshness(input: FreshnessInput): AttestationFreshness {
  const { attestation, nowSeconds } = input;
  const lagBudgetSeconds = input.lagBudgetSeconds ?? RPC_LEDGER_LAG_BUDGET_SECONDS;

  if (attestation.revoked === true) {
    return 'revoked';
  }

  const ledgerTime = attestation.latestLedgerCloseTime;
  if (isRpcLagging(ledgerTime, nowSeconds, lagBudgetSeconds)) {
    // Fail closed: we cannot trust ledger time, so we must not claim "verified".
    return 'unverified-checking';
  }

  if (attestation.expiry === undefined) {
    return 'verified';
  }

  // Expiry is judged by ledger time, never by server wall-clock time.
  return (ledgerTime as UnixSeconds) >= attestation.expiry ? 'expired' : 'verified';
}

/** Convenience wrapper: decide freshness using the supplied {@link Clock}. */
export function decideFreshnessWithClock(
  attestation: AttestationRead,
  clock: Clock = systemClock,
  overrides?: { skewBudgetSeconds?: number; lagBudgetSeconds?: number },
): AttestationFreshness {
  return decideFreshness({
    attestation,
    nowSeconds: clock.nowSeconds(),
    ...overrides,
  });
}

/** UI badge label for a freshness verdict. */
export function freshnessLabel(freshness: AttestationFreshness): string {
  switch (freshness) {
    case 'verified':
      return 'verified';
    case 'expired':
      return 'expired';
    case 'revoked':
      return 'revoked';
    case 'unverified-checking':
      return UNVERIFIED_CHECKING_LABEL;
  }
}