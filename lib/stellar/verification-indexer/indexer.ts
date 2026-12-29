import { type LeaseRunner, unleasedRunner } from "@/lib/jobs/lease-runner";
import { logError, logInfo } from "@/lib/logging/logger";

import type {
  FinalizedAttestationEvent,
  VerificationEvidenceStore,
  VerificationEventSource,
} from "./types";

/** Default number of ledgers covered by a single shard chunk. */
const DEFAULT_CHUNK_SIZE = 1_000;
/** Default number of chunks fetched/decoded concurrently. */
const DEFAULT_CONCURRENCY = 4;

export interface ShardChunk {
  id: string;
  fromLedger: number;
  toLedger: number;
  status: "pending" | "leased" | "completed";
  leaseOwner?: string;
  leaseExpiresAt?: number;
}

export interface ShardChunkStore {
  /** Create pending chunks for the inclusive range, skipping existing ones. */
  createChunks(
    chunks: Array<{ id: string; fromLedger: number; toLedger: number }>,
  ): Promise<void>;
  /** List chunks that are pending or whose lease has expired. */
  listLeasableChunks(now: number): Promise<ShardChunk[]>;
  /** Atomically lease a chunk; returns false when another worker holds it. */
  leaseChunk(
    id: string,
    owner: string,
    expiresAt: number,
  ): Promise<boolean>;
  /** Extend an existing lease; returns false when the lease was lost. */
  heartbeatChunk(
    id: string,
    owner: string,
    expiresAt: number,
  ): Promise<boolean>;
  /** Mark a chunk completed (idempotent). */
  completeChunk(id: string, owner: string): Promise<void>;
  /** Return the highest ledger covered by contiguous completed chunks. */
  getCommitCursor(): Promise<number>;
  /** Advance the commit cursor to `ledger` if it is contiguous. */
  advanceCommitCursor(ledger: number): Promise<number>;
  /** Count chunks whose lease has expired without completion. */
  countStuckLeases(now: number): Promise<number>;
}

export interface ShardMetrics {
  /** Ledgers between the commit cursor and the latest known ledger. */
  lagLedgers: number;
  /** Chunks completed during this run. */
  chunksCompleted: number;
  /** Chunks processed per second during this run. */
  chunkThroughput: number;
  /** Chunks with expired leases observed during this run. */
  stuckLeases: number;
}

export interface VerificationShardOptions {
  chunkStore: ShardChunkStore;
  chunkSize?: number;
  concurrency?: number;
  leaseTtlMs?: number;
  workerId?: string;
  now?: () => number;
}

function invalidReason(event: FinalizedAttestationEvent): string | null {
  if (!event.eventId || !event.intentId || !event.transactionHash)
    return "MALFORMED_EVENT";
  if (
    !/^[0-9a-f]{64}$/i.test(event.recordCommitment) ||
    !event.attesterAddress
  ) {
    return "MALFORMED_EVENT";
  }
  if (!Number.isSafeInteger(event.ledgerSequence) || event.ledgerSequence < 1) {
    return "MALFORMED_EVENT";
  }
  if (!Number.isSafeInteger(event.eventIndex) || event.eventIndex < 0) {
    return "MALFORMED_EVENT";
  }
  if (!/^[0-9a-f]{64}$/i.test(event.networkPassphraseHash)) {
    return "MALFORMED_EVENT";
  }
  return null;
}

/**
 * Optional archival backfill adapter. Soroban RPC only retains events for a
 * limited window, so when the checkpoint falls behind the RPC's oldest
 * retained ledger the indexer must refuse to advance and hand the gap to an
 * archival source (e.g. Hubble/BigQuery export or a self-hosted archival RPC).
 */
export interface BackfillAdapter {
  /** Human-readable identifier for the archival source. */
  readonly name: string;
  /**
   * Fetch events for the inclusive ledger range [fromLedger, toLedger].
   * Implementations must return events in ascending ledger/event order.
   */
  readRange(
    fromLedger: number,
    toLedger: number,
  ): Promise<{ events: FinalizedAttestationEvent[]; cursor: string }>;
}

/**
 * At-least-once ledger worker. It deliberately saves the cursor only after
 * every event has either been atomically applied or durably quarantined. A
 * crash before that point replays a stable event identity into idempotent SQL.
 *
 * Before applying any events it compares the persisted checkpoint ledger with
 * the RPC's retention boundary. If the checkpoint predates the oldest ledger
 * the RPC still serves, the run enters GAP_DETECTED: no events are applied,
 * the incident is recorded, and the state is surfaced for readiness checks.
 */
export class VerificationIndexer {
  constructor(
    private readonly store: VerificationEvidenceStore,
    private readonly source: VerificationEventSource,
    private readonly backfill?: BackfillAdapter,
    private readonly runLeased: LeaseRunner = unleasedRunner,
    private readonly shardOptions?: VerificationShardOptions,
  ) {}

