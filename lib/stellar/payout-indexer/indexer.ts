import { type LeaseRunner, unleasedRunner } from "@/lib/jobs/lease-runner";
import { logError, logInfo, logWarn } from "@/lib/logging/logger";

import type {
  AttestationSource,
  PayoutIndexerStore,
  PayoutIndexerSummary,
  PayoutSource,
  StreamName,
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
 * Streams a run processes, in apply order. Payments go first (they are
 * typically earlier in the flow). A single-kind run processes only that
 * kind, so it can never read or move the other stream's cursor.
 */
export function streamsToProcess(kind?: StreamName): StreamName[] {
  return kind ? [kind] : ["payments", "attestations"];
}

/**
 * Ledger maximum in `bigint` end to end. Routing through `Number()` would
 * silently round checkpoints beyond `Number.MAX_SAFE_INTEGER`.
 */
export function maxLedger(current: bigint, ledger: number): bigint {
  const candidate = BigInt(ledger);
  return candidate > current ? candidate : current;
}

type StreamResult = {
  applied: number;
  cursor: string;
  conflictCount: number;
};

/**
 * Payout indexer: one documented execution path (ADR-007).
 *
 * The scheduler invokes `POST /api/internal/payout-indexer`, which runs one
 * leased pass here. There is deliberately no queue path: the earlier
 * half-wired pgmq consumer archived freshly enqueued batches unread
 * (`checkpoint === cursor` is true exactly when a batch has not run), and
 * no queue client, consumer entry point, or dead-letter destination exists
 * in this repo to wire it to.
 *
 * At-least-once safety does not need the queue: a stream's cursor is saved
 * only after every event in its fetched page has been applied, so a crash
 * between applying events and saving the cursor replays the whole page on
 * the next invocation, and the idempotent apply functions make that replay
 * change nothing. "Processed" therefore means the stored cursor has
 * advanced past the page — never that it merely equals a batch's start.
 */
export class PayoutIndexer {
  constructor(
    private readonly store: PayoutIndexerStore,
    private readonly attestations: AttestationSource,
    private readonly payouts: PayoutSource,
    private readonly startLedger: number,
    private readonly startPaymentCursor = "0",
    private readonly runLeased: LeaseRunner = unleasedRunner,
  ) {}

  /**
   * Run one indexing pass while holding the `payout-indexer` lease (Issue
   * #694), so concurrent invocations never process the same window. With
   * no `kind`, both streams run (payments first); with a `kind`, only that
   * stream is read and only its cursor can move.
   */
  runOnce(kind?: StreamName): Promise<PayoutIndexerSummary> {
    return this.runLeased("payout-indexer", () =>
      this.runOnceUnleased(kind),
    );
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

  private async runOnceUnleased(
    kind?: StreamName,
  ): Promise<PayoutIndexerSummary> {
    try {
      // Read both checkpoints/cursors before processing to enable reorg
      // detection and to report the untouched stream as-is on kind runs.
      const [
        attestationCheckpoint,
        paymentCheckpoint,
        attestationCursor,
        paymentCursor,
      ] = await Promise.all([
        this.store.getLedgerCheckpoint("attestations"),
        this.store.getLedgerCheckpoint("payments"),
        this.store.getCursor("attestations"),
        this.store.getCursor("payments"),
      ]);

      const results = new Map<StreamName, StreamResult>();
      for (const stream of streamsToProcess(kind)) {
        results.set(
          stream,
          stream === "payments"
            ? await this.runPayments(paymentCursor, paymentCheckpoint)
            : await this.runAttestations(
                attestationCursor,
                attestationCheckpoint,
              ),
        );
      }

      const paymentResult = results.get("payments");
      const attestationResult = results.get("attestations");

      // Fetch unresolved conflicts for summary
      const unresolved = await this.store.getConflictingRecords();
      const totalConflicts =
        (paymentResult?.conflictCount ?? 0) +
        (attestationResult?.conflictCount ?? 0);

      const summary = {
        attestations: attestationResult?.applied ?? 0,
        payments: paymentResult?.applied ?? 0,
        attestationCursor:
          attestationResult?.cursor ?? attestationCursor ?? "",
        paymentCursor: paymentResult?.cursor ?? paymentCursor ?? "",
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

  private async runPayments(
    cursor: string | null,
    checkpoint: PayoutIndexerSummary["paymentCheckpoint"],
  ): Promise<StreamResult> {
    const page = await this.payouts.read(cursor, this.startPaymentCursor);

    let conflictCount = 0;
    let maxPaymentLedger = checkpoint?.ledgerNumber ?? BigInt(0);

    for (const event of page.events) {
      const result = await this.store.applyPayout(event);

      if (result.reorgDetected) {
        logWarn("Payout event: reorg or provider disagreement detected", {
          recordHash: event.recordHash,
          transactionHash: event.transactionHash,
          pagingToken: event.pagingToken,
        });
        conflictCount++;
      }

      if (result.conflictLogged) {
        conflictCount++;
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
        maxPaymentLedger = maxLedger(maxPaymentLedger, event.ledger);
      }
    }

    // Update payment checkpoint if events were processed
    if (page.events.length > 0) {
      const lastEvent = page.events[page.events.length - 1];
      await this.store.updateLedgerCheckpoint(
        "payments",
        maxPaymentLedger,
        page.cursor,
        lastEvent.transactionHash,
      );
    }

    // Advance the cursor only after the whole page applied; a crash above
    // leaves the old cursor in place and the page is replayed.
    await this.store.saveCursor("payments", page.cursor);

    return {
      applied: page.events.length,
      cursor: page.cursor,
      conflictCount,
    };
  }

  private async runAttestations(
    cursor: string | null,
    checkpoint: PayoutIndexerSummary["attestationCheckpoint"],
  ): Promise<StreamResult> {
    const page = await this.attestations.read(cursor, this.startLedger);

    let conflictCount = 0;
    let maxAttestationLedger = checkpoint?.ledgerNumber ?? BigInt(0);

    for (const event of page.events) {
      const result = await this.store.applyAttestation(event);

      if (result.reorgDetected) {
        logWarn("Attestation event: reorg detected", {
          recordHash: event.recordHash,
          transactionHash: event.transactionHash,
          ledger: event.ledger,
        });
        conflictCount++;
      }

      if (result.conflictLogged) {
        conflictCount++;
      }

      logInfo("CHW attestation event processed", {
        recordHash: event.recordHash,
        transactionHash: event.transactionHash,
        ledger: event.ledger,
        decision: result.decision,
        evidenceRecorded: result.evidenceRecorded,
        reorgDetected: result.reorgDetected,
      });

      maxAttestationLedger = maxLedger(maxAttestationLedger, event.ledger);
    }

    // Update attestation checkpoint if events were processed
    if (page.events.length > 0) {
      const lastEvent = page.events[page.events.length - 1];
      await this.store.updateLedgerCheckpoint(
        "attestations",
        maxAttestationLedger,
        page.cursor,
        lastEvent.transactionHash,
      );
    }

    // Advance the cursor only after the whole page applied; a crash above
    // leaves the old cursor in place and the page is replayed.
    await this.store.saveCursor("attestations", page.cursor);

    return {
      applied: page.events.length,
      cursor: page.cursor,
      conflictCount,
    };
  }
}
