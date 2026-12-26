/**
 * Reconciliation logic for detecting and resolving inconsistent records
 * across attestation and payout state. Runs independently and identifies
 * records that silently diverged (verified but not paid, paid but not verified, etc.).
 *
 * Designed to be called periodically (or on-demand by operators) to detect
 * inconsistencies that the main indexer loop may have missed due to provider
 * lag or conflicting observations.
 *
 * Also exposes double-entry ledger reconciliation helpers (issue #562): the
 * journal is the source of truth for CHW incentives, so reconciliation is a
 * query over `ledger_entries` rather than a script over independent rows.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createWorkloadClient } from "@/lib/supabase/workload";
import type { Database } from "@/lib/supabase/types";
import { logError, logInfo, logWarn } from "@/lib/logging/logger";
import { payoutBatchReference } from "./batch-payout";
import {
  AnchorTransactionClient,
  type AnchorTransactionRecord,
  type AnchorTransactionStatus,
} from "@/lib/stellar/anchor/transactions";
import { alertPayoutsOnCall } from "@/lib/stellar/anchor/oncall";
import { openDisputeForBreak } from "@/lib/stellar/anchor/disputes";
import { signFunderReport } from "@/lib/stellar/anchor/funder-report";

/** A payout observed on-chain, as needed for reference-first matching. */
export interface ObservedPayout {
  transactionHash: string;
  /** Payout reference decoded from the transaction Memo.hash, if any. */
  memoReference?: string | null;
  /** Obligation ids covered by the transaction, when known from the memo. */
  obligationIds?: string[];
}

/** An off-chain ledger entry (payout obligation) to match against. */
export interface LedgerPayoutEntry {
  obligationId: string;
  transactionHash?: string | null;
}

export type PayoutMatchStrategy = "memo" | "hash" | "unmatched";

export interface PayoutMatch {
  obligationId: string;
  transactionHash: string;
  strategy: PayoutMatchStrategy;
}

export interface PayoutMatchResult {
  matches: PayoutMatch[];
  unmatchedObligations: string[];
  unmatchedTransactions: string[];
}

/**
 * Reconciles on-chain payouts against off-chain ledger entries, matching on
 * the payout reference memo first and falling back to the transaction hash
 * (issue #900). Memo-first matching is what makes retried and fee-bumped
 * transactions reconcile: a fee-bump wraps the inner transaction and keeps
 * its memo, and a retried batch re-derives the same reference from the same
 * obligation set, so both still resolve to the same ledger entries even when
 * the transaction hash differs from the one recorded at submission time.
 */
export function reconcilePayoutReferences(
  observed: ObservedPayout[],
  entries: LedgerPayoutEntry[],
): PayoutMatchResult {
  const matches: PayoutMatch[] = [];
  const matchedObligations = new Set<string>();
  const matchedTransactions = new Set<string>();

  const byMemo = new Map<string, ObservedPayout>();
  const byHash = new Map<string, ObservedPayout>();
  for (const payout of observed) {
    if (payout.memoReference) byMemo.set(payout.memoReference, payout);
    byHash.set(payout.transactionHash, payout);
  }

  // Pass 1: memo reference. A memo covers a whole batch, so every obligation
  // in that batch resolves to the same transaction.
  for (const entry of entries) {
    if (matchedObligations.has(entry.obligationId)) continue;
    const reference = payoutBatchReference([entry.obligationId]);
    const payout = byMemo.get(reference);
    if (!payout) continue;
    matches.push({
      obligationId: entry.obligationId,
      transactionHash: payout.transactionHash,
      strategy: "memo",
    });
    matchedObligations.add(entry.obligationId);
    matchedTransactions.add(payout.transactionHash);
  }

  // Pass 2: transaction hash, for historical payouts submitted before the
  // memo scheme existed (or with a memo we cannot decode).
  for (const entry of entries) {
    if (matchedObligations.has(entry.obligationId)) continue;
    if (!entry.transactionHash) continue;
    const payout = byHash.get(entry.transactionHash);
    if (!payout) continue;
    matches.push({
      obligationId: entry.obligationId,
      transactionHash: payout.transactionHash,
      strategy: "hash",
    });
    matchedObligations.add(entry.obligationId);
    matchedTransactions.add(payout.transactionHash);
  }

  return {
    matches,
    unmatchedObligations: entries
      .map((entry) => entry.obligationId)
      .filter((id) => !matchedObligations.has(id)),
    unmatchedTransactions: observed
      .map((payout) => payout.transactionHash)
      .filter((hash) => !matchedTransactions.has(hash)),
  };
}