  /**
   * Expose actual TTL-extension spend for scraping alongside the capacity
   * model's forecast (Issue #1056). Returns zeroed metrics when no recorder is
   * configured.
   */
  async getRentSpendMetrics(): Promise<RentSpendMetrics> {
    if (!this.rentSpend) return { ...EMPTY_RENT_METRICS };
    return this.rentSpend.getRentSpendMetrics();
  }

  private async recordRentSpend(
    event: FinalizedAttestationEvent,
  ): Promise<void> {
    if (!this.rentSpend) return;
    const observed = ttlExtensionFee(event);
    if (!observed) return;
    await this.rentSpend.recordTtlExtension({
      transactionHash: event.transactionHash,
      ledgerSequence: event.ledgerSequence,
      feeStroops: observed.feeStroops,
      extendedEntries: observed.extendedEntries,
    });
  }

  /**
   * Run one indexing pass while holding the `verification-indexer` lease
   * (Issue #694), so concurrent invocations never process the same window.
   */
  runOnce(): Promise<{
    applied: number;
    quarantined: number;
    cursor: string;
    gapDetected: boolean;
  }> {
    return this.runLeased("verification-indexer", () => this.runOnceUnleased());
  }

  private async runOnceUnleased(): Promise<{
    applied: number;
    quarantined: number;
    cursor: string;
    gapDetected: boolean;
  }> {
    try {
      const cursor = await this.store.getCursor();
      const checkpointLedger = await this.store.getCheckpointLedger();
      const { latestLedger, oldestLedger } =
        await this.source.getRetentionWindow();

      if (checkpointLedger < oldestLedger) {
        const gap = {
          checkpointLedger,
          oldestLedger,
          latestLedger,
          missingLedgers: oldestLedger - checkpointLedger,
        };
        await this.store.recordGapIncident(gap);
        logError(
          "Verification indexer GAP_DETECTED: checkpoint predates RPC retention window",
          gap,
        );
        return {
          applied: 0,
          quarantined: 0,
          cursor,
          gapDetected: true,
        };
      }

      const page = await this.source.read(cursor);
      let applied = 0;
      let quarantined = 0;
      for (const event of page.events) {
        const reason = invalidReason(event);
        if (reason) {
          await this.store.quarantine(event.eventId || "invalid-event", reason);
          quarantined += 1;
        } else {
          await this.store.applyFinalized(event);
          await this.recordRentSpend(event);
          applied += 1;
        }
      }
      await this.store.saveCursor(page.cursor);
      logInfo("Verification indexer run completed", { applied, quarantined });
      return { applied, quarantined, cursor: page.cursor, gapDetected: false };
    } catch (error) {
      logError("Verification indexer run failed", error);
      throw error;
    }
  }

