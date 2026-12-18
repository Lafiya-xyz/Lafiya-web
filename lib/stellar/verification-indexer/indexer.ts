import { type LeaseRunner, unleasedRunner } from "@/lib/jobs/lease-runner";
import { logError, logInfo } from "@/lib/logging/logger";

import type {
  FinalizedAttestationEvent,
  VerificationEvidenceStore,
  VerificationEventSource,
} from "./types";

/**
 * Actual TTL-extension (storage rent) spend observed from indexed
 * transactions. Fees are denominated in stroops (1 XLM = 10^7 stroops) and
 * aggregated over a rolling window so the capacity model's forecast can be
 * compared with live spend (Issue #1056).
 */
export interface RentSpendMetrics {
  /** Total TTL-extension fees observed in the rolling window, in stroops. */
  actualStroops: number;
  /** Number of attestation entries whose TTL was extended. */
  extendedEntries: number;
  /** Number of indexed transactions that carried a TTL extension. */
  extendedTransactions: number;
  /** Inclusive ledger range covered by the rolling window. */
  windowStartLedger: number | null;
  windowEndLedger: number | null;
  /** Projected 30-day burn extrapolated from the rolling window, in stroops. */
  projected30DayStroops: number;
}

/** Optional sink that persists/aggregates observed TTL-extension fees. */
export interface RentSpendRecorder {
  /**
   * Record the TTL-extension fee (in stroops) observed for a single finalized
   * transaction at the given ledger. Implementations must be idempotent on
   * (transactionHash, ledgerSequence) so replays do not double count.
   */
  recordTtlExtension(input: {
    transactionHash: string;
    ledgerSequence: number;
    feeStroops: number;
    extendedEntries: number;
  }): Promise<void>;
  /** Return the aggregated actual spend for the rolling window. */
  getRentSpendMetrics(): Promise<RentSpendMetrics>;
}

const EMPTY_RENT_METRICS: RentSpendMetrics = {
  actualStroops: 0,
  extendedEntries: 0,
  extendedTransactions: 0,
  windowStartLedger: null,
  windowEndLedger: null,
  projected30DayStroops: 0,
};

function ttlExtensionFee(event: FinalizedAttestationEvent): {
  feeStroops: number;
  extendedEntries: number;
} | null {
  const fee = event.ttlExtensionFeeStroops;
  if (fee === undefined || fee === null) return null;
  if (!Number.isSafeInteger(fee) || fee < 0) return null;
  const entries = event.ttlExtendedEntries ?? 1;
  if (!Number.isSafeInteger(entries) || entries < 0) return null;
  return { feeStroops: fee, extendedEntries: entries };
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
    private readonly rentSpend?: RentSpendRecorder,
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
