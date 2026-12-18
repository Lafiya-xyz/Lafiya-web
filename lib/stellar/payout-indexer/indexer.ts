import { type LeaseRunner, unleasedRunner } from "@/lib/jobs/lease-runner";
import { logError, logInfo, logWarn } from "@/lib/logging/logger";
import { PINNED_USDC_ISSUER } from "@/lib/stellar/assets";

import type {
  AttestationSource,
  PayoutIndexerStore,
  PayoutIndexerSummary,
  PayoutSource,
} from "./types";

/**
 * Classification of an inbound operation observed on a treasury or CHW
 * account. Only `expected` operations are allowed to touch the main payout
 * tables; everything else is quarantined so it cannot bloat or poison
 * reconciliation.
 */
export type InboundClassification = "expected" | "unsolicited";

export interface InboundClassificationInput {
  /** Stellar account the operation was sent to (treasury or CHW). */
  destination?: string;
  /** Stellar account the operation was sent from. */
  source?: string;
  /** Asset code, if the operation carries an asset. */
  assetCode?: string;
  /** Asset issuer, if the operation carries an asset. */
  assetIssuer?: string;
  /** Memo text attached to the transaction, if any. */
  memo?: string;
  /** Amount in stroops (or asset base units) as a string. */
  amount?: string;
}

export interface InboundClassifierConfig {
  /** Allowlisted funder accounts whose deposits are expected. */
  allowedFunders: ReadonlySet<string>;
  /** Expected memo prefixes/patterns for legitimate deposits. */
  expectedMemoPatterns: readonly RegExp[];
  /** Minimum amount (inclusive) below which a payment is treated as dust. */
  dustThreshold: string;
  /** Pinned USDC issuer expected for USDC deposits. */
  usdcIssuer: string;
}

const DEFAULT_EXPECTED_MEMO_PATTERNS: readonly RegExp[] = [
  /^chw[-_:]?[a-z0-9-]+$/i,
  /^payout[-_:]?[a-z0-9-]+$/i,
  /^disbursement[-_:]?[a-z0-9-]+$/i,
];

const DEFAULT_DUST_THRESHOLD = "1000000"; // 0.1 USDC (7 decimals)

/**
 * Classify an inbound operation as `expected` or `unsolicited`.
 *
 * Expected operations are:
 *  - deposits from an allowlisted funder account, or
 *  - USDC transfers from the pinned USDC issuer, or
 *  - operations carrying an expected memo pattern,
 * provided they are not dust (below the dust threshold).
 *
 * Everything else (dust, unknown assets, unknown memos, unknown senders) is
 * classified as `unsolicited` and quarantined.
 */
export function classifyInboundOperation(
  input: InboundClassificationInput,
  config: Partial<InboundClassifierConfig> = {},
): InboundClassification {
  const allowedFunders = config.allowedFunders ?? new Set<string>();
  const expectedMemoPatterns = config.expectedMemoPatterns ?? DEFAULT_EXPECTED_MEMO_PATTERNS;
  const dustThreshold = config.dustThreshold ?? DEFAULT_DUST_THRESHOLD;
  const usdcIssuer = config.usdcIssuer ?? PINNED_USDC_ISSUER;

  // Dust payments are always unsolicited regardless of sender.
  if (input.amount !== undefined) {
    try {
      if (BigInt(input.amount) < BigInt(dustThreshold)) {
        return "unsolicited";
      }
    } catch {
      // Non-numeric amount: treat as unsolicited to be safe.
      return "unsolicited";
    }
  }

  const fromAllowedFunder = input.source !== undefined && allowedFunders.has(input.source);
  const fromPinnedUsdcIssuer =
    input.assetIssuer !== undefined &&
    input.assetIssuer === usdcIssuer &&
    (input.assetCode === undefined || input.assetCode.toUpperCase() === "USDC");

  const hasExpectedMemo =
    input.memo !== undefined && expectedMemoPatterns.some((pattern) => pattern.test(input.memo!));

  if (fromAllowedFunder || fromPinnedUsdcIssuer || hasExpectedMemo) {
    return "expected";
  }

  return "unsolicited";
}

