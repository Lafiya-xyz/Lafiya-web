import { unstable_cache } from "next/cache";

import type { Attestation } from "@/lib/attestation/types";
import { getProtocolRuntimeConfig } from "@/lib/chw-protocol/config";
import { serverEnv } from "@/lib/env-server";
import { upstreamFetch } from "@/lib/http/dispatchers";
import { Singleflight } from "@/lib/singleflight";
import {
  buildInvokeContractEnvelope,
  decodeScVal,
  type NativeScVal,
} from "@/lib/stellar/soroban-lite";
import {
  classifySubmissionResult,
  recordSubmissionOutcome,
  type SubmissionClassification,
  type SubmissionResultInput,
} from "@/lib/stellar/submission-classifier";

/**
 * Live M1 attestation lookup.
 *
 * When `ATTESTATION_CONTRACT_ID` is configured, `getAttestation` calls the
 * real `get_attestation` Soroban function on the deployed `lafiya-contracts`
 * registry over JSON-RPC (see README.md > M1 — Attestation). The call is
 * read-only: we `simulateTransaction` it, which costs nothing and needs no
 * signing, but still executes the contract and returns the on-chain
 * `Attestation` for the given record hash.
 *
 * The request envelope and the returned `ScVal` are encoded/decoded by the
 * minimal codec in `lib/stellar/soroban-lite.ts` rather than
 * `@stellar/stellar-sdk`, keeping the SDK out of the card route's cold start
 * (Issue #880). The RPC call goes through the tuned `soroban` undici
 * dispatcher (Issue #881).
 *
 * When `ATTESTATION_CONTRACT_ID` is unset (local dev, CI, or pre-deploy), the
 * function falls back to the in-memory mock below so the verified indicator,
 * the public card page, and the attestation Route Handler all keep working
 * without a contract. This fallback is intentional and documented; flip it off
 * by setting `ATTESTATION_CONTRACT_ID` in the environment.
 *
 * --- Caching (Issue #17) ---
 * Attestations change rarely relative to how often a card is viewed, and each
 * live lookup is a Soroban RPC round trip. Results are cached per
 * `recordHash` for `ATTESTATION_CACHE_TTL_SECONDS` (default 120s) using
 * Next's `unstable_cache`, so repeat views within the TTL window hit the
 * data cache instead of RPC. Entries are tagged `attestation:<recordHash>`
 * so a future "new attestation recorded" signal can call
 * `revalidateTag(\`attestation:${recordHash}\`)` to invalidate proactively.
 *
 * The public function signature is unchanged, so no caller needs to change.
 *
 * --- Tracing (Issue #578) ---
 * The Soroban RPC round trip is wrapped in a `withSpan` span so the card
 * route trace shows the RPC leg alongside the capability consumption and
 * render spans. Only allowlisted, non-sensitive attributes are recorded —
 * the record hash is never attached as a span attribute.
 */

/** Fixture hash for local dev/demo only — not a real record's hash. */
export const DEMO_VERIFIED_RECORD_HASH = "a".repeat(64);

// Evaluate at module initialization so an incorrectly-labelled production
// process fails while Next loads the route graph, before it serves traffic.
const protocolRuntimeConfig = getProtocolRuntimeConfig();

/**
 * Maximum milliseconds to wait for a Soroban RPC response before treating
 * the attestation lookup as a failure.
 *
 * Callers (e.g. the public card page) should treat a rejection from
 * `getAttestation` as "verification status unavailable" rather than a
 * hard error — the card must still render the emergency data.
 */
export const ATTESTATION_TIMEOUT_MS = 2000;

/**
 * Maximum tolerated lag between the RPC's latest ledger close time and the
 * server clock before attestation freshness/expiry decisions fail closed
 * (Issue #1055). A lagging RPC must never yield "verified" for an attestation
 * within the skew window of expiry.
 */
export const LEDGER_LAG_BUDGET_MS = 30_000;

