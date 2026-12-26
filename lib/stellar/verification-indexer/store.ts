import type { SupabaseClient } from "@supabase/supabase-js";

import { createWorkloadClient } from "@/lib/supabase/workload";
import type { Database } from "@/lib/supabase/types";

import type {
  ContractAdminEvent,
  ContractGovernanceStore,
  ContractTrustStatus,
  FinalizedAttestationEvent,
  TtlExtensionFeeObservation,
  TtlExtensionFeeStore,
  VerificationEvidenceStore,
} from "./types";

/** A ledger-range chunk of catch-up work recorded for parallel ingestion. */
export interface IngestionChunk {
  id: string;
  stream: string;
  startLedger: number;
  endLedger: number;
  status: "pending" | "leased" | "completed";
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  completedAt: string | null;
}

/** Result of attempting to advance the commit cursor over contiguous chunks. */
export interface CommitCursorAdvance {
  previousCursor: string | null;
  cursor: string | null;
  advanced: boolean;
  committedChunks: number;
}

function assertNoError(
  error: { message: string } | null,
  operation: string,
): void {
  if (error) throw new Error(`${operation}: ${error.message}`);
}

/** Database adapter used by the protocol worker, never by a browser client. */
export class SupabaseVerificationEvidenceStore implements VerificationEvidenceStore {
  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "verification_indexer",
    ),
  ) {}

  async getCursor(): Promise<string | null> {
    const { data, error } = await this.client
      .from("protocol_indexer_checkpoints")
      .select("cursor")
      .eq("stream", "attestations")
      .maybeSingle();
    assertNoError(error, "read protocol checkpoint");
    return data?.cursor ?? null;
  }

  async applyFinalized(event: FinalizedAttestationEvent): Promise<void> {
    const { error } = await this.client.rpc(
      "apply_finalized_attestation_evidence",
      {
        p_event_id: event.eventId,
        p_intent_id: event.intentId,
        p_record_commitment: event.recordCommitment,
        p_attester_address: event.attesterAddress,
        p_transaction_hash: event.transactionHash,
        p_ledger_sequence: event.ledgerSequence,
        p_ledger_hash: event.ledgerHash,
        p_event_index: event.eventIndex,
        p_observed_at: event.observedAt,
        p_finalized_at: event.finalizedAt,
        p_network_passphrase_hash: event.networkPassphraseHash,
        p_contract_id: event.contractId,
        p_contract_version: event.contractVersion,
        p_schema_version: event.schemaVersion,
        p_idempotency_key: event.idempotencyKey,
      },
    );
    assertNoError(error, "apply finalized attestation evidence");
  }

  async quarantine(eventId: string, reasonCode: string): Promise<void> {
    const { error } = await this.client.rpc("quarantine_protocol_event", {
      p_stream: "attestations",
      p_event_id: eventId,
      p_reason_code: reasonCode,
    });
    assertNoError(error, "quarantine protocol event");
  }

  async saveCursor(cursor: string): Promise<void> {
    const { error } = await this.client
      .from("protocol_indexer_checkpoints")
      .upsert(
        {
          stream: "attestations",
          cursor,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "stream" },
      );
    assertNoError(error, "save protocol checkpoint");
  }

  /**
   * Idempotent upsert of a finalized attestation event keyed on
   * `(ledger, tx_hash, op_index, event_index)` so a chunk can be reprocessed
   * safely without creating duplicates or gaps.
   */
  async upsertFinalizedEvent(
    event: FinalizedAttestationEvent,
    opIndex: number,
  ): Promise<void> {
    const { error } = await this.client
      .from("finalized_attestation_evidence")
      .upsert(
        {
          event_id: event.eventId,
          intent_id: event.intentId,
          record_commitment: event.recordCommitment,
          attester_address: event.attesterAddress,
          transaction_hash: event.transactionHash,
          ledger_sequence: event.ledgerSequence,
          ledger_hash: event.ledgerHash,
          op_index: opIndex,
          event_index: event.eventIndex,
          observed_at: event.observedAt,
          finalized_at: event.finalizedAt,
          network_passphrase_hash: event.networkPassphraseHash,
          contract_id: event.contractId,
          contract_version: event.contractVersion,
          schema_version: event.schemaVersion,
          idempotency_key: event.idempotencyKey,
        },
        {
          onConflict:
            "ledger_sequence,transaction_hash,op_index,event_index",
        },
      );
    assertNoError(error, "upsert finalized attestation evidence");
  }

  /** Record that a ledger-range chunk has been fully applied. */
  async markChunkCompleted(chunkId: string): Promise<void> {
    const { error } = await this.client
      .from("indexer_ingestion_chunks")
      .update({
        status: "completed",
        completed_at: new Date().toISOString(),
        lease_owner: null,
        lease_expires_at: null,
      })
      .eq("id", chunkId)
      .eq("stream", "attestations");
    assertNoError(error, "mark ingestion chunk completed");
  }

  /**
   * Advance the commit cursor only over contiguous completed chunks. Returns
   * the new cursor and whether it moved; gaps leave the cursor untouched so
   * downstream state stays deterministic.
   */
  async advanceCommitCursor(): Promise<CommitCursorAdvance> {
    const previousCursor = await this.getCursor();

    const { data: chunks, error } = await this.client
      .from("indexer_ingestion_chunks")
      .select("id, start_ledger, end_ledger, status")
      .eq("stream", "attestations")
      .order("start_ledger", { ascending: true });
    assertNoError(error, "read ingestion chunks");

    if (!chunks || chunks.length === 0) {
      return {
        previousCursor,
        cursor: previousCursor,
        advanced: false,
        committedChunks: 0,
      };
    }

    const previousLedger = previousCursor
      ? Number.parseInt(previousCursor, 10)
      : null;

    let contiguousEnd: number | null =
      previousLedger !== null && Number.isFinite(previousLedger)
        ? previousLedger
        : null;
    let committedChunks = 0;

    for (const chunk of chunks) {
      if (chunk.status !== "completed") break;
      if (contiguousEnd === null) {
        contiguousEnd = chunk.end_ledger;
        committedChunks += 1;
        continue;
      }
      if (chunk.start_ledger > contiguousEnd + 1) break;
      if (chunk.end_ledger > contiguousEnd) {
        contiguousEnd = chunk.end_ledger;
      }
      committedChunks += 1;
    }

    if (contiguousEnd === null || committedChunks === 0) {
      return {
        previousCursor,
        cursor: previousCursor,
        advanced: false,
        committedChunks: 0,
      };
    }

    const nextCursor = String(contiguousEnd);
    if (nextCursor === previousCursor) {
      return {
        previousCursor,
        cursor: previousCursor,
        advanced: false,
        committedChunks: 0,
      };
    }

    await this.saveCursor(nextCursor);
    return {
      previousCursor,
      cursor: nextCursor,
      advanced: true,
      committedChunks,
    };
  }

  /** Detect gaps between the commit cursor and the next pending chunk. */
  async detectGaps(): Promise<Array<{ startLedger: number; endLedger: number }>> {
    const cursor = await this.getCursor();
    const cursorLedger = cursor ? Number.parseInt(cursor, 10) : null;

    const { data: chunks, error } = await this.client
      .from("indexer_ingestion_chunks")
      .select("start_ledger, end_ledger, status")
      .eq("stream", "attestations")
      .order("start_ledger", { ascending: true });
    assertNoError(error, "read ingestion chunks for gap detection");

    const gaps: Array<{ startLedger: number; endLedger: number }> = [];
    let expectedNext =
      cursorLedger !== null && Number.isFinite(cursorLedger)
        ? cursorLedger + 1
        : null;

    for (const chunk of chunks ?? []) {
      if (expectedNext !== null && chunk.start_ledger > expectedNext) {
        gaps.push({
          startLedger: expectedNext,
          endLedger: chunk.start_ledger - 1,
        });
      }
      if (expectedNext === null || chunk.end_ledger >= expectedNext) {
        expectedNext = chunk.end_ledger + 1;
      }
    }

    return gaps;
  }
}