/**
 * Size-bounded quarantine table for unsolicited inbound operations. Stores
 * aggregated counters keyed by a coarse signature (source + asset + memo
 * presence) rather than raw memo text, so spam cannot bloat the table or
 * inject misleading text into operator views.
 */
export interface UnsolicitedQuarantineStore {
  /** Record a batch of unsolicited operations, aggregating counters. */
  recordUnsolicited(
    signature: string,
    count: number,
    sample: { source?: string; assetCode?: string; hasMemo: boolean },
  ): Promise<void>;
  /** Read the current aggregated counter for a signature. */
  getUnsolicitedCount(signature: string): Promise<number>;
}

export const MAX_QUARANTINE_SIGNATURES = 1000;
export const UNSOLICITED_VOLUME_ALERT_THRESHOLD = 100;

/**
 * Build a coarse, memo-free signature for an unsolicited operation so that
 * aggregated counters stay bounded and never store raw memo text.
 */
export function unsolicitedSignature(input: InboundClassificationInput): string {
  const source = input.source ?? "unknown";
  const asset = input.assetCode ? `${input.assetCode}:${input.assetIssuer ?? "native"}` : "native";
  const hasMemo = input.memo !== undefined && input.memo.length > 0 ? "memo" : "nomemo";
  return `${source}|${asset}|${hasMemo}`;
}

/**
 * Durable queue abstraction used to move background work off the cron-triggered
 * HTTP route and onto Supabase Queues (pgmq). Handlers are idempotent, keyed by
 * the event ID, so at-least-once delivery is safe.
 */
export interface IndexerQueue {
  /** Enqueue a batch of work. Returns the pgmq message ID. */
  enqueue(queue: string, payload: Record<string, unknown>): Promise<number>;
  /** Read a message with a visibility timeout (seconds). */
  read<T>(queue: string, visibilityTimeoutSeconds: number): Promise<IndexerQueueMessage<T> | null>;
  /** Archive a successfully processed message. */
  archive(queue: string, messageId: number): Promise<void>;
  /** Extend the visibility timeout for a message still being processed. */
  setVisibilityTimeout(queue: string, messageId: number, seconds: number): Promise<void>;
  /** Move a poison message to the dead-letter queue after N attempts. */
  deadLetter(queue: string, messageId: number, reason: string): Promise<void>;
}

export interface IndexerQueueMessage<T> {
  messageId: number;
  readCount: number;
  payload: T;
}

export interface IndexerBatchPayload {
  /** Stable event ID used for idempotency. */
  eventId: string;
  kind: "attestations" | "payments";
  cursor: string;
  startLedger: number;
}

const MAX_ATTEMPTS = 5;
const VISIBILITY_TIMEOUT_SECONDS = 60;

export class PayoutIndexer {
  constructor(
    private readonly store: PayoutIndexerStore,
    private readonly attestations: AttestationSource,
    private readonly payouts: PayoutSource,
    private readonly startLedger: number,
    private readonly startPaymentCursor = "0",
    private readonly queue?: IndexerQueue,
    private readonly runLeased: LeaseRunner = unleasedRunner,
    private readonly quarantine?: UnsolicitedQuarantineStore,
    private readonly classifierConfig: Partial<InboundClassifierConfig> = {},
  ) {}

  /**
   * Enqueue a single indexing batch instead of running the indexer inline.
   * The cron route calls this so long catch-up runs are not bound by the
   * serverless function timeout.
   */
  async enqueueBatch(kind: "attestations" | "payments", cursor: string): Promise<number> {
    if (!this.queue) {
      throw new Error("IndexerQueue is required to enqueue batches");
    }

    const payload: IndexerBatchPayload = {
      eventId: `${kind}:${cursor}`,
      kind,
      cursor,
      startLedger: this.startLedger,
    };

    return this.queue.enqueue("indexer_batches", payload as unknown as Record<string, unknown>);
  }

