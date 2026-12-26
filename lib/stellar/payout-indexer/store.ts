import type { SupabaseClient } from "@supabase/supabase-js";

import { createWorkloadClient } from "@/lib/supabase/workload";
import type { Database } from "@/lib/supabase/types";

import type {
  AttestationEvent,
  PayoutEvent,
  PayoutIndexerStore,
  StreamName,
  LedgerAwareApplyResult,
  UnsolicitedOperation,
  UnsolicitedVolumeCounter,
} from "./types";
import type {
  LedgerCheckpoint,
  ConflictingObservation,
} from "./ledger-awareness";
import {
  isLedgerReorgLikely,
  buildConflictObservation,
} from "./ledger-awareness";

export interface AccrualEntry {
  id: string;
  chwAddress: string;
  amountStroops: bigint;
  earnedAt: Date;
  settledByPayoutId: string | null;
  settledAt: Date | null;
}

export interface PayoutAccrualLink {
  payoutId: string;
  accrualEntryId: string;
  amountStroops: bigint;
}

export interface PayoutThresholdConfig {
  rateCardVersion: string;
  minPayoutStroops: bigint;
  maxAccrualAgeSeconds: number;
  anchorMinimumOverrides: Record<string, bigint>;
}

function assertNoError(
  error: { message: string } | null,
  operation: string,
): void {
  if (error) throw new Error(`${operation}: ${error.message}`);
}

/**
 * Idempotency key for a decoded Stellar event. Chunks may be replayed after a
 * worker is killed, so every write must be keyed on this tuple.
 */
export interface EventIdempotencyKey {
  ledger: bigint;
  txHash: string;
  opIndex: number;
  eventIndex: number;
}

export function eventIdempotencyKey(key: EventIdempotencyKey): string {
  return `${key.ledger.toString()}:${key.txHash}:${key.opIndex}:${key.eventIndex}`;
}

export interface IngestionChunk {
  id: string;
  stream: StreamName;
  startLedger: bigint;
  endLedger: bigint;
  status: "pending" | "leased" | "completed" | "failed";
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  completedAt: Date | null;
}

export interface ChunkCommitResult {
  committedThroughLedger: bigint | null;
  advanced: boolean;
  completedChunks: number;
}

export type AccountingPeriodState = "open" | "closing" | "closed";

export interface AccountingPeriod {
  id: string;
  periodStart: string;
  periodEnd: string;
  state: AccountingPeriodState;
  reportHash: string | null;
  reportSignature: string | null;
  closedAt: Date | null;
}

export interface ReconciliationSummary {
  clean: boolean;
  unreconciledBreaks: number;
  breakIds: string[];
}

export interface ClosePeriodInput {
  periodId: string;
  /** Required when reconciliation reports unreconciled breaks. */
  acknowledgeBreaks?: boolean;
  acknowledgedBy?: string;
  acknowledgementNote?: string;
  /** Produces the canonical report bytes and signature for the period. */
  generateAndSignReport: (period: AccountingPeriod) => Promise<{
    reportHash: string;
    signature: string;
  }>;
}

export interface CorrectionEntryInput {
  periodId: string;
  /** The entry being corrected; must live in a closed period. */
  correctsEntryId: string;
  /** Ledger account codes for the reversing/adjusting double entry. */
  debitAccount: string;
  creditAccount: string;
  amountUsdc: string;
  memo: string;
  postedBy: string;
}

export interface CorrectionEntryResult {
  reversingEntryId: string;
  adjustingEntryId: string | null;
  correctsEntryId: string;
}

