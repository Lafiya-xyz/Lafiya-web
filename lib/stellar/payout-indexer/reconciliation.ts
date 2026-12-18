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
 * Break categories for three-way reconciliation (issue #1062): internal
 * ledger entry <-> on-chain transaction <-> anchor transaction/statement.
 */
export type ThreeWayBreakCategory =
  | "onchain_without_anchor_record"
  | "anchor_pending_beyond_sla"
  | "amount_mismatch_beyond_fx_tolerance"
  | "refunded"
  | "duplicate";

export interface ThreeWayBreak {
  /** Stable key for the break, used for dedupe and operator assignment. */
  breakKey: string;
  category: ThreeWayBreakCategory;
  obligationId?: string | null;
  anchorTransactionId?: string | null;
  stellarTransactionHash?: string | null;
  /** Amounts in stroops (on-chain) and minor units (anchor statement). */
  ledgerAmountStroops?: string | null;
  onchainAmountStroops?: string | null;
  anchorAmountMinor?: string | null;
  /** ISO timestamp the break was first observed, used for ageing. */
  firstSeenAt: string;
  /** Age in hours at the time of the reconciliation run. */
  ageHours: number;
  /** True when the break has exceeded the configured SLA. */
  slaBreached: boolean;
  assignedTo?: string | null;
  disputeId?: string | null;
  details: Record<string, unknown>;
}

export interface ThreeWayReconciliationOptions {
  /** SLA in hours before a pending anchor transaction is a break. */
  pendingSlaHours?: number;
  /** FX tolerance in basis points (1 bp = 0.01%). */
  fxToleranceBps?: number;
  /** Operator to assign newly created breaks to. */
  assignTo?: string | null;
  /** When true, open a CHW dispute for each new break. */
  linkDisputes?: boolean;
  /** When true, alert payouts on-call for SLA-breached breaks. */
  alertOnSlaBreach?: boolean;
  /** Clock injection for deterministic tests. */
  now?: Date;
}

export interface ThreeWayReconciliationResult {
  runId: string;
  startedAt: string;
  finishedAt: string;
  breaks: ThreeWayBreak[];
  counts: Record<ThreeWayBreakCategory, number>;
  slaBreachedCount: number;
  /** Signed payload suitable for inclusion in funder reports. */
  signedReport?: string | null;
}

const DEFAULT_PENDING_SLA_HOURS = 24;
const DEFAULT_FX_TOLERANCE_BPS = 50;

function bpsDiff(actual: bigint, expected: bigint): number {
  if (expected === 0n) return actual === 0n ? 0 : Number.MAX_SAFE_INTEGER;
  const diff = actual > expected ? actual - expected : expected - actual;
  // Scale to basis points without floating point loss for typical amounts.
  return Number((diff * 10_000n) / expected);
}

function hoursBetween(fromIso: string, now: Date): number {
  const from = new Date(fromIso).getTime();
  if (Number.isNaN(from)) return 0;
  return Math.max(0, (now.getTime() - from) / 3_600_000);
}

/**
 * Three-way reconciliation (issue #1062).
 *
 * Compares the internal payout ledger entry, the on-chain Stellar transaction
 * and the anchor off-ramp transaction/statement, and classifies every break.
 * Read-only with respect to ledger state; breaks are persisted to
 * `anchor_reconciliation_breaks` for the operator view and dispute linkage.
 */
export class ThreeWayReconciliationEngine {
  private readonly anchorClient: AnchorTransactionClient;

  constructor(
    private readonly client: SupabaseClient<Database> = createWorkloadClient(
      "payout_indexer",
    ),
    anchorClient?: AnchorTransactionClient,
  ) {
    this.anchorClient = anchorClient ?? new AnchorTransactionClient();
  }

  /**
   * Ingest anchor transaction status (SEP-24/31 `GET /transactions`) and
   * settlement statements into the normalized `anchor_transactions` table,
   * keyed on anchor transaction id and Stellar transaction hash.
   */
  async ingestAnchorTransactions(
    anchorId: string,
    records: AnchorTransactionRecord[],
  ): Promise<number> {
    if (records.length === 0) return 0;

    const rows = records.map((record) => ({
      anchor_id: anchorId,
      anchor_transaction_id: record.id,
      stellar_transaction_hash: record.stellarTransactionHash ?? null,
      status: record.status,
      kind: record.kind ?? null,
      amount_minor: record.amountMinor ?? null,
      asset_code: record.assetCode ?? null,
      fiat_currency: record.fiatCurrency ?? null,
      fiat_amount_minor: record.fiatAmountMinor ?? null,
      statement_reference: record.statementReference ?? null,
      updated_at: record.updatedAt ?? new Date().toISOString(),
    }));

    const { error } = await this.client
      .from("anchor_transactions")
      .upsert(rows, { onConflict: "anchor_id,anchor_transaction_id" });

    if (error) {
      throw new Error(`upsert anchor_transactions: ${error.message}`);
    }

    logInfo("Ingested anchor transactions", {
      anchorId,
      count: rows.length,
    });

    return rows.length;
  }

  /**
   * Fetch the latest status for the given anchor transactions from the anchor
   * and ingest it. Failures for a single anchor are logged and skipped so one
   * unresponsive anchor does not stall the daily run.
   */
  async refreshAnchorTransactions(
    anchorId: string,
    anchorTransactionIds: string[],
  ): Promise<number> {
    if (anchorTransactionIds.length === 0) return 0;
    try {
      const records = await this.anchorClient.getTransactions(
        anchorId,
        anchorTransactionIds,
      );
      return await this.ingestAnchorTransactions(anchorId, records);
    } catch (error) {
      logWarn("Failed to refresh anchor transactions", {
        anchorId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /**
   * Run the three-way reconciliation pass and persist classified breaks.
   */
  async reconcileThreeWay(
    options: ThreeWayReconciliationOptions = {},
  ): Promise<ThreeWayReconciliationResult> {
    const now = options.now ?? new Date();
    const pendingSlaHours = options.pendingSlaHours ?? DEFAULT_PENDING_SLA_HOURS;
    const fxToleranceBps = options.fxToleranceBps ?? DEFAULT_FX_TOLERANCE_BPS;
    const startedAt = now.toISOString();
    const runId = `twr_${now.getTime()}`;

    const { data: ledgerRows, error: ledgerError } = await this.client
      .from("payout_obligations")
      .select(
        "id, amount_stroops, transaction_hash, anchor_transaction_id, created_at",
      );

    if (ledgerError) {
      throw new Error(`fetch payout_obligations: ${ledgerError.message}`);
    }

    const { data: onchainRows, error: onchainError } = await this.client
      .from("payout_evidence")
      .select("transaction_hash, amount_stroops, ledger_number, observed_at");

    if (onchainError) {
      throw new Error(`fetch payout_evidence: ${onchainError.message}`);
    }

    const { data: anchorRows, error: anchorError } = await this.client
      .from("anchor_transactions")
      .select("*");

    if (anchorError) {
      throw new Error(`fetch anchor_transactions: ${anchorError.message}`);
    }

    const anchorByTxId = new Map<string, any>();
    const anchorByStellarHash = new Map<string, any[]>();
    for (const row of anchorRows || []) {
      anchorByTxId.set(row.anchor_transaction_id, row);
      if (row.stellar_transaction_hash) {
        const list = anchorByStellarHash.get(row.stellar_transaction_hash) ?? [];
        list.push(row);
        anchorByStellarHash.set(row.stellar_transaction_hash, list);
      }
    }

    const onchainByHash = new Map<string, any>();
    for (const row of onchainRows || []) {
      onchainByHash.set(row.transaction_hash, row);
    }

    const breaks: ThreeWayBreak[] = [];
    const seenKeys = new Set<string>();

    const pushBreak = (b: Omit<ThreeWayBreak, "breakKey" | "ageHours" | "slaBreached">) => {
      const breakKey = `${b.category}:${b.obligationId ?? ""}:${b.anchorTransactionId ?? ""}:${b.stellarTransactionHash ?? ""}`;
      if (seenKeys.has(breakKey)) return;
      seenKeys.add(breakKey);
      const ageHours = hoursBetween(b.firstSeenAt, now);
      breaks.push({
        ...b,
        breakKey,
        ageHours,
        slaBreached: ageHours > pendingSlaHours,
      });
    };

    // 1. On-chain without anchor record.
    for (const ledger of ledgerRows || []) {
      const txHash = ledger.transaction_hash as string | null;
      if (!txHash) continue;
      const onchain = onchainByHash.get(txHash);
      if (!onchain) continue;
      const anchorMatches = anchorByStellarHash.get(txHash) ?? [];
      if (anchorMatches.length === 0) {
        pushBreak({
          category: "onchain_without_anchor_record",
          obligationId: ledger.id,
          anchorTransactionId: ledger.anchor_transaction_id ?? null,
          stellarTransactionHash: txHash,
          ledgerAmountStroops: String(ledger.amount_stroops),
          onchainAmountStroops: String(onchain.amount_stroops),
          anchorAmountMinor: null,
          firstSeenAt: onchain.observed_at ?? ledger.created_at ?? startedAt,
          assignedTo: options.assignTo ?? null,
          disputeId: null,
          details: { reason: "no anchor transaction for stellar hash" },
        });
      }
    }

    // 2. Anchor pending beyond SLA, 3. amount mismatch, 4. refunded, 5. duplicate.
    for (const anchor of anchorRows || []) {
      const status = anchor.status as AnchorTransactionStatus;
      const stellarHash = anchor.stellar_transaction_hash as string | null;
      const onchain = stellarHash ? onchainByHash.get(stellarHash) : undefined;
      const ledger = (ledgerRows || []).find(
        (row: any) =>
          row.anchor_transaction_id === anchor.anchor_transaction_id ||
          (stellarHash && row.transaction_hash === stellarHash),
      );

      const firstSeenAt =
        anchor.updated_at ?? ledger?.created_at ?? startedAt;

      if (status === "pending" || status === "incomplete") {
        const ageHours = hoursBetween(firstSeenAt, now);
        if (ageHours > pendingSlaHours) {
          pushBreak({
            category: "anchor_pending_beyond_sla",
            obligationId: ledger?.id ?? null,
            anchorTransactionId: anchor.anchor_transaction_id,
            stellarTransactionHash: stellarHash,
            ledgerAmountStroops: ledger ? String(ledger.amount_stroops) : null,
            onchainAmountStroops: onchain ? String(onchain.amount_stroops) : null,
            anchorAmountMinor: anchor.amount_minor ?? null,
            firstSeenAt,
            assignedTo: options.assignTo ?? null,
            disputeId: null,
            details: { status, pendingSlaHours },
          });
        }
      }

      if (status === "refunded" || status === "returned") {
        pushBreak({
          category: "refunded",
          obligationId: ledger?.id ?? null,
          anchorTransactionId: anchor.anchor_transaction_id,
          stellarTransactionHash: stellarHash,
          ledgerAmountStroops: ledger ? String(ledger.amount_stroops) : null,
          onchainAmountStroops: onchain ? String(onchain.amount_stroops) : null,
          anchorAmountMinor: anchor.amount_minor ?? null,
          firstSeenAt,
          assignedTo: options.assignTo ?? null,
          disputeId: null,
          details: { status },
        });
      }

      if (onchain && anchor.amount_minor != null) {
        const expected = BigInt(onchain.amount_stroops);
        const actual = BigInt(anchor.amount_minor);
        const diffBps = bpsDiff(actual, expected);
        if (diffBps > fxToleranceBps) {
          pushBreak({
            category: "amount_mismatch_beyond_fx_tolerance",
            obligationId: ledger?.id ?? null,
            anchorTransactionId: anchor.anchor_transaction_id,
            stellarTransactionHash: stellarHash,
            ledgerAmountStroops: ledger ? String(ledger.amount_stroops) : null,
            onchainAmountStroops: String(onchain.amount_stroops),
            anchorAmountMinor: String(anchor.amount_minor),
            firstSeenAt,
            assignedTo: options.assignTo ?? null,
            disputeId: null,
            details: { diffBps, fxToleranceBps },
          });
        }
      }
    }

    // Duplicate anchor records for the same Stellar transaction hash.
    for (const [hash, list] of anchorByStellarHash.entries()) {
      if (list.length > 1) {
        const first = list[0];
        pushBreak({
          category: "duplicate",
          obligationId: null,
          anchorTransactionId: first.anchor_transaction_id,
          stellarTransactionHash: hash,
          ledgerAmountStroops: null,
          onchainAmountStroops: onchainByHash.get(hash)
            ? String(onchainByHash.get(hash).amount_stroops)
            : null,
          anchorAmountMinor: first.amount_minor ?? null,
          firstSeenAt: first.updated_at ?? startedAt,
          assignedTo: options.assignTo ?? null,
          disputeId: null,
          details: {
            anchorTransactionIds: list.map((r) => r.anchor_transaction_id),
          },
        });
      }
    }

    // Persist breaks for the operator view (ageing + assignment).
    if (breaks.length > 0) {
      const { error: upsertError } = await this.client
        .from("anchor_reconciliation_breaks")
        .upsert(
          breaks.map((b) => ({
            break_key: b.breakKey,
            category: b.category,
            obligation_id: b.obligationId ?? null,
            anchor_transaction_id: b.anchorTransactionId ?? null,
            stellar_transaction_hash: b.stellarTransactionHash ?? null,
            ledger_amount_stroops: b.ledgerAmountStroops ?? null,
            onchain_amount_stroops: b.onchainAmountStroops ?? null,
            anchor_amount_minor: b.anchorAmountMinor ?? null,
            first_seen_at: b.firstSeenAt,
            age_hours: b.ageHours,
            sla_breached: b.slaBreached,
            assigned_to: b.assignedTo ?? null,
            dispute_id: b.disputeId ?? null,
            details: b.details,
            run_id: runId,
          })),
          { onConflict: "break_key" },
        );

      if (upsertError) {
        logWarn("Failed to persist reconciliation breaks", {
          error: upsertError.message,
        });
      }
    }

    // Link breaks to the CHW dispute workflow automatically.
    if (options.linkDisputes !== false) {
      for (const b of breaks) {
        if (!b.obligationId) continue;
        try {
          const disputeId = await openDisputeForBreak(this.client, {
            obligationId: b.obligationId,
            breakKey: b.breakKey,
            category: b.category,
            details: b.details,
          });
          b.disputeId = disputeId;
        } catch (error) {
          logWarn("Failed to open dispute for reconciliation break", {
            breakKey: b.breakKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const slaBreached = breaks.filter((b) => b.slaBreached);

    // Alert payouts on-call for SLA-breached breaks.
    if (options.alertOnSlaBreach !== false && slaBreached.length > 0) {
      try {
        await alertPayoutsOnCall({
          runId,
          breached: slaBreached.map((b) => ({
            breakKey: b.breakKey,
            category: b.category,
            ageHours: b.ageHours,
            obligationId: b.obligationId ?? null,
            anchorTransactionId: b.anchorTransactionId ?? null,
          })),
        });
      } catch (error) {
        logWarn("Failed to alert payouts on-call", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const counts: Record<ThreeWayBreakCategory, number> = {
      onchain_without_anchor_record: 0,
      anchor_pending_beyond_sla: 0,
      amount_mismatch_beyond_fx_tolerance: 0,
      refunded: 0,
      duplicate: 0,
    };
    for (const b of breaks) counts[b.category] += 1;

    const finishedAt = new Date().toISOString();

    // Include reconciliation output in signed funder reports.
    let signedReport: string | null = null;
    try {
      signedReport = await signFunderReport({
        runId,
        startedAt,
        finishedAt,
        counts,
        slaBreachedCount: slaBreached.length,
        breaks: breaks.map((b) => ({
          breakKey: b.breakKey,
          category: b.category,
          obligationId: b.obligationId ?? null,
          anchorTransactionId: b.anchorTransactionId ?? null,
          stellarTransactionHash: b.stellarTransactionHash ?? null,
          ageHours: b.ageHours,
          slaBreached: b.slaBreached,
        })),
      });
    } catch (error) {
      logWarn("Failed to sign funder report", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    logInfo("Three-way reconciliation pass complete", {
      runId,
      breakCount: breaks.length,
      counts,
      slaBreachedCount: slaBreached.length,
    });

    return {
      runId,
      startedAt,
      finishedAt,
      breaks,
      counts,
      slaBreachedCount: slaBreached.length,
      signedReport,
    };
  }

  /**
   * Daily leased reconciliation job (issue #1062). Acquires a lease row so
   * only one worker runs the pass per day, refreshes anchor statuses, then
   * runs three-way reconciliation. Returns null when the lease is held by
   * another worker.
   */
  async runDailyLeasedReconciliation(
    options: ThreeWayReconciliationOptions & {
      leaseOwner: string;
      leaseTtlSeconds?: number;
    },
  ): Promise<ThreeWayReconciliationResult | null> {
    const leaseTtlSeconds = options.leaseTtlSeconds ?? 3600;
    const now = options.now ?? new Date();
    const leaseKey = "three_way_reconciliation";

    const { data: lease, error: leaseError } = await this.client
      .from("reconciliation_leases")
      .select("owner, expires_at")
      .eq("lease_key", leaseKey)
      .maybeSingle();

    if (leaseError) {
      throw new Error(`fetch reconciliation lease: ${leaseError.message}`);
    }

    if (
      lease &&
      lease.owner !== options.leaseOwner &&
      new Date(lease.expires_at).getTime() > now.getTime()
    ) {
      logInfo("Reconciliation lease held by another worker", {
        owner: lease.owner,
        expiresAt: lease.expires_at,
      });
      return null;
    }

    const expiresAt = new Date(
      now.getTime() + leaseTtlSeconds * 1000,
    ).toISOString();

    const { error: acquireError } = await this.client
      .from("reconciliation_leases")
      .upsert(
        {
          lease_key: leaseKey,
          owner: options.leaseOwner,
          expires_at: expiresAt,
          acquired_at: now.toISOString(),
        },
        { onConflict: "lease_key" },
      );

    if (acquireError) {
      throw new Error(`acquire reconciliation lease: ${acquireError.message}`);
    }

    // Refresh anchor statuses for transactions we know about.
    const { data: pendingAnchors } = await this.client
      .from("anchor_transactions")
      .select("anchor_id, anchor_transaction_id")
      .in("status", ["pending", "incomplete"]);

    const byAnchor = new Map<string, string[]>();
    for (const row of pendingAnchors || []) {
      const list = byAnchor.get(row.anchor_id) ?? [];
      list.push(row.anchor_transaction_id);
      byAnchor.set(row.anchor_id, list);
    }
    for (const [anchorId, ids] of byAnchor.entries()) {
      await this.refreshAnchorTransactions(anchorId, ids);
    }

    return this.reconcileThreeWay(options);
  }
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