/** Database adapter for the attestation-contract governance monitor. */
export class SupabaseContractGovernanceStore implements ContractGovernanceStore {
  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "verification_indexer",
    ),
  ) {}

  async getCursor(): Promise<string | null> {
    const { data, error } = await this.client
      .from("protocol_indexer_checkpoints")
      .select("cursor")
      .eq("stream", "contract_admin")
      .maybeSingle();
    assertNoError(error, "read contract admin checkpoint");
    return data?.cursor ?? null;
  }

  async getTrustStatus(): Promise<ContractTrustStatus | null> {
    const { data, error } = await this.client
      .from("attestation_contract_trust_state")
      .select("state, wasm_hash, reason_code")
      .maybeSingle();
    assertNoError(error, "read contract trust state");
    return data
      ? {
          state: data.state,
          wasmHash: data.wasm_hash,
          reasonCode: data.reason_code,
        }
      : null;
  }

  async recordAdminEvent(event: ContractAdminEvent): Promise<void> {
    const { error } = await this.client
      .from("attestation_contract_admin_events")
      .upsert(
        {
          event_id: event.eventId,
          kind: event.kind,
          contract_id: event.contractId,
          ledger_sequence: event.ledgerSequence,
          transaction_hash: event.transactionHash,
          wasm_hash: event.wasmHash ?? null,
          subject: event.subject ?? null,
          action: event.action ?? null,
          observed_at: event.observedAt,
        },
        { onConflict: "event_id", ignoreDuplicates: true },
      );
    assertNoError(error, "record contract admin event");
  }

  async setTrustStatus(status: ContractTrustStatus): Promise<void> {
    const { error } = await this.client
      .from("attestation_contract_trust_state")
      .upsert(
        {
          singleton: true,
          state: status.state,
          wasm_hash: status.wasmHash,
          reason_code: status.reasonCode,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "singleton" },
      );
    assertNoError(error, "save contract trust state");
  }

  async saveCursor(cursor: string): Promise<void> {
    const { error } = await this.client
      .from("protocol_indexer_checkpoints")
      .upsert(
        {
          stream: "contract_admin",
          cursor,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "stream" },
      );
    assertNoError(error, "save contract admin checkpoint");
  }
}

