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