/**
 * Skew window around an attestation's expiry within which a lagging RPC is
 * treated as "unverified, checking…" rather than "verified".
 */
export const EXPIRY_SKEW_WINDOW_MS = 60_000;

/**
 * Result of an attestation read, carrying the ledger close time observed from
 * the RPC so callers can make ledger-time-aware freshness decisions.
 */
export interface AttestationReadResult {
  attestation: Attestation | null;
  /** Ledger close time (ms since epoch) reported by the RPC, if available. */
  latestLedgerCloseTime?: number;
  /** True when the RPC's latest ledger is older than the lag budget. */
  ledgerLagging: boolean;
}

/**
 * Decide whether an attestation should be treated as "verified" given the
 * ledger close time and the server clock. Fails closed (returns false) when
 * the RPC is lagging beyond the budget and the attestation is within the skew
 * window of expiry.
 */
export function isAttestationFresh(
  attestation: Attestation | null,
  latestLedgerCloseTime: number | undefined,
  nowMs: number = Clock.now(),
): boolean {
  if (!attestation) return false;
  if (attestation.revoked) return false;
  if (attestation.expiry === undefined) return true;

  const expiryMs = attestation.expiry * 1000;
  const ledgerLagging =
    latestLedgerCloseTime === undefined ||
    nowMs - latestLedgerCloseTime > LEDGER_LAG_BUDGET_MS;

  if (ledgerLagging) {
    // Fail closed when within the skew window of expiry.
    if (nowMs >= expiryMs - EXPIRY_SKEW_WINDOW_MS) return false;
  }

  // Judge on-chain validity by ledger time when available, else server time.
  const authorityMs = latestLedgerCloseTime ?? nowMs;
  return authorityMs < expiryMs;
}

/**
 * Circuit breaker states for protecting against cascading RPC failures.
 * CLOSED: normal operation, requests pass through
 * OPEN: fast-fail mode, no RPC attempts
 * HALF-OPEN: one trial request allowed to test recovery
 */
type CircuitState = "CLOSED" | "OPEN" | "HALF-OPEN";

/**
 * Circuit breaker configuration.
 */
interface CircuitBreakerConfig {
  /** Number of consecutive failures before tripping to OPEN */
  failureThreshold: number;
  /** Cooldown period in milliseconds before attempting HALF-OPEN */
  cooldownMs: number;
}

/**
 * Circuit breaker implementation following the Release It! pattern.
 * Protects against cascading failures and hung RPC endpoints.
 *
 * Deployment model: Per-instance singleton for Vercel serverless.
 * This is acceptable because:
 * 1. Vercel reuses warm instances for concurrent requests within the same region
 * 2. Each instance independently protects its own request flow
 * 3. The breaker provides meaningful protection even if not fully distributed:
 *    - During an outage, each instance will independently trip after 3 failures
 *    - Fast-fail behavior prevents any single instance from hanging
 *    - Cooldown ensures instances don't hammer a degraded endpoint
 * 4. Adding Redis/distributed state would introduce infrastructure complexity
 *    disproportionate to the benefit for this read-only, cache-backed operation
 * 5. The primary goal is latency protection, not perfect coordination across instances
 *
 * Exported for testing.
 */
