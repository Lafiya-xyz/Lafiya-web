import "server-only";

import { ProtocolError, type TrustState } from "./types";
import { withIdempotency } from "@/lib/idempotency/withIdempotency";

export type VerificationRequestStatus =
  | "pending" | "leased" | "submitted" | "confirming" | "completed" | "failed" | "expired";

/** Public, non-clinical projection used by CHW and patient clients. */
export type VerificationStatus = "requested" | "processing" | "verified" | "failed";

/**
 * Reference model of the CHW verification intent state machine.
 *
 * The model is intentionally pure and side-effect free so it can be driven by
 * property-based tests (fast-check model-based testing) as well as by the
 * runtime projection below. It encodes the allowed commands and the invariants
 * that must hold after every transition:
 *
 *  - no double settlement: a request may only reach `completed` once;
 *  - terminal states (`completed`, `failed`, `expired`) are absorbing;
 *  - every transition is one of the explicitly allowed edges.
 */
export type VerificationCommand =
  | "create"
  | "attest-observed"
  | "finalize"
  | "invalidate"
  | "quarantine"
  | "release"
  | "settle";

export const TERMINAL_VERIFICATION_STATUSES: readonly VerificationRequestStatus[] = [
  "completed",
  "failed",
  "expired",
];

export function isTerminalVerificationStatus(status: VerificationRequestStatus): boolean {
  return TERMINAL_VERIFICATION_STATUSES.includes(status);
}

/** Allowed command transitions for the verification intent state machine. */
const VERIFICATION_TRANSITIONS: Record<
  VerificationRequestStatus,
  Partial<Record<VerificationCommand, VerificationRequestStatus>>
> = {
  pending: {
    "attest-observed": "leased",
    invalidate: "failed",
    quarantine: "failed",
    settle: "completed",
  },
  leased: {
    finalize: "submitted",
    invalidate: "failed",
    quarantine: "failed",
    release: "pending",
    settle: "completed",
  },
  submitted: {
    finalize: "confirming",
    invalidate: "failed",
    quarantine: "failed",
    settle: "completed",
  },
  confirming: {
    finalize: "completed",
    invalidate: "failed",
    quarantine: "failed",
    settle: "completed",
  },
  completed: {},
  failed: {},
  expired: {},
};

/**
 * Apply a command to a status, returning the next status or `null` when the
 * command is not allowed from the current state. Terminal states are absorbing
 * and therefore never yield a next status.
 */
export function applyVerificationCommand(
  status: VerificationRequestStatus,
  command: VerificationCommand,
): VerificationRequestStatus | null {
  if (isTerminalVerificationStatus(status)) return null;
  return VERIFICATION_TRANSITIONS[status][command] ?? null;
}

/**
 * Invariant check used by the model-based tests after every command.
 * Returns a list of violated invariant names (empty when the state is valid).
 */
export function checkVerificationInvariants(
  status: VerificationRequestStatus,
  settledCount: number,
): string[] {
  const violations: string[] = [];
  if (settledCount > 1) violations.push("no-double-settlement");
  if (isTerminalVerificationStatus(status) && settledCount > 1) {
    violations.push("terminal-absorbing");
  }
  return violations;
}

export function projectVerificationStatus(
  status: VerificationRequestStatus,
  trustState?: TrustState,
  now = new Date(),
  leaseExpiresAt?: string | null,
): VerificationStatus {
  if (status === "completed" || trustState === "verified") return "verified";
  if (status === "failed" || status === "expired" || trustState === "expired" || trustState === "revoked" || trustState === "conflicted") return "failed";
  if (status === "leased" && leaseExpiresAt && Date.parse(leaseExpiresAt) <= now.getTime()) return "failed";
  if (status === "leased" || status === "submitted" || status === "confirming" || trustState === "submitted" || trustState === "confirming") return "processing";
  return "requested";
}

export function assertCurrentRecordHash(expected: string, actual: string) {
  if (!/^[0-9a-f]{64}$/i.test(expected) || expected.toLowerCase() !== actual.toLowerCase()) {
    throw new ProtocolError("REQUEST_NOT_CURRENT");
  }
}

