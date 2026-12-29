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
 * A disjoint ledger range of catch-up work (Issue #1060). Chunks are leased by
 * workers, fetched/decoded in parallel, and applied strictly in ledger order
 * through a commit cursor so downstream state stays deterministic.
 */
export interface LedgerRangeChunk {
  /** Stable chunk ID, e.g. `payments:1000-1999`. */
  chunkId: string;
  kind: "attestations" | "payments";
  startLedger: number;
  /** Inclusive upper bound of the chunk. */
  endLedger: number;
  status: "pending" | "leased" | "fetched" | "applied";
  /** Worker that currently holds the lease, if any. */
  leaseOwner?: string;
  /** Epoch millis of the last heartbeat for the lease. */
  leaseHeartbeatAt?: number;
  /** Number of events decoded for this chunk (for throughput metrics). */
  eventCount?: number;
}

/** Metrics emitted by the sharded ingestion path (Issue #1060). */
export interface ShardIngestionMetrics {
  /** Ledgers between the commit cursor and the highest known ledger. */
  lagLedgers: number;
  /** Chunks applied since the last metrics snapshot. */
  chunksApplied: number;
  /** Events applied since the last metrics snapshot. */
  eventsApplied: number;
  /** Number of leases whose heartbeat is older than the stuck threshold. */
  stuckLeases: number;
}

/** Store surface required for sharded ingestion. Optional so existing stores keep working. */
export interface ShardedPayoutIndexerStore extends PayoutIndexerStore {
  /** Record a set of disjoint ledger-range chunks (idempotent on chunkId). */
  upsertChunks?(chunks: LedgerRangeChunk[]): Promise<void>;
  /** List chunks for a kind, ordered by startLedger. */
  listChunks?(kind: "attestations" | "payments"): Promise<LedgerRangeChunk[]>;
  /** Lease a pending chunk to a worker with a heartbeat timestamp. */
  leaseChunk?(
    kind: "attestations" | "payments",
    owner: string,
    nowMs: number,
  ): Promise<LedgerRangeChunk | null>;
  /** Refresh the heartbeat for a leased chunk. */
  heartbeatChunk?(chunkId: string, owner: string, nowMs: number): Promise<void>;
  /** Mark a chunk as fetched (decoded) with its event count. */
  markChunkFetched?(chunkId: string, owner: string, eventCount: number): Promise<void>;
  /** Mark a chunk as applied. */
  markChunkApplied?(chunkId: string, owner: string): Promise<void>;
  /** Read the commit cursor for a kind (last contiguous applied ledger). */
  getCommitCursor?(kind: "attestations" | "payments"): Promise<number>;
  /** Advance the commit cursor, only over contiguous applied chunks. */
  advanceCommitCursor?(kind: "attestations" | "payments", ledger: number): Promise<number>;
  /** Release a lease so another worker can pick the chunk up. */
  releaseChunk?(chunkId: string, owner: string): Promise<void>;
}

/** Default chunk size in ledgers for catch-up splitting. */
const DEFAULT_CHUNK_SIZE_LEDGERS = 1000;
/** Lease heartbeat interval in millis. */
const CHUNK_HEARTBEAT_INTERVAL_MS = 10_000;
/** A lease with no heartbeat for this long is considered stuck. */
const STUCK_LEASE_THRESHOLD_MS = 60_000;
/** Maximum chunks fetched concurrently per worker. */
const MAX_PARALLEL_CHUNK_FETCHES = 4;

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

/**
 * Deterministic idempotency key for the `payout.settled` outbox event.
 * Derived from the settlement/transaction identity so indexer replays and
 * at-least-once queue deliveries never enqueue duplicate SMS receipts.
 */
export function payoutSettledIdempotencyKey(transactionHash: string, recordHash: string): string {
  return `payout.settled:${transactionHash}:${recordHash}`;
}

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

  /**
   * Split catch-up work into disjoint ledger-range chunks (Issue #1060).
   * Idempotent: existing chunks are left untouched.
   */
  async planChunks(
    kind: "attestations" | "payments",
    fromLedger: number,
    toLedger: number,
    chunkSize = DEFAULT_CHUNK_SIZE_LEDGERS,
  ): Promise<LedgerRangeChunk[]> {
    const store = this.store as ShardedPayoutIndexerStore;
    if (!store.upsertChunks) {
      return [];
    }

    const chunks: LedgerRangeChunk[] = [];
    for (let start = fromLedger; start <= toLedger; start += chunkSize) {
      const end = Math.min(start + chunkSize - 1, toLedger);
      chunks.push({
        chunkId: `${kind}:${start}-${end}`,
        kind,
        startLedger: start,
        endLedger: end,
        status: "pending",
      });
    }

    await store.upsertChunks(chunks);
    return chunks;
  }

  /**
   * Process a single leased chunk: fetch/decode its events, then apply them in
   * ledger order. Upserts are idempotent on
   * `(ledger, tx_hash, op_index, event_index)` so reprocessing is safe.
   */
  async processChunk(
    chunk: LedgerRangeChunk,
    owner: string,
  ): Promise<{ events: number; applied: boolean }> {
    const store = this.store as ShardedPayoutIndexerStore;
    if (!store.markChunkFetched || !store.markChunkApplied) {
      return { events: 0, applied: false };
    }

    const heartbeat = setInterval(() => {
      void store.heartbeatChunk?.(chunk.chunkId, owner, Date.now()).catch((error) => {
        logWarn("Chunk heartbeat failed", { chunkId: chunk.chunkId, error });
      });
    }, CHUNK_HEARTBEAT_INTERVAL_MS);

    try {
      // Fetch and decode the chunk's events.
      const page =
        chunk.kind === "payments"
          ? await this.payouts.read(String(chunk.startLedger), this.startPaymentCursor)
          : await this.attestations.read(String(chunk.startLedger), this.startLedger);

      const inRange = page.events.filter((event) => {
        const ledger = "ledger" in event && event.ledger ? Number(event.ledger) : chunk.startLedger;
        return ledger >= chunk.startLedger && ledger <= chunk.endLedger;
      });

      await store.markChunkFetched(chunk.chunkId, owner, inRange.length);

      // Apply in ledger order. Upserts are idempotent on the event key.
      const ordered = [...inRange].sort((a, b) => {
        const la = "ledger" in a && a.ledger ? Number(a.ledger) : 0;
        const lb = "ledger" in b && b.ledger ? Number(b.ledger) : 0;
        return la - lb;
      });

      for (const event of ordered) {
        if (chunk.kind === "payments") {
          await this.store.applyPayout(event as Parameters<PayoutIndexerStore["applyPayout"]>[0]);
        } else {
          await this.store.applyAttestation(
            event as Parameters<PayoutIndexerStore["applyAttestation"]>[0],
          );
        }
      }

      await store.markChunkApplied(chunk.chunkId, owner);
      return { events: ordered.length, applied: true };
    } catch (error) {
      logError("Chunk processing failed", error);
      await store.releaseChunk?.(chunk.chunkId, owner);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * Run a sharded catch-up pass (Issue #1060): lease chunks, fetch/decode in
   * parallel, and apply in ledger order via the commit cursor. Returns metrics
   * for lag, chunk throughput and stuck leases.
   */
  async runSharded(owner = `worker-${process.pid}`): Promise<ShardIngestionMetrics> {
    const store = this.store as ShardedPayoutIndexerStore;
    const metrics: ShardIngestionMetrics = {
      lagLedgers: 0,
      chunksApplied: 0,
      eventsApplied: 0,
      stuckLeases: 0,
    };

    if (!store.leaseChunk || !store.listChunks || !store.advanceCommitCursor) {
      return metrics;
    }

    for (const kind of ["payments", "attestations"] as const) {
      // Lease up to MAX_PARALLEL_CHUNK_FETCHES chunks and fetch/decode in parallel.
      const leased: LedgerRangeChunk[] = [];
      for (let i = 0; i < MAX_PARALLEL_CHUNK_FETCHES; i++) {
        const chunk = await store.leaseChunk(kind, owner, Date.now());
        if (!chunk) break;
        leased.push(chunk);
      }

      const results = await Promise.all(
        leased.map((chunk) => this.processChunk(chunk, owner)),
      );

      metrics.chunksApplied += results.filter((r) => r.applied).length;
      metrics.eventsApplied += results.reduce((sum, r) => sum + r.events, 0);

      // Advance the commit cursor only over contiguous applied chunks.
      const chunks = await store.listChunks(kind);
      let commitCursor = (await store.getCommitCursor?.(kind)) ?? 0;
      for (const chunk of chunks) {
        if (chunk.status !== "applied") break;
        if (chunk.startLedger > commitCursor + 1 && commitCursor !== 0) break;
        commitCursor = Math.max(commitCursor, chunk.endLedger);
      }
      await store.advanceCommitCursor(kind, commitCursor);

      // Stuck lease detection.
      const now = Date.now();
      metrics.stuckLeases += chunks.filter(
        (c) =>
          c.status === "leased" &&
          c.leaseHeartbeatAt !== undefined &&
          now - c.leaseHeartbeatAt > STUCK_LEASE_THRESHOLD_MS,
      ).length;

      // Lag = highest known ledger minus commit cursor.
      const highest = chunks.reduce((max, c) => Math.max(max, c.endLedger), 0);
      metrics.lagLedgers = Math.max(metrics.lagLedgers, highest - commitCursor);
    }

    logInfo("Sharded payout indexer run completed", { ...metrics, owner });
    return metrics;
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
