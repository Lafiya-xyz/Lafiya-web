import type {
  LedgerCheckpoint,
  LedgerAwareApplyResult,
  ConflictingObservation,
} from "./ledger-awareness";

export type StreamName = "attestations" | "payments";

export type AttestationEvent = {
  recordHash: string;
  stellarAddress: string;
  attestedAt: string;
  transactionHash: string;
  ledger: number;
};

export type PayoutEvent = {
  recordHash: string;
  stellarAddress: string;
  amountUsdc: string;
  transactionHash: string;
  paidAt: string;
  pagingToken: string;
  ledger?: number;
  /** Payout reference carried in the transaction Memo.hash (issue #900). */
  memoReference?: string;
};

export type EventPage<T> = {
  events: T[];
  cursor: string;
};

export type AttestationSource = {
  read(
    cursor: string | null,
    startLedger: number,
  ): Promise<EventPage<AttestationEvent>>;
};

export type PayoutSource = {
  read(
    cursor: string | null,
    startCursor?: string,
  ): Promise<EventPage<PayoutEvent>>;
};

export type PayoutIndexerStore = {
  getCursor(stream: StreamName): Promise<string | null>;
  saveCursor(stream: StreamName, cursor: string): Promise<void>;
  
  // Ledger-aware checkpoint management
  getLedgerCheckpoint(stream: StreamName): Promise<LedgerCheckpoint | null>;
  updateLedgerCheckpoint(
    stream: StreamName,
    ledgerNumber: bigint,
    cursor: string,
    lastTxHash: string | null,
  ): Promise<void>;
  
  // Ledger reorg detection
  detectLedgerReorg(stream: StreamName, newLedger: bigint): Promise<boolean>;
  
  // Ledger-aware apply with evidence recording
  applyAttestation(event: AttestationEvent): Promise<LedgerAwareApplyResult>;
  applyPayout(event: PayoutEvent): Promise<LedgerAwareApplyResult>;
  
  // Evidence recording (called by apply functions internally)
  recordAttestationEvidence(
    recordHash: string,
    stellarAddress: string,
    ledgerNumber: bigint,
    transactionHash: string,
    attestedAt: string,
    decision: string,
  ): Promise<{ success: boolean; reason: string }>;

  recordPayoutEvidence(
    recordHash: string,
    stellarAddress: string,
    ledgerNumber: bigint | undefined,
    transactionHash: string,
    pagingToken: string,
    amountUsdc: string,
    paidAt: string,
    decision: string,
  ): Promise<{ success: boolean; reason: string }>;

  // Conflict detection and reconciliation
  getConflictingRecords(): Promise<ConflictingObservation[]>;
  reconcileConflictingRecord(
    conflictId: string,
    resolutionNotes: string,
  ): Promise<void>;
};

export type PayoutIndexerSummary = {
  attestations: number;
  payments: number;
  attestationCursor: string;
  paymentCursor: string;
  attestationCheckpoint: LedgerCheckpoint | null;
  paymentCheckpoint: LedgerCheckpoint | null;
  conflictCount: number;
};

/**
 * Classification of an inbound operation observed on a treasury or CHW
 * account (issue #1057).
 *
 * - `expected`: matches an allowlisted funder deposit, the pinned USDC
 *   issuer, or an expected memo reference.
 * - `unsolicited`: anything else (dust, spam assets, unexpected memos).
 */
export type InboundOperationClassification = "expected" | "unsolicited";

export type UnsolicitedReason =
  | "dust_amount"
  | "unknown_asset"
  | "unknown_issuer"
  | "unexpected_memo"
  | "unknown_source"
  | "self_payment";

export type InboundClassificationResult = {
  classification: InboundOperationClassification;
  reasons: UnsolicitedReason[];
  /** Amount in USDC base units (string to avoid precision loss). */
  amountUsdc: string;
  assetCode: string | null;
  assetIssuer: string | null;
  sourceAccount: string | null;
  memoReference: string | null;
};

/**
 * Quarantined unsolicited operation. Memo text is stored only as a hash and
 * a bounded, escaped preview; raw memo text is never persisted or surfaced.
 */
export type QuarantinedOperation = {
  id: string;
  stream: StreamName;
  accountAddress: string;
  transactionHash: string;
  pagingToken: string;
  ledger: number | null;
  amountUsdc: string;
  assetCode: string | null;
  assetIssuer: string | null;
  sourceAccount: string | null;
  reasons: UnsolicitedReason[];
  memoHash: string | null;
  /** Escaped, length-bounded memo preview safe for operator UIs. */
  memoPreview: string | null;
  observedAt: string;
};

export type QuarantineRecordInput = Omit<QuarantinedOperation, "id" | "observedAt">;

/** Aggregated counters for unsolicited volume, keyed by time bucket. */
export type UnsolicitedVolumeCounter = {
  stream: StreamName;
  bucketStart: string;
  bucketSeconds: number;
  count: number;
  totalAmountUsdc: string;
  reasons: Partial<Record<UnsolicitedReason, number>>;
};

export type UnsolicitedVolumeAlert = {
  stream: StreamName;
  bucketStart: string;
  count: number;
  threshold: number;
  message: string;
};

export type QuarantineStore = {
  /** Persist an unsolicited operation into the bounded quarantine table. */
  recordUnsolicitedOperation(
    input: QuarantineRecordInput,
  ): Promise<QuarantinedOperation>;
  /** Increment aggregated counters for the current bucket. */
  incrementUnsolicitedVolume(
    stream: StreamName,
    reasons: UnsolicitedReason[],
    amountUsdc: string,
    observedAt: string,
  ): Promise<UnsolicitedVolumeCounter>;
  /** Read counters for a bucket (used by alerting and reconciliation). */
  getUnsolicitedVolume(
    stream: StreamName,
    bucketStart: string,
  ): Promise<UnsolicitedVolumeCounter | null>;
  /** Trim quarantine rows beyond the configured size bound. */
  pruneQuarantine(maxRows: number): Promise<number>;
};