export function assertTransactionHash(value: string) {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new ProtocolError("INVALID_INTENT");
  return value.toLowerCase();
}

/**
 * Durable workflow definition for the CHW verification visit lifecycle (#970).
 *
 * The pure state machine above remains the reference model. This section wraps
 * each command as an idempotent activity so the workflow can be replayed by the
 * durable engine after a worker/function restart without double-applying
 * effects (attestation, hold, payout). Every activity is keyed by
 * `(workflowId, step)` so retries and mid-flight resumes are safe.
 *
 * PHI is never read here directly: activities receive purpose-specific
 * projections from `lib/phi/` (e.g. the CHW verification view) rather than
 * querying PHI tables (#972).
 */

export type VerificationWorkflowStep =
  | "create"
  | "attest-observed"
  | "finalize"
  | "settle"
  | "invalidate"
  | "quarantine"
  | "release";

/** Ordered happy-path steps; compensation runs in reverse on failure. */
export const VERIFICATION_WORKFLOW_STEPS: readonly VerificationWorkflowStep[] = [
  "create",
  "attest-observed",
  "finalize",
  "settle",
];

/** Steps whose effects must be explicitly compensated on abort. */
export const COMPENSABLE_VERIFICATION_STEPS: readonly VerificationWorkflowStep[] = [
  "attest-observed",
  "finalize",
  "settle",
];

/** Non-clinical projection consumed by the workflow (from `lib/phi/`). */
export interface VerificationWorkflowInput {
  requestId: string;
  /** CHW verification view projection; never raw PHI columns. */
  verificationView: {
    requestId: string;
    trustState?: TrustState;
    leaseExpiresAt?: string | null;
  };
}

/**
 * Per-step durable record. `attempt` is the generation counter that makes the
 * activity idempotency key unique per attempt; `intent` is written *before* the
 * side effect and `completed` *after* it, so a crash at any point is
 * recoverable: an `intent` without `completed` is an uncertain step that must
 * be compensated (never reported as complete).
 */
export interface VerificationStepRecord {
  step: VerificationWorkflowStep;
  attempt: number;
  intent: boolean;
  completed: boolean;
  compensated: boolean;
}

export type VerificationWorkflowPhase = "running" | "compensating" | "compensated";

export interface VerificationWorkflowState {
  requestId: string;
  status: VerificationRequestStatus;
  settledCount: number;
  /** Steps that have completed; used to resume mid-flight. */
  completedSteps: VerificationWorkflowStep[];
  /** Steps that were compensated after an abort. */
  compensatedSteps: VerificationWorkflowStep[];
  /** Durable per-step records (intent/completion/compensation). */
  steps: Partial<Record<VerificationWorkflowStep, VerificationStepRecord>>;
  /** Compensation state machine phase. */
  phase: VerificationWorkflowPhase;
  /** Last compensation error, kept visible to operators until resolved. */
  compensationError?: string | null;
}

export interface VerificationWorkflowDeps {
  /** Persists the workflow state so it survives worker restarts. */
  loadState: (requestId: string) => Promise<VerificationWorkflowState | null>;
  saveState: (state: VerificationWorkflowState) => Promise<void>;
  /** Applies the side effect for a step (attestation, hold, payout, ...). */
  runStep: (
    step: VerificationWorkflowStep,
    input: VerificationWorkflowInput,
    context: VerificationActivityContext,
  ) => Promise<void>;
  /** Reverses the side effect for a compensable step. */
  compensateStep: (
    step: VerificationWorkflowStep,
    input: VerificationWorkflowInput,
    context: VerificationActivityContext,
  ) => Promise<void>;
  /** Publishes workflow outcomes (completed/compensated/failed) to the outbox. */
  publishOutcome?: (event: VerificationWorkflowOutcome) => Promise<void>;
  /** Time and randomness are injected so activities are deterministic in tests. */
  now?: () => Date;
  random?: () => number;
}