  /**
   * Consume a single batch from the durable queue with a visibility timeout.
   * Idempotent: re-delivered messages are keyed by eventId and skipped if the
   * checkpoint already advanced past the batch cursor.
   */
  async consumeBatch(): Promise<PayoutIndexerSummary | null> {
    if (!this.queue) {
      throw new Error("IndexerQueue is required to consume batches");
    }

    const message = await this.queue.read<IndexerBatchPayload>(
      "indexer_batches",
      VISIBILITY_TIMEOUT_SECONDS,
    );

    if (!message) {
      return null;
    }

    const { eventId, kind, cursor } = message.payload;

    try {
      // Idempotency guard: if the checkpoint already advanced past this cursor,
      // the batch was processed by a previous delivery. Archive and move on.
      const checkpoint = await this.store.getCursor(kind);
      if (checkpoint === cursor) {
        logInfo("Indexer batch already processed; skipping", { eventId, kind, cursor });
        await this.queue.archive("indexer_batches", message.messageId);
        return null;
      }

      const summary = await this.runOnce();

      await this.queue.archive("indexer_batches", message.messageId);
      return summary;
    } catch (error) {
      logError("Indexer batch processing failed", error);

      if (message.readCount >= MAX_ATTEMPTS) {
        await this.queue.deadLetter(
          "indexer_batches",
          message.messageId,
          error instanceof Error ? error.message : "unknown error",
        );
        return null;
      }

      // Extend the visibility timeout so the message is retried later.
      await this.queue.setVisibilityTimeout(
        "indexer_batches",
        message.messageId,
        VISIBILITY_TIMEOUT_SECONDS,
      );
      throw error;
    }
  }

  /**
   * Run one indexing pass while holding the `payout-indexer` lease (Issue
   * #694), so concurrent invocations never process the same window.
   */
  runOnce(): Promise<PayoutIndexerSummary> {
    return this.runLeased("payout-indexer", () => this.runOnceUnleased());
  }