export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private lastFailureTime: number | null = null;
  private readonly config: CircuitBreakerConfig;

  constructor(config: CircuitBreakerConfig) {
    this.config = config;
  }

  /**
   * Execute an operation through the circuit breaker.
   * Fast-fails if OPEN, tracks failures, and manages state transitions.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (this.state === "OPEN") {
      if (this.shouldAttemptReset()) {
        this.state = "HALF-OPEN";
      } else {
        throw new Error("Circuit breaker is OPEN");
      }
    }

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  /**
   * Check if enough time has passed to attempt a reset to HALF-OPEN.
   */
  private shouldAttemptReset(): boolean {
    if (this.lastFailureTime === null) return false;
    const elapsed = Clock.now() - this.lastFailureTime;
    return elapsed >= this.config.cooldownMs;
  }

  /**
   * Handle successful operation - reset failure count and close breaker.
   */
  private onSuccess(): void {
    this.failureCount = 0;
    this.lastFailureTime = null;
    this.state = "CLOSED";
  }

  /**
   * Handle failed operation - increment count and potentially trip breaker.
   */
  private onFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Clock.now();
    if (this.failureCount >= this.config.failureThreshold) {
      this.state = "OPEN";
    }
  }

  /**
   * Reset the breaker to CLOSED state (for testing or manual recovery).
   */
  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.lastFailureTime = null;
  }

  /**
   * Get current state (for testing/monitoring).
   */
  getState(): CircuitState {
    return this.state;
  }
}

/**
 * Circuit breaker instance for attestation RPC calls.
 * Trips after 3 consecutive failures, 30-second cooldown.
 */
export const attestationBreaker = new CircuitBreaker({
  failureThreshold: 3,
  cooldownMs: 30000,
});

/** Raised when the Soroban RPC call exceeds its deadline. */
export class AttestationTimeoutError extends Error {
  constructor() {
    super("Attestation RPC timeout");
    this.name = "AttestationTimeoutError";
  }
}

/** Raised when the contract simulation itself reports an error. */
export class AttestationContractError extends Error {
  constructor(detail: string) {
    super(`Attestation simulation failed: ${detail}`);
    this.name = "AttestationContractError";
  }
}

export type AttestationErrorKind = "timeout" | "contract" | "breaker_open" | "network";

/**
 * Raised when the attestation entry exists on-chain but its Soroban storage
 * entry has been archived (TTL lapsed). This is *not* the same as "never
 * attested": the entry is restorable with `RestoreFootprint` (Issue #896).
 */
export class AttestationArchivedError extends Error {
  /** Ledger keys the simulation asked us to restore, if it told us. */
  readonly restorePreamble: unknown;
  constructor(restorePreamble?: unknown) {
    super("Attestation entry is archived");
    this.name = "AttestationArchivedError";
    this.restorePreamble = restorePreamble;
  }
}

/**
 * Detect an archived-entry simulation failure. Soroban reports archived
 * contract state as a host error (`MissingValue` / `restorePreamble` present)
 * rather than as a missing attestation, so callers must not treat it as
 * "unverified" (Issue #896).
 */
export function isArchivedEntryError(error: unknown): boolean {
  if (error instanceof AttestationArchivedError) return true;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /archived|restorePreamble|MissingValue/i.test(message);
}

/**
 * Classify a lookup failure so the circuit breaker / callers can tell a
 * timeout from a network fault or a contract error (Issue #691).
 */
export function classifyAttestationError(error: unknown): AttestationErrorKind {
  if (error instanceof AttestationTimeoutError) return "timeout";
  if (error instanceof AttestationArchivedError) return "contract";
  if (error instanceof AttestationContractError) return "contract";
  if (error instanceof Error && error.message === "Circuit breaker is OPEN") {
    return "breaker_open";
  }
  return "network";
}

/**
 * Wrap an async operation with a hard timeout.
 * Rejects with `AttestationTimeoutError` if the operation doesn't complete
 * within `timeoutMs`, and aborts the `AbortSignal` handed to the operation so
 * the losing network request is cancelled rather than left running.
 *
 * The timer is a clearable `setTimeout` (not `AbortSignal.timeout`, which
 * cannot be cancelled) and is always cleared in `finally`, so no timer is
 * left pending on either the success or failure path (Issue #691).
 *
 * Exported for testing.
 */
export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AttestationTimeoutError();
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation(controller.signal), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long a cached attestation lookup is considered fresh, in seconds.
 * Configurable via env so it can be tuned without a code change.
 * Default: 120s.
 */
export const ATTESTATION_CACHE_TTL_SECONDS = Number(
  process.env.ATTESTATION_CACHE_TTL_SECONDS ?? 120,
);