export class SupabasePayoutIndexerStore implements PayoutIndexerStore {
  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "payout_indexer",
    ),
  ) {}

  async getCursor(stream: StreamName): Promise<string | null> {
    const { data, error } = await this.client
      .from("stellar_indexer_cursors")
      .select("cursor")
      .eq("stream", stream)
      .maybeSingle();
    assertNoError(error, `read ${stream} cursor`);
    return data?.cursor ?? null;
  }

  async saveCursor(stream: StreamName, cursor: string): Promise<void> {
    const { error } = await this.client
      .from("stellar_indexer_cursors")
      .upsert(
        { stream, cursor, updated_at: new Date().toISOString() },
        { onConflict: "stream" },
      );
    assertNoError(error, `save ${stream} cursor`);
  }

  async getLedgerCheckpoint(stream: StreamName): Promise<LedgerCheckpoint | null> {
    const { data, error } = await this.client.rpc(
      "get_ledger_checkpoint",
      { p_stream: stream },
    );
    assertNoError(error, `get ${stream} ledger checkpoint`);

    if (!data || data.length === 0) {
      return null;
    }

    const row = data[0];
    return {
      ledgerNumber: BigInt(row.ledger_number),
      cursor: row.cursor,
      confirmedAt: new Date(row.confirmed_at),
      lastTxHash: row.last_tx_hash,
    };
  }

  async updateLedgerCheckpoint(
    stream: StreamName,
    ledgerNumber: bigint,
    cursor: string,
    lastTxHash: string | null,
  ): Promise<void> {
    const { error } = await this.client.rpc("update_ledger_checkpoint", {
      p_stream: stream,
      p_ledger_number: ledgerNumber.toString(),
      p_cursor: cursor,
      p_last_tx_hash: lastTxHash,
    });
    assertNoError(error, `update ${stream} ledger checkpoint`);
  }

  async detectLedgerReorg(stream: StreamName, newLedger: bigint): Promise<boolean> {
    const { data, error } = await this.client.rpc("detect_ledger_reorg", {
      p_stream: stream,
      p_new_ledger: newLedger.toString(),
    });
    assertNoError(error, `detect ${stream} ledger reorg`);
    return data === true;
  }

  async recordAttestationEvidence(
    recordHash: string,
    stellarAddress: string,
    ledgerNumber: bigint,
    transactionHash: string,
    attestedAt: string,
    decision: string,
  ): Promise<{ success: boolean; reason: string }> {
    const { data, error } = await this.client.rpc(
      "record_attestation_evidence",
      {
        p_record_hash: recordHash,
        p_stellar_address: stellarAddress,
        p_ledger_number: ledgerNumber.toString(),
        p_transaction_hash: transactionHash,
        p_attested_at: attestedAt,
        p_decision: decision,
      },
    );
    assertNoError(error, "record attestation evidence");

    if (!data || data.length === 0) {
      throw new Error("record attestation evidence returned no result");
    }

    const result = data[0];
    return {
      success: result.success === true,
      reason: result.reason,
    };
  }

  async recordPayoutEvidence(
    recordHash: string,
    stellarAddress: string,
    ledgerNumber: bigint | undefined,
    transactionHash: string,
    pagingToken: string,
    amountUsdc: string,
    paidAt: string,
    decision: string,
  ): Promise<{ success: boolean; reason: string }> {
    const { data, error } = await this.client.rpc(
      "record_payout_evidence",
      {
        p_record_hash: recordHash,
        p_stellar_address: stellarAddress,
        p_ledger_number: ledgerNumber ? ledgerNumber.toString() : null,
        p_transaction_hash: transactionHash,
        p_paging_token: pagingToken,
        p_amount_usdc: Number(amountUsdc),
        p_paid_at: paidAt,
        p_decision: decision,
      },
    );
    assertNoError(error, "record payout evidence");

    if (!data || data.length === 0) {
      throw new Error("record payout evidence returned no result");
    }

    const result = data[0];
    return {
      success: result.success === true,
      reason: result.reason,
    };
  }

  async applyAttestation(event: AttestationEvent): Promise<LedgerAwareApplyResult> {
    // Check for reorg
    const checkpoint = await this.getLedgerCheckpoint("attestations");
    const reorgDetected = isLedgerReorgLikely(
      checkpoint,
      BigInt(event.ledger),
      "", // cursor not available at this layer
    );

    // Apply the base decision
    const { data, error } = await this.client.rpc("apply_chw_attestation", {
      p_record_hash: event.recordHash,
      p_stellar_address: event.stellarAddress,
      p_attested_at: event.attestedAt,
    });
    assertNoError(error, "apply attestation");
    if (data === null) throw new Error("apply attestation returned no decision");

    const decision = data;

    // Record evidence
    let evidenceRecorded = false;
    let evidenceFailureReason: string | undefined;

    try {
      const evidenceResult = await this.recordAttestationEvidence(
        event.recordHash,
        event.stellarAddress,
        BigInt(event.ledger),
        event.transactionHash,
        event.attestedAt,
        decision,
      );
      evidenceRecorded = evidenceResult.success;
      if (!evidenceRecorded) {
        evidenceFailureReason = evidenceResult.reason;
      }
    } catch (err) {
      evidenceFailureReason = err instanceof Error ? err.message : "unknown";
    }

    // Log conflict if reorg detected
    let conflictLogged = false;
    if (reorgDetected && checkpoint) {
      try {
        await this.client.from("conflicting_observations").insert({
          record_hash: event.recordHash,
          conflict_type: "reorg_detected",
          previous_state: {
            ledger: checkpoint.ledgerNumber.toString(),
            txHash: checkpoint.lastTxHash,
          },
          current_state: {
            ledger: event.ledger,
            txHash: event.transactionHash,
          },
        });
        conflictLogged = true;
      } catch {
        // Swallow conflict logging errors; don't block apply
      }
    }

    return {
      decision,
      evidenceRecorded,
      evidenceFailureReason,
      reorgDetected,
      conflictLogged,
    };
  }

  async applyPayout(event: PayoutEvent): Promise<LedgerAwareApplyResult> {
    // Check for reorg
    const checkpoint = await this.getLedgerCheckpoint("payments");
    const reorgDetected = isLedgerReorgLikely(checkpoint, BigInt(event.ledger ?? 0), event.pagingToken);

    // Apply the base decision
    const { data, error } = await this.client.rpc("apply_chw_payout", {
      p_record_hash: event.recordHash,
      p_stellar_address: event.stellarAddress,
      p_amount_usdc: Number(event.amountUsdc),
      p_payout_tx_hash: event.transactionHash,
      p_paid_at: event.paidAt,
      p_paging_token: event.pagingToken,
    });
    assertNoError(error, "apply payout");
    if (data === null) throw new Error("apply payout returned no decision");

    const decision = data;

    // Record evidence
    let evidenceRecorded = false;
    let evidenceFailureReason: string | undefined;

    try {
      const evidenceResult = await this.recordPayoutEvidence(
        event.recordHash,
        event.stellarAddress,
        event.ledger ? BigInt(event.ledger) : undefined,
        event.transactionHash,
        event.pagingToken,
        event.amountUsdc,
        event.paidAt,
        decision,
      );
      evidenceRecorded = evidenceResult.success;
      if (!evidenceRecorded) {
        evidenceFailureReason = evidenceResult.reason;
      }
    } catch (err) {
      evidenceFailureReason = err instanceof Error ? err.message : "unknown";
    }

    // Log conflict if reorg detected
    let conflictLogged = false;
    if (reorgDetected && checkpoint) {
      try {
        await this.client.from("conflicting_observations").insert({
          record_hash: event.recordHash,
          conflict_type: "reorg_detected",
          previous_state: {
            cursor: checkpoint.cursor,
            txHash: checkpoint.lastTxHash,
          },
          current_state: {
            cursor: event.pagingToken,
            txHash: event.transactionHash,
          },
        });
        conflictLogged = true;
      } catch {
        // Swallow conflict logging errors
      }
    }

    return {
      decision,
      evidenceRecorded,
      evidenceFailureReason,
      reorgDetected,
      conflictLogged,
    };
  }

  async getConflictingRecords(): Promise<ConflictingObservation[]> {
    const { data, error } = await this.client
      .from("conflicting_observations")
      .select("*")
      .eq("resolved", false)
      .order("detected_at", { ascending: false });
    assertNoError(error, "get conflicting observations");

    if (!data) {
      return [];
    }

    return data.map((row: any) => ({
      id: row.id,
      recordHash: row.record_hash,
      conflictType: row.conflict_type,
      previousState: row.previous_state,
      currentState: row.current_state,
      detectedAt: new Date(row.detected_at),
      resolved: row.resolved,
      resolutionNotes: row.resolution_notes,
      resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
    }));
  }

  async reconcileConflictingRecord(
    conflictId: string,
    resolutionNotes: string,
  ): Promise<void> {
    const { error } = await this.client.rpc("reconcile_conflicting_record", {
      p_conflict_id: conflictId,
      p_resolution_notes: resolutionNotes,
    });
    assertNoError(error, "reconcile conflicting record");
  }

  // ---------------------------------------------------------------------------
  // Chunked ingestion (issue #1060)
  // ---------------------------------------------------------------------------

  /**
   * Idempotent upsert of a decoded event keyed on
   * `(ledger, tx_hash, op_index, event_index)`. Replaying a chunk is safe.
   */
  async upsertIngestedEvent(
    stream: StreamName,
    key: EventIdempotencyKey,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const { error } = await this.client
      .from("stellar_ingested_events")
      .upsert(
        {
          stream,
          ledger: key.ledger.toString(),
          tx_hash: key.txHash,
          op_index: key.opIndex,
          event_index: key.eventIndex,
          payload,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "stream,ledger,tx_hash,op_index,event_index" },
      );
    assertNoError(error, `upsert ${stream} ingested event`);
  }

  /**
   * Marks a leased chunk as completed. Idempotent: completing an already
   * completed chunk is a no-op.
   */
  async recordChunkCompletion(
    chunkId: string,
    workerId: string,
  ): Promise<void> {
    const { error } = await this.client.rpc("complete_ingestion_chunk", {
      p_chunk_id: chunkId,
      p_worker_id: workerId,
    });
    assertNoError(error, "record chunk completion");
  }

  /**
   * Advances the commit cursor only over contiguous completed chunks, so
   * downstream state is applied strictly in ledger order.
   */
  async advanceCommitCursor(stream: StreamName): Promise<ChunkCommitResult> {
    const { data, error } = await this.client.rpc("advance_chunk_commit_cursor", {
      p_stream: stream,
    });
    assertNoError(error, `advance ${stream} commit cursor`);

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) {
      return { committedThroughLedger: null, advanced: false, completedChunks: 0 };
    }

    const committedThrough =
      row.committed_through_ledger === null ||
      row.committed_through_ledger === undefined
        ? null
        : BigInt(row.committed_through_ledger);

    return {
      committedThroughLedger: committedThrough,
      advanced: row.advanced === true,
      completedChunks: Number(row.completed_chunks ?? 0),
    };
  }

  async listIngestionChunks(stream: StreamName): Promise<IngestionChunk[]> {
    const { data, error } = await this.client
      .from("ingestion_chunks")
      .select("*")
      .eq("stream", stream)
      .order("start_ledger", { ascending: true });
    assertNoError(error, `list ${stream} ingestion chunks`);

    if (!data) return [];

    return data.map((row: any) => ({
      id: row.id,
      stream: row.stream,
      startLedger: BigInt(row.start_ledger),
      endLedger: BigInt(row.end_ledger),
      status: row.status,
      leaseOwner: row.lease_owner ?? null,
      leaseExpiresAt: row.lease_expires_at
        ? new Date(row.lease_expires_at)
        : null,
      completedAt: row.completed_at ? new Date(row.completed_at) : null,
    }));
  }

  // ---------------------------------------------------------------------------
  // Accounting periods (issue #1067)
  // ---------------------------------------------------------------------------

  async getAccountingPeriod(periodId: string): Promise<AccountingPeriod | null> {
    const { data, error } = await this.client
      .from("accounting_periods")
      .select("*")
      .eq("id", periodId)
      .maybeSingle();
    assertNoError(error, "get accounting period");
    if (!data) return null;

    const row = data as any;
    return {
      id: row.id,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      state: row.state,
      reportHash: row.report_hash ?? null,
      reportSignature: row.report_signature ?? null,
      closedAt: row.closed_at ? new Date(row.closed_at) : null,
    };
  }

  async openAccountingPeriod(
    periodStart: string,
    periodEnd: string,
  ): Promise<AccountingPeriod> {
    const { data, error } = await this.client
      .from("accounting_periods")
      .insert({ period_start: periodStart, period_end: periodEnd, state: "open" })
      .select("*")
      .single();
    assertNoError(error, "open accounting period");
    const row = data as any;
    return {
      id: row.id,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      state: row.state,
      reportHash: row.report_hash ?? null,
      reportSignature: row.report_signature ?? null,
      closedAt: row.closed_at ? new Date(row.closed_at) : null,
    };
  }

  async getReconciliationSummary(periodId: string): Promise<ReconciliationSummary> {
    const { data, error } = await this.client.rpc("get_period_reconciliation", {
      p_period_id: periodId,
    });
    assertNoError(error, "get period reconciliation");

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) {
      return { clean: true, unreconciledBreaks: 0, breakIds: [] };
    }

    const breakIds: string[] = Array.isArray(row.break_ids) ? row.break_ids : [];
    const unreconciled = Number(row.unreconciled_breaks ?? breakIds.length);
    return {
      clean: unreconciled === 0,
      unreconciledBreaks: unreconciled,
      breakIds,
    };
  }

  /**
   * Close workflow: `open -> closing -> closed`. Reconciliation must be clean,
   * or unreconciled breaks must be explicitly acknowledged. The report is
   * generated and signed before the period is locked.
   */
  async closeAccountingPeriod(input: ClosePeriodInput): Promise<AccountingPeriod> {
    const period = await this.getAccountingPeriod(input.periodId);
    if (!period) throw new Error(`accounting period ${input.periodId} not found`);
    if (period.state === "closed") {
      throw new Error(`accounting period ${input.periodId} is already closed`);
    }

    const reconciliation = await this.getReconciliationSummary(input.periodId);
    if (!reconciliation.clean) {
      if (!input.acknowledgeBreaks) {
        throw new Error(
          `cannot close period ${input.periodId}: ${reconciliation.unreconciledBreaks} unreconciled break(s) require acknowledgement`,
        );
      }
      const { error: ackError } = await this.client
        .from("accounting_period_break_acknowledgements")
        .insert({
          period_id: input.periodId,
          break_ids: reconciliation.breakIds,
          acknowledged_by: input.acknowledgedBy ?? null,
          note: input.acknowledgementNote ?? null,
        });
      assertNoError(ackError, "acknowledge reconciliation breaks");
    }

    // Move to `closing` so no new entries can be posted while we sign.
    const { error: closingError } = await this.client.rpc(
      "transition_accounting_period",
      { p_period_id: input.periodId, p_target_state: "closing" },
    );
    assertNoError(closingError, "transition accounting period to closing");

    const closingPeriod: AccountingPeriod = { ...period, state: "closing" };
    const { reportHash, signature } = await input.generateAndSignReport(
      closingPeriod,
    );

    const { error: lockError } = await this.client.rpc(
      "lock_accounting_period",
      {
        p_period_id: input.periodId,
        p_report_hash: reportHash,
        p_report_signature: signature,
      },
    );
    assertNoError(lockError, "lock accounting period");

    const locked = await this.getAccountingPeriod(input.periodId);
    if (!locked) throw new Error("accounting period disappeared after lock");
    return locked;
  }

  /**
   * Posts a reversing entry in the current open period that mirrors the
   * original entry, plus an optional adjusting entry, both linked via
   * `corrects_entry_id`. Double-entry invariants are enforced by the
   * `post_correction_entry` RPC (debits must equal credits).
   */
  async postCorrectionEntry(
    input: CorrectionEntryInput,
  ): Promise<CorrectionEntryResult> {
    const amount = Number(input.amountUsdc);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("correction amount must be a positive number");
    }

    const { data, error } = await this.client.rpc("post_correction_entry", {
      p_period_id: input.periodId,
      p_corrects_entry_id: input.correctsEntryId,
      p_debit_account: input.debitAccount,
      p_credit_account: input.creditAccount,
      p_amount_usdc: amount,
      p_memo: input.memo,
      p_posted_by: input.postedBy,
    });
    assertNoError(error, "post correction entry");

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error("post correction entry returned no result");

    return {
      reversingEntryId: row.reversing_entry_id,
      adjustingEntryId: row.adjusting_entry_id ?? null,
      correctsEntryId: input.correctsEntryId,
    };
  }
}