/**
 * Backfill helper: derives the payout reference memo for a historical batch
 * from its obligation ids, so pre-memo payouts can be re-referenced without
 * re-reading the chain. Returns null for an empty batch.
 */
export function backfillPayoutReference(obligationIds: string[]): string | null {
  if (obligationIds.length === 0) return null;
  return payoutBatchReference(obligationIds);
}

export interface ReconciliationRecord {
  recordHash: string;
  // Attestation state
  attestationExists: boolean;
  attestationLedger?: bigint;
  attestationTxHash?: string;
  attestationTimestamp?: string;
  revoked?: boolean;
  expiry?: number;
  // Payout state
  payoutStatus?: "pending" | "paid" | "awaiting_attestation" | "address_mismatch";
  payoutLedger?: bigint;
  payoutTxHash?: string;
  payoutAmount?: string;
  payoutTimestamp?: string;
  // Conflict
  isInconsistent: boolean;
  inconsistencyType?: string;
}

export interface ReconciliationBatch {
  totalRecords: number;
  inconsistentRecords: ReconciliationRecord[];
  paidButNotVerified: ReconciliationRecord[];
  verifiedButNotPaid: ReconciliationRecord[];
  revokedButPaid: ReconciliationRecord[];
  expiredButPaid: ReconciliationRecord[];
  addressMismatchRecords: ReconciliationRecord[];
}

/**
 * Result of reconciling the double-entry journal against the legacy
 * obligation/settlement tables. `balanced` is true when every journal sums to
 * zero and the derived balances match the legacy rows.
 */
export interface LedgerReconciliationResult {
  balanced: boolean;
  unbalancedJournals: Array<{ journalId: string; netStroops: string }>;
  chwPayableStroops: string;
  chwSettledStroops: string;
  poolLiabilityStroops: string;
  legacyObligationStroops: string;
  legacySettlementStroops: string;
  discrepancies: string[];
}

/**
 * Result of the period close gate (issue #1067): a period may only be closed
 * when reconciliation is clean, or when every unreconciled break has been
 * explicitly acknowledged by an operator.
 */
export interface PeriodCloseGateResult {
  /** True when reconciliation is clean and no acknowledgement is required. */
  clean: boolean;
  /** True when the period may be closed (clean, or all breaks acknowledged). */
  canClose: boolean;
  /** Unreconciled breaks that still block the close. */
  unacknowledgedBreaks: string[];
  /** Breaks that were already acknowledged for this period. */
  acknowledgedBreaks: string[];
  /** Underlying ledger reconciliation snapshot. */
  reconciliation: LedgerReconciliationResult;
}

/** An operator acknowledgement of an unreconciled break for a period. */
export interface BreakAcknowledgement {
  periodId: string;
  breakKey: string;
  acknowledgedBy: string;
  reason?: string;
  acknowledgedAt?: string;
}

/**
 * Audit-safe reconciliation: cross-reference attestation and payout state
 * to identify silently diverged records. Does not modify state, only logs conflicts.
 */