/** Activity context: time and randomness are always supplied as inputs. */
export interface VerificationActivityContext {
  now: Date;
  random: number;
}

/** Builds the activity context from injected deps (never reads the clock directly). */
export function activityContext(deps: VerificationWorkflowDeps): VerificationActivityContext {
  const now = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  return { now: now(), random: random() };
}

export interface VerificationWorkflowOutcome {
  requestId: string;
  status: VerificationRequestStatus;
  phase: VerificationWorkflowPhase;
  completedSteps: VerificationWorkflowStep[];
  compensatedSteps: VerificationWorkflowStep[];
  at: string;
}

function initialState(requestId: string): VerificationWorkflowState {
  return {
    requestId,
    status: "pending",
    settledCount: 0,
    completedSteps: [],
    compensatedSteps: [],
    steps: {},
    phase: "running",
    compensationError: null,
  };
}

/** Activity-level idempotency key: workflow id + step + attempt generation. */
export function verificationActivityKey(
  requestId: string,
  step: VerificationWorkflowStep,
  attempt: number,
  kind: "run" | "compensate" = "run",
): string {
  return `verification:${requestId}:${step}:${kind}:${attempt}`;
}

function stepRecord(
  state: VerificationWorkflowState,
  step: VerificationWorkflowStep,
): VerificationStepRecord {
  return (
    state.steps[step] ?? { step, attempt: 0, intent: false, completed: false, compensated: false }
  );
}

function withStep(
  state: VerificationWorkflowState,
  record: VerificationStepRecord,
): VerificationWorkflowState {
  return { ...state, steps: { ...state.steps, [record.step]: record } };
}

/**
 * Advances the workflow by one step, idempotently. Returns the updated state.
 *
 * Ordering guarantees (crash-safe at every boundary):
 *  1. record intent (attempt generation bumped) and save;
 *  2. run the side effect under an activity key of (requestId, step, attempt);
 *  3. record completion and save.
 * A replay that finds an intent without completion treats the step as
 * uncertain and does not report it complete.
 */
export async function advanceVerificationWorkflow(
  input: VerificationWorkflowInput,
  step: VerificationWorkflowStep,
  deps: VerificationWorkflowDeps,
): Promise<VerificationWorkflowState> {
  let state = (await deps.loadState(input.requestId)) ?? initialState(input.requestId);

  const existing = stepRecord(state, step);
  if (existing.completed) return state;
  if (existing.compensated) {
    // Documented rule: a compensated step is never re-run by a resume.
    throw new ProtocolError("INVALID_INTENT");
  }

  const next = applyVerificationCommand(state.status, step);
  if (next === null) {
    throw new ProtocolError("INVALID_INTENT");
  }

  const attempt = existing.attempt + 1;
  const intentRecord: VerificationStepRecord = {
    ...existing,
    attempt,
    intent: true,
    completed: false,
  };
  state = withStep(state, intentRecord);
  await deps.saveState(state);

  const context = activityContext(deps);
  await withIdempotency(
    { key: verificationActivityKey(input.requestId, step, attempt), scope: "chw-verification-workflow" },
    async () => {
      await deps.runStep(step, input, context);
    },
  );

  const settledCount = step === "settle" ? state.settledCount + 1 : state.settledCount;
  const violations = checkVerificationInvariants(next, settledCount);
  if (violations.length > 0) throw new ProtocolError("INVALID_INTENT");

  const completedRecord: VerificationStepRecord = { ...intentRecord, completed: true };
  const updated: VerificationWorkflowState = {
    ...withStep(state, completedRecord),
    status: next,
    settledCount,
    completedSteps: state.completedSteps.includes(step)
      ? state.completedSteps
      : [...state.completedSteps, step],
  };
  await deps.saveState(updated);
  return updated;
}

/**
 * Steps that may have had a side effect applied: completed steps plus any step
 * with a recorded intent that never completed (uncertain after a crash).
 */