  private async runOnceUnleased(): Promise<PayoutIndexerSummary> {
    try {
      // Read both checkpoints before processing to enable reorg detection
      const [attestationCheckpoint, paymentCheckpoint, attestationCursor, paymentCursor] =
        await Promise.all([
          this.store.getLedgerCheckpoint("attestations"),
          this.store.getLedgerCheckpoint("payments"),
          this.store.getCursor("attestations"),
          this.store.getCursor("payments"),
        ]);

      // Fetch both pages in parallel
      const [attestationPage, paymentPage] = await Promise.all([
        this.attestations.read(attestationCursor, this.startLedger),
        this.payouts.read(paymentCursor, this.startPaymentCursor),
      ]);

      // Apply payment events first (they're typically earlier in the flow)
      let paymentConflictCount = 0;
      let maxPaymentLedger = paymentCheckpoint?.ledgerNumber ?? BigInt(0);

      // Quarantine unsolicited inbound operations instead of applying them to
      // the main payout tables. Aggregated counters keep the quarantine table
      // size-bounded and never surface raw memo text.
      const unsolicitedCounts = new Map<
        string,
        { count: number; sample: { source?: string; assetCode?: string; hasMemo: boolean } }
      >();
      let unsolicitedTotal = 0;

      for (const event of paymentPage.events) {
        const classification = classifyInboundOperation(
          {
            source: event.source,
            destination: event.destination,
            assetCode: event.assetCode,
            assetIssuer: event.assetIssuer,
            memo: event.memo,
            amount: event.amount,
          },
          this.classifierConfig,
        );

        if (classification === "unsolicited") {
          unsolicitedTotal++;
          const signature = unsolicitedSignature({
            source: event.source,
            assetCode: event.assetCode,
            assetIssuer: event.assetIssuer,
            memo: event.memo,
          });
          const existing = unsolicitedCounts.get(signature);
          if (existing) {
            existing.count++;
          } else if (unsolicitedCounts.size < MAX_QUARANTINE_SIGNATURES) {
            unsolicitedCounts.set(signature, {
              count: 1,
              sample: {
                source: event.source,
                assetCode: event.assetCode,
                hasMemo: event.memo !== undefined && event.memo.length > 0,
              },
            });
          }

          if (event.ledger) {
            maxPaymentLedger = BigInt(Math.max(Number(maxPaymentLedger), event.ledger));
          }
          continue;
        }

        const result = await this.store.applyPayout(event);

        if (result.reorgDetected) {
          logWarn("Payout event: reorg or provider disagreement detected", {
            recordHash: event.recordHash,
            transactionHash: event.transactionHash,
            pagingToken: event.pagingToken,
          });
          paymentConflictCount++;
        }

        if (result.conflictLogged) {
          paymentConflictCount++;
        }

        logInfo("CHW payout event processed", {
          recordHash: event.recordHash,
          transactionHash: event.transactionHash,
          pagingToken: event.pagingToken,
          decision: result.decision,
          evidenceRecorded: result.evidenceRecorded,
          reorgDetected: result.reorgDetected,
        });

        // Track max ledger for checkpoint (Horizon may not provide ledger_number)
        if (event.ledger) {
          maxPaymentLedger = BigInt(Math.max(Number(maxPaymentLedger), event.ledger));
        }
      }

      // Persist aggregated quarantine counters and alert on unusual volume.
      if (unsolicitedTotal > 0) {
        if (this.quarantine) {
          for (const [signature, entry] of unsolicitedCounts) {
            await this.quarantine.recordUnsolicited(signature, entry.count, entry.sample);
          }
        }
        if (unsolicitedTotal >= UNSOLICITED_VOLUME_ALERT_THRESHOLD) {
          logWarn("Unusual volume of unsolicited inbound operations detected", {
            unsolicitedTotal,
            distinctSignatures: unsolicitedCounts.size,
          });
        } else {
          logInfo("Unsolicited inbound operations quarantined", {
            unsolicitedTotal,
            distinctSignatures: unsolicitedCounts.size,
          });
        }
      }

      // Update payment checkpoint if events were processed
      if (paymentPage.events.length > 0) {
        const lastEvent = paymentPage.events[paymentPage.events.length - 1];
        await this.store.updateLedgerCheckpoint(
          "payments",
          maxPaymentLedger,
          paymentPage.cursor,
          lastEvent.transactionHash,
        );
      }

      // Save legacy cursor for backwards compatibility
      await this.store.saveCursor("payments", paymentPage.cursor);

      // Apply attestation events
      let attestationConflictCount = 0;
      let maxAttestationLedger = attestationCheckpoint?.ledgerNumber ?? BigInt(0);

      for (const event of attestationPage.events) {
        const result = await this.store.applyAttestation(event);

        if (result.reorgDetected) {
          logWarn("Attestation event: reorg detected", {
            recordHash: event.recordHash,
            transactionHash: event.transactionHash,
            ledger: event.ledger,
          });
          attestationConflictCount++;
        }

        if (result.conflictLogged) {
          attestationConflictCount++;
        }

        logInfo("CHW attestation event processed", {
          recordHash: event.recordHash,
          transactionHash: event.transactionHash,
          ledger: event.ledger,
          decision: result.decision,
          evidenceRecorded: result.evidenceRecorded,
          reorgDetected: result.reorgDetected,
        });

        maxAttestationLedger = BigInt(Math.max(Number(maxAttestationLedger), event.ledger));
      }

      // Update attestation checkpoint if events were processed
      if (attestationPage.events.length > 0) {
        const lastEvent = attestationPage.events[attestationPage.events.length - 1];
        await this.store.updateLedgerCheckpoint(
          "attestations",
          maxAttestationLedger,
          attestationPage.cursor,
          lastEvent.transactionHash,
        );
      }

      // Save legacy cursor for backwards compatibility
      await this.store.saveCursor("attestations", attestationPage.cursor);

      // Fetch unresolved conflicts for summary
      const unresolved = await this.store.getConflictingRecords();
      const totalConflicts = paymentConflictCount + attestationConflictCount;

      const summary = {
        attestations: attestationPage.events.length,
        payments: paymentPage.events.length - unsolicitedTotal,
        unsolicitedPayments: unsolicitedTotal,
        attestationCursor: attestationPage.cursor,
        paymentCursor: paymentPage.cursor,
        attestationCheckpoint: attestationCheckpoint,
        paymentCheckpoint: paymentCheckpoint,
        conflictCount: totalConflicts,
      };

      logInfo("CHW payout indexer run completed", {
        ...summary,
        unresolvedConflicts: unresolved.length,
        totalConflicts,
      });

      return summary;
    } catch (error) {
      logError("CHW payout indexer run failed", error);
      throw error;
    }
  }
}