export class ReconciliationEngine {
  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "payout_indexer",
    ),
  ) {}

  /**
   * Reconcile all records: compare attestation evidence against payout status.
   * Returns a summary of detected inconsistencies without modifying state.
   */
  async reconcileAll(): Promise<ReconciliationBatch> {
    try {
      logInfo("Starting full reconciliation pass");

      // Fetch all attestation evidence
      const { data: attestationData, error: attestationError } = await this.client
        .from("attestation_evidence")
        .select("*");

      if (attestationError) {
        throw new Error(`fetch attestation evidence: ${attestationError.message}`);
      }

      // Fetch all payout evidence
      const { data: payoutData, error: payoutError } = await this.client
        .from("payout_evidence")
        .select("*");

      if (payoutError) {
        throw new Error(`fetch payout evidence: ${payoutError.message}`);
      }

      // Fetch all payout records
      const { data: payoutsData, error: payoutsError } = await this.client
        .from("chw_payouts")
        .select("*");

      if (payoutsError) {
        throw new Error(`fetch chw_payouts: ${payoutsError.message}`);
      }

      // Unsolicited inbound operations (dust, spam, unexpected memos) are
      // quarantined in a separate table and must never enter reconciliation.
      // We only count them for auditability/alerting; their memo text is never
      // surfaced here.
      const { count: unsolicitedCount, error: unsolicitedError } = await this.client
        .from("unsolicited_inbound_operations")
        .select("id", { count: "exact", head: true });

      if (unsolicitedError) {
        logWarn("Failed to count quarantined unsolicited operations", {
          error: unsolicitedError.message,
        });
      } else if (unsolicitedCount && unsolicitedCount > 0) {
        logInfo("Quarantined unsolicited inbound operations excluded from reconciliation", {
          unsolicitedCount,
        });
      }
=======

      // Build maps for quick lookup
      const attestationsByHash = new Map(
        (attestationData || []).map((att: any) => [att.record_hash, att]),
      );
      const payoutsByHash = new Map(
        (payoutsData || []).map((payout: any) => [payout.record_hash, payout]),
      );
      const payoutEvidenceByHash = new Map(
        (payoutData || []).map((pe: any) => [pe.record_hash, pe]),
      );

      // Collect all unique record hashes
      const allHashes = new Set([
        ...attestationsByHash.keys(),
        ...payoutsByHash.keys(),
      ]);

      const inconsistentRecords: ReconciliationRecord[] = [];
      const paidButNotVerified: ReconciliationRecord[] = [];
      const verifiedButNotPaid: ReconciliationRecord[] = [];
      const revokedButPaid: ReconciliationRecord[] = [];
      const expiredButPaid: ReconciliationRecord[] = [];
      const addressMismatchRecords: ReconciliationRecord[] = [];

      // Analyze each record
      for (const recordHash of allHashes) {
        const attestation = attestationsByHash.get(recordHash);
        const payout = payoutsByHash.get(recordHash);
        const payoutEvidence = payoutEvidenceByHash.get(recordHash);

        const record: ReconciliationRecord = {
          recordHash,
          attestationExists: !!attestation,
          isInconsistent: false,
        };

        // Populate attestation state
        if (attestation) {
          record.attestationLedger = BigInt(attestation.ledger_number);
          record.attestationTxHash = attestation.transaction_hash;
          record.attestationTimestamp = attestation.attested_at;
          record.revoked = attestation.revoked;
          record.expiry = attestation.expiry;
        }

        // Populate payout state
        if (payout) {
          record.payoutStatus = payout.status;
          record.payoutTxHash = payout.payout_tx_hash;
          record.payoutAmount = payout.amount_usdc;
          record.payoutTimestamp = payout.paid_at;
        }

        if (payoutEvidence) {
          record.payoutLedger = payoutEvidence.ledger_number ? BigInt(payoutEvidence.ledger_number) : undefined;
        }

        // Detect inconsistencies
        const issues: string[] = [];

        // Check: paid but no attestation
        if (payout?.status === "paid" && !attestation) {
          issues.push("paid_without_attestation");
          paidButNotVerified.push(record);
        }

        // Check: verified but not paid
        if (attestation && payout?.status !== "paid") {
          issues.push("verified_not_paid");
          verifiedButNotPaid.push(record);
        }

        // Check: revoked but still marked paid
        if (attestation?.revoked && payout?.status === "paid") {
          issues.push("revoked_but_paid");
          revokedButPaid.push(record);
        }

        // Check: expired but still marked paid
        const now = Math.floor(Date.now() / 1000);
        if (attestation?.expiry && attestation.expiry < now && payout?.status === "paid") {
          issues.push("expired_but_paid");
          expiredButPaid.push(record);
        }

        // Check: address mismatch in observations
        if (payout?.status === "address_mismatch") {
          issues.push("address_mismatch");
          addressMismatchRecords.push(record);
        }

        if (issues.length > 0) {
          record.isInconsistent = true;
          record.inconsistencyType = issues.join(", ");
          inconsistentRecords.push(record);
        }
      }

      const batch: ReconciliationBatch = {
        totalRecords: allHashes.size,
        inconsistentRecords,
        paidButNotVerified,
        verifiedButNotPaid,
        revokedButPaid,
        expiredButPaid,
        addressMismatchRecords,
      };

      logInfo("Reconciliation pass complete", {
        totalRecords: batch.totalRecords,
        inconsistentCount: batch.inconsistentRecords.length,
        paidNotVerified: batch.paidButNotVerified.length,
        verifiedNotPaid: batch.verifiedButNotPaid.length,
        revokedButPaid: batch.revokedButPaid.length,
        expiredButPaid: batch.expiredButPaid.length,
        addressMismatch: batch.addressMismatchRecords.length,
      });

      return batch;
    } catch (error) {
      logError("Reconciliation pass failed", error);
      throw error;
    }
  }

  /**
   * Reconcile the double-entry journal (issue #562).
   *
   * Every journal must balance to zero (enforced by a deferred constraint
   * trigger in the database); this pass surfaces any journal that does not,
   * and compares the derived CHW payable / settled balances against the legacy
   * `payout_obligations` and `payout_settlements` rows so the backfill can be
   * verified. Read-only: never mutates ledger state.
   */
  async reconcileLedger(): Promise<LedgerReconciliationResult> {
    try {
      logInfo("Starting double-entry ledger reconciliation pass");

      const { data: entries, error: entriesError } = await this.client
        .from("ledger_entries")
        .select("journal_id, account_id, amount_stroops, direction");

      if (entriesError) {
        throw new Error(`fetch ledger_entries: ${entriesError.message}`);
      }

      const { data: accounts, error: accountsError } = await this.client
        .from("ledger_accounts")
        .select("id, code");

      if (accountsError) {
        throw new Error(`fetch ledger_accounts: ${accountsError.message}`);
      }

      const accountCodeById = new Map(
        (accounts || []).map((acct: any) => [acct.id, acct.code as string]),
      );

      // Sum signed entries per journal; a balanced journal nets to zero.
      const journalNets = new Map<string, bigint>();
      const balanceByCode = new Map<string, bigint>();

      for (const entry of entries || []) {
        const amount = BigInt(entry.amount_stroops);
        const signed = entry.direction === "debit" ? amount : -amount;

        const journalId = entry.journal_id as string;
        journalNets.set(journalId, (journalNets.get(journalId) ?? 0n) + signed);

        const code = accountCodeById.get(entry.account_id) ?? "unknown";
        balanceByCode.set(code, (balanceByCode.get(code) ?? 0n) + signed);
      }

      const unbalancedJournals = Array.from(journalNets.entries())
        .filter(([, net]) => net !== 0n)
        .map(([journalId, net]) => ({ journalId, netStroops: net.toString() }));

      const chwPayableStroops = (balanceByCode.get("chw_payable") ?? 0n).toString();
      const chwSettledStroops = (balanceByCode.get("chw_settled") ?? 0n).toString();
      const poolLiabilityStroops = (balanceByCode.get("pool") ?? 0n).toString();

      // Compare against legacy rows so the backfill can be verified.
      const { data: obligations, error: obligationsError } = await this.client
        .from("payout_obligations")
        .select("amount_stroops");

      if (obligationsError) {
        throw new Error(`fetch payout_obligations: ${obligationsError.message}`);
      }

      const { data: settlements, error: settlementsError } = await this.client
        .from("payout_settlements")
        .select("amount_stroops");

      if (settlementsError) {
        throw new Error(`fetch payout_settlements: ${settlementsError.message}`);
      }

      const legacyObligationStroops = (obligations || [])
        .reduce((sum: bigint, row: any) => sum + BigInt(row.amount_stroops), 0n)
        .toString();
      const legacySettlementStroops = (settlements || [])
        .reduce((sum: bigint, row: any) => sum + BigInt(row.amount_stroops), 0n)
        .toString();

      const discrepancies: string[] = [];
      if (unbalancedJournals.length > 0) {
        discrepancies.push(`${unbalancedJournals.length} journal(s) do not balance to zero`);
      }
      if (chwPayableStroops !== legacyObligationStroops) {
        discrepancies.push(
          `chw_payable (${chwPayableStroops}) != payout_obligations (${legacyObligationStroops})`,
        );
      }
      if (chwSettledStroops !== legacySettlementStroops) {
        discrepancies.push(
          `chw_settled (${chwSettledStroops}) != payout_settlements (${legacySettlementStroops})`,
        );
      }

      const result: LedgerReconciliationResult = {
        balanced: discrepancies.length === 0,
        unbalancedJournals,
        chwPayableStroops,
        chwSettledStroops,
        poolLiabilityStroops,
        legacyObligationStroops,
        legacySettlementStroops,
        discrepancies,
      };

      if (result.balanced) {
        logInfo("Double-entry ledger reconciliation pass complete", {
          chwPayableStroops,
          chwSettledStroops,
          poolLiabilityStroops,
        });
      } else {
        logWarn("Double-entry ledger reconciliation found discrepancies", {
          discrepancies,
        });
      }

      return result;
    } catch (error) {
      logError("Double-entry ledger reconciliation pass failed", error);
      throw error;
    }
  }

  /**
   * Period close gate (issue #1067): evaluates whether an accounting period
   * may be closed. Reconciliation must be clean; otherwise every unreconciled
   * break must have an explicit operator acknowledgement recorded for the
   * period. Read-only: never mutates ledger or period state.
   */
  async checkPeriodCloseGate(
    periodId: string,
  ): Promise<PeriodCloseGateResult> {
    const reconciliation = await this.reconcileLedger();

    // Derive stable break keys from the reconciliation snapshot so that
    // acknowledgements survive re-runs of the reconciliation pass.
    const breaks: string[] = [];
    for (const journal of reconciliation.unbalancedJournals) {
      breaks.push(`unbalanced_journal:${journal.journalId}`);
    }
    for (const discrepancy of reconciliation.discrepancies) {
      if (discrepancy.startsWith("chw_payable")) {
        breaks.push("discrepancy:chw_payable");
      } else if (discrepancy.startsWith("chw_settled")) {
        breaks.push("discrepancy:chw_settled");
      } else if (!discrepancy.includes("journal(s) do not balance")) {
        breaks.push(`discrepancy:${discrepancy}`);
      }
    }

    const clean = breaks.length === 0;

    let acknowledgedBreaks: string[] = [];
    if (!clean) {
      const { data: acks, error: acksError } = await this.client
        .from("period_break_acknowledgements")
        .select("break_key")
        .eq("period_id", periodId);

      if (acksError) {
        throw new Error(
          `fetch period_break_acknowledgements: ${acksError.message}`,
        );
      }

      const ackSet = new Set(
        (acks || []).map((row: any) => row.break_key as string),
      );
      acknowledgedBreaks = breaks.filter((key) => ackSet.has(key));
    }

    const unacknowledgedBreaks = breaks.filter(
      (key) => !acknowledgedBreaks.includes(key),
    );

    const result: PeriodCloseGateResult = {
      clean,
      canClose: clean || unacknowledgedBreaks.length === 0,
      unacknowledgedBreaks,
      acknowledgedBreaks,
      reconciliation,
    };

    if (result.canClose) {
      logInfo("Period close gate passed", {
        periodId,
        clean,
        acknowledgedCount: acknowledgedBreaks.length,
      });
    } else {
      logWarn("Period close gate blocked by unreconciled breaks", {
        periodId,
        unacknowledgedBreaks,
      });
    }

    return result;
  }

  /**
   * Records an operator acknowledgement for an unreconciled break so the
   * period close workflow can proceed despite it (issue #1067). Idempotent:
   * re-acknowledging the same break updates the reason/actor.
   */
  async acknowledgeBreak(
    acknowledgement: BreakAcknowledgement,
  ): Promise<BreakAcknowledgement> {
    const { periodId, breakKey, acknowledgedBy, reason } = acknowledgement;

    if (!periodId || !breakKey) {
      throw new Error("acknowledgeBreak requires periodId and breakKey");
    }
    if (!acknowledgedBy) {
      throw new Error("acknowledgeBreak requires acknowledgedBy");
    }

    const { data, error } = await this.client
      .from("period_break_acknowledgements")
      .upsert(
        {
          period_id: periodId,
          break_key: breakKey,
          acknowledged_by: acknowledgedBy,
          reason: reason ?? null,
        },
        { onConflict: "period_id,break_key" },
      )
      .select("period_id, break_key, acknowledged_by, reason, acknowledged_at")
      .single();

    if (error) {
      throw new Error(
        `acknowledge period break: ${error.message}`,
      );
    }

    logInfo("Acknowledged unreconciled break for period close", {
      periodId,
      breakKey,
      acknowledgedBy,
    });

    return {
      periodId: (data as any).period_id,
      breakKey: (data as any).break_key,
      acknowledgedBy: (data as any).acknowledged_by,
      reason: (data as any).reason ?? undefined,
      acknowledgedAt: (data as any).acknowledged_at ?? undefined,
    };
  }

  /**
   * Deep reconcile a single record: fetch all evidence, verify consistency,
   * and suggest resolution steps without modifying state.
   */
  async reconcileRecord(
    recordHash: string,
  ): Promise<{
    record: ReconciliationRecord;
    evidenceChain: Array<{
      type: string;
      timestamp: string;
      ledger?: bigint;
      txHash: string;
      decision: string;
    }>;
    recommendedActions: string[];
  }> {
    try {
      // Fetch all evidence for this record
      const { data: attestationEv, error: attestationEvError } = await this.client
        .from("attestation_evidence")
        .select("*")
        .eq("record_hash", recordHash)
        .order("evidence