function stepsNeedingCompensation(state: VerificationWorkflowState): VerificationWorkflowStep[] {
  const candidates = new Set<VerificationWorkflowStep>(state.completedSteps);
  for (const record of Object.values(state.steps)) {
    if (record && record.intent && !record.compensated) candidates.add(record.step);
  }
  return [...candidates]
    .filter((step) => COMPENSABLE_VERIFICATION_STEPS.includes(step))
    .filter((step) => !state.compensatedSteps.includes(step))
    .reverse();
}

async function publishOutcome(
  deps: VerificationWorkflowDeps,
  state: VerificationWorkflowState,
): Promise<void> {
  if (!deps.publishOutcome) return;
  const now = deps.now ?? (() => new Date());
  await deps.publishOutcome({
    requestId: state.requestId,
    status: state.status,
    phase: state.phase,
    completedSteps: state.completedSteps,
    compensatedSteps: state.compensatedSteps,
    at: now().toISOString(),
  });
}

/**
 * Runs the full happy-path workflow, resuming from persisted state so a worker
 * restart mid-flight continues where it left off. On failure, compensable
 * steps (including uncertain ones) are reversed in reverse order through a
 * compensating -> compensated state machine before rethrowing.
 */
export async function runVerificationWorkflow(
  input: VerificationWorkflowInput,
  deps: VerificationWorkflowDeps,
): Promise<VerificationWorkflowState> {
  let state = (await deps.loadState(input.requestId)) ?? initialState(input.requestId);

  try {
    for (const step of VERIFICATION_WORKFLOW_STEPS) {
      state = await advanceVerificationWorkflow(input, step, deps);
    }
    await publishOutcome(deps, state);
    return state;
  } catch (error) {
    const toCompensate = stepsNeedingCompensation(state);
    if (toCompensate.length === 0) {
      await publishOutcome(deps, state);
      throw error;
    }

    state = { ...state, phase: "compensating", compensationError: null };
    await deps.saveState(state);

    for (const step of toCompensate) {
      const record = stepRecord(state, step);
      const attempt = record.attempt + 1;
      state = withStep(state, { ...record, attempt, intent: true });
      await deps.saveState(state);

      try {
        await withIdempotency(
          {
            key: verificationActivityKey(input.requestId, step, attempt, "compensate"),
            scope: "chw-verification-workflow",
          },
          async () => {
            await deps.compensateStep(step, input);
          },
        );
      } catch (compensationError) {
        // Keep the failure visible to operators and leave the phase in
        // `compensating` so a later resume retries the same step.
        state = {
          ...state,
          phase: "compensating",
          compensationError:
            compensationError instanceof Error
              ? compensationError.message
              : String(compensationError),
        };
        await deps.saveState(state);
        await publishOutcome(deps, state);
        throw compensationError;
      }

      state = withStep(state, { ...stepRecord(state, step), completed: false, compensated: true });
      state = {
        ...state,
        compensatedSteps: state.compensatedSteps.includes(step)
          ? state.compensatedSteps
          : [...state.compensatedSteps, step],
        completedSteps: state.completedSteps.filter((s) => s !== step),
        compensationError: null,
      };
      await deps.saveState(state);
    }

    state = { ...state, phase: "compensated" };
    await deps.saveState(state);
    await publishOutcome(deps, state);
    throw error;
  }
}

/**
 * Wallet-agnostic signing flow for CHW verification intents.
 *
 * The heavy `@creit.tech/stellar-wallets-kit` dependency is loaded lazily via
 * `loadWalletKit()` so it never enters the public card bundle. The flow is:
 *
 *   1. fetch the unsigned verification-intent transaction from the server,
 *   2. have the selected wallet sign it (Freighter, xBull, Lobstr, WalletConnect),
 *   3. submit the signed XDR back through the server, which runs a simulation
 *      preflight before broadcasting.
 *
 * No PHI or capability tokens are ever handed to the wallet: only the unsigned
 * XDR envelope and the public network passphrase cross the boundary.
 */

export type WalletId = "freighter" | "xbull" | "lobstr" | "walletconnect";

export type WalletNetwork = "PUBLIC" | "TESTNET" | "FUTURENET";