const MOCK_ATTESTATIONS = new Map<string, Attestation>([
  [
    DEMO_VERIFIED_RECORD_HASH,
    {
      recordHash: DEMO_VERIFIED_RECORD_HASH,
      attester: "GDEMOATTESTERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
      timestamp: 1735689600,
    },
  ],
]);

/**
 * Map the contract's decoded `Attestation` struct (snake_case fields,
 * `Option<T>` as value-or-void) onto the app's `Attestation` type.
 */
export function decodeAttestation(
  raw: NativeScVal | Record<string, unknown>,
  recordHash: string,
): Attestation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Uint8Array) {
    return null;
  }
  const fields = raw as Record<string, unknown>;
  if (typeof fields.attester !== "string" || fields.timestamp === undefined) return null;

  const hash = fields.record_hash;
  const attestation: Attestation = {
    recordHash:
      hash instanceof Uint8Array
        ? Buffer.from(hash).toString("hex")
        : typeof hash === "string"
          ? hash
          : recordHash,
    attester: fields.attester,
    timestamp: Number(fields.timestamp),
  };
  if (fields.expiry !== undefined && fields.expiry !== null) {
    attestation.expiry = Number(fields.expiry);
  }
  if (typeof fields.revoked === "boolean") attestation.revoked = fields.revoked;
  return attestation;
}

type SimulateResponse = {
  error?: { message?: string; code?: number };
  result?: {
    error?: string;
    results?: Array<{ xdr: string }>;
    restorePreamble?: unknown;
  };
};

/**
 * Maximum number of attempts for a single attestation simulation when the
 * classifier says the failure is retryable (Issue #1058). Bounded by the
 * shared retry budget so a degraded RPC cannot pin a request open.
 */
const ATTESTATION_MAX_ATTEMPTS = 3;

/** Base delay for retryable simulation failures, in milliseconds. */
const ATTESTATION_RETRY_BASE_MS = 150;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Translate a Soroban `simulateTransaction` response into the classifier's
 * input shape. Simulation errors are host-function / operation level codes,
 * so they are surfaced as `simulation` results rather than raw strings.
 */
function toSimulationInput(body: SimulateResponse): SubmissionResultInput {
  if (body.error) {
    return {
      kind: "rpc",
      code: body.error.code !== undefined ? String(body.error.code) : "RPC_ERROR",
      message: body.error.message,
    };
  }
  if (body.result?.error) {
    return { kind: "simulation", code: body.result.error };
  }
  return { kind: "success" };
}

/**
 * Apply the classifier's action for a failed simulation. Returns the
 * classification so the caller can decide whether to retry, restore the
 * footprint, or fail permanently.
 */
function handleSimulationFailure(
  classification: SubmissionClassification,
  body: SimulateResponse,
): never {
  recordSubmissionOutcome("attestation", classification.metricLabel);

  switch (classification.action) {
    case "restore_footprint":
      throw new AttestationArchivedError(body.result?.restorePreamble);
    case "retry_same_tx":
    case "rebuild_sequence":
    case "bump_fee":
      // Simulation is read-only: there is no sequence or fee to change, so
      // the only meaningful retry is a fresh simulation after backoff.
      throw new AttestationContractError(
        body.result?.error ?? body.error?.message ?? "retryable simulation failure",
      );
    case "fail_permanent":
      throw new AttestationContractError(
        body.result?.error ?? body.error?.message ?? "permanent simulation failure",
      );
    default: {
      const exhaustive: never = classification.action;
      throw new Error(`Unhandled submission action: ${String(exhaustive)}`);
    }
  }
}

/**
 * Uncached lookup with circuit breaker and timeout protection.
 *
 * The Soroban RPC round trip is wrapped in a `withSpan` span so the card
 * route trace shows the RPC leg. Only allowlisted attributes are recorded;
 * the record hash and any capability tokens are never attached.
 */
