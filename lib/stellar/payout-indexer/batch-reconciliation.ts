/**
 * Multi-recipient batch payout reconciliation (issue #1158).
 *
 * A batch payout transaction carries up to MAX_BATCH_RECIPIENTS payment
 * operations and a memo that identifies the stored batch manifest. This module
 * matches an observed transaction against that manifest by memo, verifies the
 * per-operation recipient, asset and amount, records the match method, and
 * reports typed mismatches and duplicate payments instead of marking them
 * settled.
 */

/** Maximum number of recipients a single batch transaction may pay. */
export const MAX_BATCH_RECIPIENTS = 100;

/** How a payout was matched to its obligation. */
export type MatchMethod = "memo_batch" | "transaction_hash";

/** One expected payment operation inside a batch manifest. */
export type BatchManifestEntry = {
  /** Zero-based operation index within the transaction. */
  operationIndex: number;
  obligationId: string;
  recipient: string;
  asset: string;
  /** Decimal string, exact (no float rounding). */
  amount: string;
};

/** Stored manifest for a submitted batch transaction. */
export type BatchManifest = {
  batchId: string;
  /** Memo reference carried in the transaction memo. */
  memo: string;
  transactionHash: string;
  entries: BatchManifestEntry[];
};

/** One observed payment operation from the chain. */
export type ObservedOperation = {
  operationIndex: number;
  recipient: string;
  asset: string;
  amount: string;
};

/** Observed transaction to reconcile. */
export type ObservedTransaction = {
  transactionHash: string;
  memo?: string;
  operations: ObservedOperation[];
};

export type MismatchField = "recipient" | "asset" | "amount" | "operation_index";

export type ReconciliationMismatch = {
  kind: "mismatch";
  obligationId: string;
  transactionHash: string;
  matchMethod: MatchMethod;
  field: MismatchField;
  expected: string;
  actual: string;
};

export type ReconciliationDuplicate = {
  kind: "duplicate";
  obligationId: string;
  transactionHash: string;
  matchMethod: MatchMethod;
  previousTransactionHash: string;
};

export type ReconciliationMatch = {
  kind: "matched";
  obligationId: string;
  transactionHash: string;
  matchMethod: MatchMethod;
  operationIndex: number;
};

export type ReconciliationResult =
  | ReconciliationMatch
  | ReconciliationMismatch
  | ReconciliationDuplicate;

/** Tracks which transaction already settled an obligation. */
export type SettledLedger = Map<string, string>;

function normalizeAmount(value: string): string {
  // Compare amounts as exact decimal strings, trimming trailing zeros.
  const trimmed = value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  const [whole, frac = ""] = trimmed.split(".");
  const strippedFrac = frac.replace(/0+$/, "");
  const normalizedWhole = whole.replace(/^(-?)0+(?=\d)/, "$1");
  return strippedFrac.length > 0 ? `${normalizedWhole}.${strippedFrac}` : normalizedWhole;
}

function findManifestByMemo(
  manifests: readonly BatchManifest[],
  memo: string | undefined,
): BatchManifest | undefined {
  if (!memo) return undefined;
  return manifests.find((m) => m.memo === memo);
}

function findManifestByHash(
  manifests: readonly BatchManifest[],
  transactionHash: string,
): BatchManifest | undefined {
  return manifests.find((m) => m.transactionHash === transactionHash);
}

/**
 * Reconciles one observed transaction against stored batch manifests.
 *
 * Matching order: memo first (multi-recipient batches), then transaction-hash
 * fallback for single-recipient payouts. Every entry produces exactly one
 * result so callers can persist matches, mismatches and duplicates.
 */
export function reconcileTransaction(
  observed: ObservedTransaction,
  manifests: readonly BatchManifest[],
  settled: SettledLedger,
): ReconciliationResult[] {
  const byMemo = findManifestByMemo(manifests, observed.memo);
  const manifest = byMemo ?? findManifestByHash(manifests, observed.transactionHash);
  if (!manifest) return [];

  const matchMethod: MatchMethod = byMemo ? "memo_batch" : "transaction_hash";
  const results: ReconciliationResult[] = [];

  for (const entry of manifest.entries) {
    const actual = observed.operations.find(
      (op) => op.operationIndex === entry.operationIndex,
    );

    if (!actual) {
      results.push({
        kind: "mismatch",
        obligationId: entry.obligationId,
        transactionHash: observed.transactionHash,
        matchMethod,
        field: "operation_index",
        expected: String(entry.operationIndex),
        actual: "missing",
      });
      continue;
    }

    const fieldMismatch = verifyEntry(entry, actual);
    if (fieldMismatch) {
      results.push({
        kind: "mismatch",
        obligationId: entry.obligationId,
        transactionHash: observed.transactionHash,
        matchMethod,
        ...fieldMismatch,
      });
      continue;
    }

    const previous = settled.get(entry.obligationId);
    if (previous && previous !== observed.transactionHash) {
      results.push({
        kind: "duplicate",
        obligationId: entry.obligationId,
        transactionHash: observed.transactionHash,
        matchMethod,
        previousTransactionHash: previous,
      });
      continue;
    }

    settled.set(entry.obligationId, observed.transactionHash);
    results.push({
      kind: "matched",
      obligationId: entry.obligationId,
      transactionHash: observed.transactionHash,
      matchMethod,
      operationIndex: entry.operationIndex,
    });
  }

  return results;
}

function verifyEntry(
  entry: BatchManifestEntry,
  actual: ObservedOperation,
): { field: MismatchField; expected: string; actual: string } | null {
  if (entry.recipient !== actual.recipient) {
    return { field: "recipient", expected: entry.recipient, actual: actual.recipient };
  }
  if (entry.asset !== actual.asset) {
    return { field: "asset", expected: entry.asset, actual: actual.asset };
  }
  if (normalizeAmount(entry.amount) !== normalizeAmount(actual.amount)) {
    return { field: "amount", expected: entry.amount, actual: actual.amount };
  }
  return null;
}

/** Keyset-pagination cursor over obligations ordered by (paid_at, id). */
export type ObligationCursor = { paidAt: string; id: string };

export type ObligationPage = {
  rows: BatchManifestEntry[];
  nextCursor: ObligationCursor | null;
};

/**
 * Reads obligations in bounded pages using keyset pagination so reconciling
 * 100,000 obligations never loads the full table and never loses rows at the
 * API row limit.
 */
export async function* iterateObligations(
  fetchPage: (
    cursor: ObligationCursor | null,
    limit: number,
  ) => Promise<ObligationPage>,
  pageSize = 500,
): AsyncGenerator<BatchManifestEntry> {
  let cursor: ObligationCursor | null = null;
  for (;;) {
    const page = await fetchPage(cursor, pageSize);
    for (const row of page.rows) yield row;
    if (!page.nextCursor || page.rows.length === 0) return;
    cursor = page.nextCursor;
  }
}