export interface UnsignedIntent {
  /** Base64-encoded unsigned transaction envelope. */
  xdr: string;
  /** Network the server expects the transaction to be signed for. */
  network: WalletNetwork;
  /** Public network passphrase matching `network`. */
  networkPassphrase: string;
}

export interface SignedIntent {
  xdr: string;
  /** Transaction hash returned by the server after preflight + submit. */
  hash: string;
}

/**
 * Minimal structural type for the lazily-loaded kit. Kept local so the server
 * module never statically imports the browser-only package.
 */
export interface WalletKitClient {
  setWallet(id: WalletId): Promise<void>;
  getPublicKey(): Promise<string>;
  getNetwork(): Promise<{ network: string; networkPassphrase: string }>;
  signTransaction(
    xdr: string,
    opts: { networkPassphrase: string; address?: string },
  ): Promise<{ signedTxXdr: string }>;
}

export interface WalletSigningDeps {
  /** Lazily resolves the wallet kit; must not be imported at module scope. */
  loadWalletKit: () => Promise<WalletKitClient>;
  /** Fetches the unsigned intent transaction from the server. */
  fetchUnsignedIntent: (requestId: string) => Promise<UnsignedIntent>;
  /** Submits the signed XDR; the server performs the simulation preflight. */
  submitSignedIntent: (requestId: string, signedXdr: string) => Promise<SignedIntent>;
}

/**
 * Maps raw wallet error codes/messages to actionable, user-facing copy.
 * Unknown errors fall back to a generic retry message rather than leaking
 * wallet internals to the CHW.
 */
export function mapWalletError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const code = raw.toLowerCase();

  if (code.includes("user declined") || code.includes("user rejected") || code.includes("rejected by user") || code.includes("declined")) {
    return "Signing was cancelled in your wallet. Approve the request to continue.";
  }
  if (code.includes("not connected") || code.includes("not installed") || code.includes("no wallet") || code.includes("wallet not found")) {
    return "We couldn't reach your wallet. Install or unlock it, then try again.";
  }
  if (code.includes("network mismatch") || code.includes("wrong network") || code.includes("network passphrase")) {
    return "Your wallet is on a different network than this verification. Switch networks in your wallet and retry.";
  }
  if (code.includes("timeout") || code.includes("timed out")) {
    return "Your wallet took too long to respond. Reopen it and try again.";
  }
  if (code.includes("insufficient") || code.includes("balance")) {
    return "Your wallet doesn't have enough funds to cover the network fee.";
  }
  return "We couldn't complete the signature. Please try again.";
}

/**
 * Throws a ProtocolError when the connected wallet's network does not match the
 * network the server expects for the intent. This is checked before signing so
 * the CHW gets a clear message instead of an opaque submission failure.
 */
export function assertWalletNetwork(
  wallet: { network: string; networkPassphrase: string },
  expected: UnsignedIntent,
): void {
  const samePassphrase = wallet.networkPassphrase === expected.networkPassphrase;
  const sameNetwork = wallet.network.toUpperCase() === expected.network;
  if (!samePassphrase || !sameNetwork) {
    throw new ProtocolError("NETWORK_MISMATCH");
  }
}

/**
 * Runs the full CHW signing flow: fetch unsigned intent, verify the wallet is
 * on the expected network, sign, then submit through the server preflight.
 */
export async function signVerificationIntent(
  requestId: string,
  walletId: WalletId,
  deps: WalletSigningDeps,
): Promise<SignedIntent> {
  const kit = await deps.loadWalletKit();
  await kit.setWallet(walletId);

  const intent = await deps.fetchUnsignedIntent(requestId);

  const walletNetwork = await kit.getNetwork();
  assertWalletNetwork(walletNetwork, intent);

  const address = await kit.getPublicKey();
  const { signedTxXdr } = await kit.signTransaction(intent.xdr, {
    networkPassphrase: intent.networkPassphrase,
    address,
  });

  return deps.submitSignedIntent(requestId, signedTxXdr);
}