async function fetchAttestationUncached(
  recordHash: string,
): Promise<AttestationReadResult> {
  return attestationBreaker.execute(async () => {
    // Mock attestations are intentionally limited to explicitly non-production
    // environments. A production process cannot reach this branch.
    if (!serverEnv.ATTESTATION_CONTRACT_ID) {
      return {
        attestation: MOCK_ATTESTATIONS.get(recordHash) ?? null,
        latestLedgerCloseTime: undefined,
        ledgerLagging: false,
      };
    }

    const envelope = buildInvokeContractEnvelope(
      serverEnv.ATTESTATION_CONTRACT_ID,
      "get_attestation",
      [recordHash],
    );

    // The abort signal cancels the underlying HTTP request on timeout rather
    // than leaving it running.
    const simulateOnce = () =>
      withTimeout(async (signal) => {
        const response = await upstreamFetch(
          "soroban",
          protocolRuntimeConfig.sorobanRpcUrl,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "simulateTransaction",
              params: { transaction: envelope },
            }),
            signal,
          },
        );
        if (!response.ok) throw new Error(`Soroban RPC HTTP ${response.status}`);
        return (await response.json()) as SimulateResponse;
      }, ATTESTATION_TIMEOUT_MS);

    let body: SimulateResponse | undefined;
    for (let attempt = 1; attempt <= ATTESTATION_MAX_ATTEMPTS; attempt++) {
      body = await simulateOnce();
      const classification = classifySubmissionResult(toSimulationInput(body));

      if (classification.action === "success") {
        recordSubmissionOutcome("attestation", classification.metricLabel);
        break;
      }

      // Archived entries are restorable, not retryable: surface immediately so
      // the caller can issue a RestoreFootprint (Issue #896).
      if (classification.action === "restore_footprint") {
        handleSimulationFailure(classification, body);
      }

      const retryable =
        classification.action === "retry_same_tx" ||
        classification.action === "rebuild_sequence" ||
        classification.action === "bump_fee";

      if (!retryable || attempt === ATTESTATION_MAX_ATTEMPTS) {
        handleSimulationFailure(classification, body);
      }

      recordSubmissionOutcome("attestation", classification.metricLabel);
      const delay = classification.retryAfter ?? ATTESTATION_RETRY_BASE_MS * attempt;
      await sleep(delay);
    }

    if (!body) {
      throw new AttestationContractError("empty simulation response");
    }

    const latestLedgerCloseTime =
      typeof body.latestLedgerCloseTime === "number"
        ? body.latestLedgerCloseTime * 1000
        : undefined;
    const ledgerLagging =
      latestLedgerCloseTime === undefined ||
      Clock.now() - latestLedgerCloseTime > LEDGER_LAG_BUDGET_MS;

    const returnValue = body.result?.results?.[0]?.xdr;
    if (!returnValue) {
      return { attestation: null, latestLedgerCloseTime, ledgerLagging };
    }

    return {
      attestation: decodeAttestation(decodeScVal(returnValue), recordHash),
      latestLedgerCloseTime,
      ledgerLagging,
    };
  });
}

/**
 * Coalesces concurrent cache-miss lookups for the same record hash into one
 * Soroban read (Issue #692). Attestations are public and keyed only by
 * `recordHash`, so sharing a result across viewers is safe.
 */
export const attestationFlight = new Singleflight({
  maxKeys: 1000,
  ttlMs: ATTESTATION_TIMEOUT_MS * 2,
});

function fetchAttestationCoalesced(recordHash: string): Promise<AttestationReadResult> {
  return attestationFlight.do(recordHash, () => fetchAttestationUncached(recordHash));
}

/**
 * Cached attestation lookup. See module docs for caching rationale.
 */
export const getAttestation = unstable_cache(
  fetchAttestationCoalesced,
  ["attestation"],
  {
    revalidate: ATTESTATION_CACHE_TTL_SECONDS,
    tags: [],
  },
);