  /**
   * Sharded catch-up (Issue #1060). Splits the ledger range between the
   * commit cursor and the latest ledger into chunks, leases them across
   * workers, fetches/decodes chunks in parallel, and applies events strictly
   * in ledger order through the commit cursor so downstream state stays
   * deterministic. Upserts are idempotent on
   * `(ledger, tx_hash, op_index, event_index)`, so reprocessing a chunk after
   * a killed worker is safe.
   */
  async runSharded(): Promise<{
    applied: number;
    quarantined: number;
    chunksCompleted: number;
    commitCursor: number;
    metrics: ShardMetrics;
  }> {
    const options = this.shardOptions;
    if (!options) {
      throw new Error("Sharded ingestion requires shardOptions");
    }
    const {
      chunkStore,
      chunkSize = DEFAULT_CHUNK_SIZE,
      concurrency = DEFAULT_CONCURRENCY,
      leaseTtlMs = 30_000,
      workerId = `verification-worker-${process.pid}`,
      now = () => Date.now(),
    } = options;

    const startedAt = now();
    const { latestLedger, oldestLedger } =
      await this.source.getRetentionWindow();
    const commitCursor = await chunkStore.getCommitCursor();

    if (commitCursor < oldestLedger) {
      const gap = {
        checkpointLedger: commitCursor,
        oldestLedger,
        latestLedger,
        missingLedgers: oldestLedger - commitCursor,
      };
      await this.store.recordGapIncident(gap);
      logError(
        "Verification indexer GAP_DETECTED: commit cursor predates RPC retention window",
        gap,
      );
      return {
        applied: 0,
        quarantined: 0,
        chunksCompleted: 0,
        commitCursor,
        metrics: {
          lagLedgers: latestLedger - commitCursor,
          chunksCompleted: 0,
          chunkThroughput: 0,
          stuckLeases: await chunkStore.countStuckLeases(now()),
        },
      };
    }

    // Plan chunks for the catch-up window.
    const planned: Array<{ id: string; fromLedger: number; toLedger: number }> =
      [];
    for (
      let from = commitCursor + 1;
      from <= latestLedger;
      from += chunkSize
    ) {
      const to = Math.min(from + chunkSize - 1, latestLedger);
      planned.push({
        id: `verification:${from}-${to}`,
        fromLedger: from,
        toLedger: to,
      });
    }
    if (planned.length > 0) {
      await chunkStore.createChunks(planned);
    }

    let applied = 0;
    let quarantined = 0;
    let chunksCompleted = 0;

    // Loop until no leasable chunks remain.
    for (;;) {
      const leasable = await chunkStore.listLeasableChunks(now());
      if (leasable.length === 0) break;

      // Lease up to `concurrency` chunks for this worker.
      const leased: ShardChunk[] = [];
      for (const chunk of leasable) {
        if (leased.length >= concurrency) break;
        const ok = await chunkStore.leaseChunk(
          chunk.id,
          workerId,
          now() + leaseTtlMs,
        );
        if (ok) leased.push(chunk);
      }
      if (leased.length === 0) break;

      // Fetch and decode in parallel.
      const decoded = await Promise.all(
        leased.map(async (chunk) => {
          const events = await this.fetchChunkEvents(chunk);
          return { chunk, events };
        }),
      );

      // Apply in ledger order. Sort by ledger, then event index for stability.
      decoded.sort((a, b) => a.chunk.fromLedger - b.chunk.fromLedger);
      for (const { chunk, events } of decoded) {
        const ordered = [...events].sort(
          (a, b) =>
            a.ledgerSequence - b.ledgerSequence ||
            a.eventIndex - b.eventIndex,
        );
        for (const event of ordered) {
          const reason = invalidReason(event);
          if (reason) {
            await this.store.quarantine(
              event.eventId || "invalid-event",
              reason,
            );
            quarantined += 1;
          } else {
            await this.store.applyFinalized(event);
            applied += 1;
          }
        }
        const stillHeld = await chunkStore.heartbeatChunk(
          chunk.id,
          workerId,
          now() + leaseTtlMs,
        );
        if (!stillHeld) {
          logError("Verification indexer lost chunk lease", {
            chunkId: chunk.id,
          });
          continue;
        }
        await chunkStore.completeChunk(chunk.id, workerId);
        chunksCompleted += 1;
      }

      // Advance the commit cursor over contiguous completed chunks.
      await chunkStore.advanceCommitCursor(latestLedger);
    }

    const finalCursor = await chunkStore.getCommitCursor();
    const elapsedSec = Math.max((now() - startedAt) / 1000, 0.001);
    const metrics: ShardMetrics = {
      lagLedgers: Math.max(latestLedger - finalCursor, 0),
      chunksCompleted,
      chunkThroughput: chunksCompleted / elapsedSec,
      stuckLeases: await chunkStore.countStuckLeases(now()),
    };
    logInfo("Verification indexer sharded run completed", {
      applied,
      quarantined,
      chunksCompleted,
      commitCursor: finalCursor,
      ...metrics,
    });
    return {
      applied,
      quarantined,
      chunksCompleted,
      commitCursor: finalCursor,
      metrics,
    };
  }

  /**
   * Fetch and decode all events for a single chunk. Uses the archival
   * backfill adapter when configured, otherwise pages through the RPC source.
   */
  private async fetchChunkEvents(
    chunk: ShardChunk,
  ): Promise<FinalizedAttestationEvent[]> {
    if (this.backfill) {
      const { events } = await this.backfill.readRange(
        chunk.fromLedger,
        chunk.toLedger,
      );
      return events;
    }
    const collected: FinalizedAttestationEvent[] = [];
    let cursor = "";
    for (;;) {
      const page = await this.source.read(cursor);
      for (const event of page.events) {
        if (
          event.ledgerSequence >= chunk.fromLedger &&
          event.ledgerSequence <= chunk.toLedger
        ) {
          collected.push(event);
        }
      }
      if (!page.cursor || page.cursor === cursor) break;
      cursor = page.cursor;
      const maxLedger = page.events.reduce(
        (max, e) => Math.max(max, e.ledgerSequence),
        0,
      );
      if (maxLedger >= chunk.toLedger) break;
    }
    return collected;
  }

  /**
   * Backfill a detected gap from the configured archival adapter. Returns the
   * number of events applied, or throws when no adapter is configured.
   */
  async backfillGap(): Promise<{ applied: number; cursor: string }> {
    if (!this.backfill) {
      throw new Error(
        "No backfill adapter configured; cannot recover from GAP_DETECTED",
      );
    }
    const checkpointLedger = await this.store.getCheckpointLedger();
    const { oldestLedger } = await this.source.getRetentionWindow();
    const { events, cursor } = await this.backfill.readRange(
      checkpointLedger + 1,
      oldestLedger - 1,
    );
    let applied = 0;
    for (const event of events) {
      const reason = invalidReason(event);
      if (reason) {
        await this.store.quarantine(event.eventId || "invalid-event", reason);
      } else {
        await this.store.applyFinalized(event);
        await this.recordRentSpend(event);
        applied += 1;
      }
    }
    await this.store.saveCursor(cursor);
    logInfo("Verification indexer gap backfill completed", {
      applied,
      source: this.backfill.name,
    });
    return { applied, cursor };
  }
}