/**
 * Database adapter for Soroban storage-rent / TTL-extension fee observations.
 * Feeds the live actual-vs-forecast comparison and the 30-day burn budget alert.
 */
export class SupabaseTtlExtensionFeeStore implements TtlExtensionFeeStore {
  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "verification_indexer",
    ),
  ) {}

  async recordObservation(observation: TtlExtensionFeeObservation): Promise<void> {
    const { error } = await this.client
      .from("ttl_extension_fee_observations")
      .upsert(
        {
          event_id: observation.eventId,
          contract_id: observation.contractId,
          entry_key: observation.entryKey,
          strategy: observation.strategy,
          fee_stroops: observation.feeStroops,
          extended_ledgers: observation.extendedLedgers,
          entry_bytes: observation.entryBytes ?? null,
          ledger_sequence: observation.ledgerSequence,
          transaction_hash: observation.transactionHash,
          observed_at: observation.observedAt,
        },
        { onConflict: "event_id", ignoreDuplicates: true },
      );
    assertNoError(error, "record ttl extension fee observation");
  }

  async recordMonthlyAggregate(
    month: string,
    totalFeeStroops: number,
    observationCount: number,
  ): Promise<void> {
    const { error } = await this.client
      .from("ttl_extension_fee_monthly")
      .upsert(
        {
          month,
          total_fee_stroops: totalFeeStroops,
          observation_count: observationCount,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "month" },
      );
    assertNoError(error, "record ttl extension fee monthly aggregate");
  }
}
