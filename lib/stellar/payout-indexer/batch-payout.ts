/**
 * Batch CHW payout builder and submitter.
 *
 * Implements issue: "Pay up to 100 CHWs per transaction using multiple
 * payment operations, and recover correctly when the transaction fails
 * atomically, for example by bisecting to isolate the failing recipient."
 *
 * Design notes (see docs/chw-batch-payouts.md for the full writeup):
 *  - Each Stellar transaction bundles up to `maxOperationsPerTransaction`
 *    (default 100, configurable) `payment` operations, one per obligation.
 *  - Every operation carries a memo derived from the obligation's
 *    `eligibility_key` so it can be tied back to a single `payout_obligations`
 *    row (the "idempotency key"). The indexer already treats
 *    `apply_chw_payout` as idempotent on that key, so re-submitting a batch
 *    that partially succeeded is safe.
 *  - On a Horizon `tx_failed` response with per-operation `op_*` codes, the
 *    batch is bisected: the recipient set is split in half and each half is
 *    resubmitted as its own transaction. Any recipient that still fails when
 *    alone in a batch is quarantined via `protocol_quarantine` (reason code
 *    `payout_operation_failed`) instead of being retried forever.
 *  - Settlement is never inferred from the submission response alone --
 *    callers must still rely on `PayoutIndexer` / `HorizonPayoutSource`
 *    (see indexer.ts, sources.ts) to observe the payment on-chain before
 *    marking an obligation `settled`. This module only decides *what* to
 *    submit and *how to recover* from a bad recipient; it does not mutate
 *    `payout_obligations.status` directly.
 *  - Sequence numbers: this module submits batches serially against a single
 *    source account by default (documented tradeoff -- see
 *    docs/chw-batch-payouts.md#sequence-numbers). A `channelAccounts` option
 *    is accepted so callers with SEP-0010-style channel account pools can
 *    parallelize submission; when omitted, submission is serial and each
 *    batch waits for the previous one's sequence number to be consumed.
 */

import { createHash } from "node:crypto";

import {
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
  type Account,
  type Horizon,
  type Transaction,
} from "@stellar/stellar-sdk";

import {
  classifySubmissionResult,
  type SubmissionAction,
  type SubmissionClassification,
} from "../submission-classification";

export const DEFAULT_MAX_OPERATIONS_PER_TRANSACTION = 100;
export const MAX_ALLOWED_OPERATIONS_PER_TRANSACTION = 100;

/**
 * Version of the payout memo scheme (issue #900). Bumping this changes every
 * derived memo, so reconciliation must keep decoding older versions.
 */
export const PAYOUT_MEMO_VERSION = 1;

/**
 * Deterministic payout reference for a batch: `sha256("lafiya-payout:v1:" +
 * sorted obligation ids)`. Used as the transaction `Memo.hash`, so a submitted
 * transaction can always be traced back to the exact obligation set it covers
 * -- including retried and fee-bumped transactions, which inherit the inner
 * transaction's memo.
 */
export function payoutBatchReference(obligationIds: string[]): string {
  const ids = [...obligationIds].sort();
  return createHash("sha256")
    .update(`lafiya-payout:v${PAYOUT_MEMO_VERSION}:${ids.join(",")}`)
    .digest("hex");
}

/** 32-byte digest of `payoutBatchReference`, ready for `Memo.hash`. */
export function payoutBatchMemo(obligationIds: string[]): Buffer {
  return Buffer.from(payoutBatchReference(obligationIds), "hex");
}

export interface PayoutRecipient {
  /** payout_obligations.id */
  obligationId: string;
  /** payout_obligations.eligibility_key -- doubles as the idempotency key */
  eligibilityKey: string;
  recipientAddress: string;
  amountUsdc: string;
  /**
   * Optional CHW payout asset preference (issue #899). When set, the payout is
   * submitted as a slippage-bounded `pathPaymentStrictReceive`; when no path
   * fits the cap it falls back to a plain USDC payment.
   */
  assetPreference?: PayoutAssetPreference | null;
  /** Pre-fetched Horizon strict-receive quotes for `assetPreference`, best first. */
  pathQuotes?: PathQuote[];
}

export interface BatchPayoutConfig {
  maxOperationsPerTransaction?: number;
  usdcAsset: Asset;
  sourceAccount: Account;
  sourceKeypair: Keypair;
  networkPassphrase: string;
  /** Optional channel account keypairs for parallel submission. */
  channelAccounts?: Keypair[];
}

export interface BuiltBatch {
  recipients: PayoutRecipient[];
  transaction: Transaction;
}

/** Builds one or more transactions covering `recipients`, respecting the configured batch size. */
export function buildPayoutBatches(
  recipients: PayoutRecipient[],
  config: BatchPayoutConfig,
): BuiltBatch[] {
  const batchSize = clampBatchSize(config.maxOperationsPerTransaction);
  const batches: BuiltBatch[] = [];

  for (let i = 0; i < recipients.length; i += batchSize) {
    const slice = recipients.slice(i, i + batchSize);
    batches.push({
      recipients: slice,
      transaction: buildSingleBatchTransaction(slice, config),
    });
  }

  return batches;
}

function clampBatchSize(requested: number | undefined): number {
  const size = requested ?? DEFAULT_MAX_OPERATIONS_PER_TRANSACTION;
  if (size < 1) return 1;
  if (size > MAX_ALLOWED_OPERATIONS_PER_TRANSACTION) {
    return MAX_ALLOWED_OPERATIONS_PER_TRANSACTION;
  }
  return size;
}

function buildSingleBatchTransaction(
  recipients: PayoutRecipient[],
  config: BatchPayoutConfig,
): Transaction {
  if (recipients.length === 0) {
    throw new Error("cannot build a payout batch with zero recipients");
  }
  if (recipients.length > MAX_ALLOWED_OPERATIONS_PER_TRANSACTION) {
    throw new Error(
      `batch of ${recipients.length} exceeds max ${MAX_ALLOWED_OPERATIONS_PER_TRANSACTION} operations`,
    );
  }

  const builder = new TransactionBuilder(config.sourceAccount, {
    fee: String(Number(BASE_FEE) * recipients.length),
    networkPassphrase: config.networkPassphrase,
  }).setTimeout(180);

  for (const recipient of recipients) {
    const plan = planPathPayment({
      amountUsdc: recipient.amountUsdc,
      usdcAsset: config.usdcAsset,
      preference: recipient.assetPreference,
      quotes: recipient.pathQuotes ?? [],
    });
    builder.addOperation(
      buildPayoutOperation(plan, recipient.recipientAddress, config.usdcAsset),
    );
  }

  // Memo carries the batch's obligation ids joined so submission logs and
  // manual audits can tie the tx back to obligations even before the
  // indexer observes individual payment operations. Full traceability for
  // an individual operation still comes from ordering: operation N in the
  // transaction corresponds to recipients[N] in eligibilityKey order.
  // The memo is a deterministic payout reference (issue #900): reconciliation
  // matches on it first, then falls back to the transaction hash.
  const batchDigest = obligationBatchDigest(recipients);
  const tx = builder.addMemo(Memo.hash(batchDigest)).build();
  tx.sign(config.sourceKeypair);
  return tx;
}

/** 32-byte digest binding this batch to its exact set of obligation ids, used as the Memo.hash. */
function obligationBatchDigest(recipients: PayoutRecipient[]): Buffer {
  return payoutBatchMemo(recipients.map((r) => r.obligationId));
}

export type OperationFailureCode = string;

export interface SubmissionFailure {
  recipients: PayoutRecipient[];
  operationCodes: OperationFailureCode[];
}

export interface BisectionResult {
  /** Recipients whose payment ultimately could not be isolated to succeed and must be reviewed manually. */
  quarantined: Array<{ recipient: PayoutRecipient; reasonCode: string }>;
  /** Recipients that were retried alone and are safe to resubmit. */
  retryable: PayoutRecipient[];
}

/**
 * Bisects a failed batch to find the bad recipient(s).
 *
 * `submit` is injected so this function stays pure/testable: given a list of
 * recipients it should attempt on-chain submission and return either `{ ok:
 * true }` or `{ ok: false, operationCodes }` mirroring Horizon's tx_failed
 * per-operation result codes. A batch of size 1 that still fails is
 * quarantined with the failing op code as the reason.
 */
export async function bisectAndRetry(
  recipients: PayoutRecipient[],
  submit: (
    batch: PayoutRecipient[],
  ) => Promise<{ ok: true } | { ok: false; operationCodes: string[] }>,
  quarantine: (recipient: PayoutRecipient, reasonCode: string) => Promise<void>,
): Promise<BisectionResult> {
  const quarantined: BisectionResult["quarantined"] = [];
  const retryable: PayoutRecipient[] = [];

  async function attempt(batch: PayoutRecipient[]): Promise<void> {
    if (batch.length === 0) return;

    const result = await submit(batch);
    if (result.ok) {
      retryable.push(...batch);
      return;
    }

    if (batch.length === 1) {
      const reasonCode = result.operationCodes[0] ?? "payout_operation_failed";
      quarantined.push({ recipient: batch[0], reasonCode });
      await quarantine(batch[0], reasonCode);
      return;
    }

    const mid = Math.ceil(batch.length / 2);
    await attempt(batch.slice(0, mid));
    await attempt(batch.slice(mid));
  }

  await attempt(recipients);
  return { quarantined, retryable };
}

/** Shared retry budget used by every submission path (issue #1058). */
export interface SubmissionRetryBudget {
  /** Maximum number of attempts (including the first) per transaction. */
  maxAttempts: number;
  /** Maximum number of fee bumps allowed for a single transaction. */
  maxFeeBumps: number;
  /** Maximum number of sequence rebuilds allowed for a single transaction. */
  maxSequenceRebuilds: number;
}

export const DEFAULT_SUBMISSION_RETRY_BUDGET: SubmissionRetryBudget = {
  maxAttempts: 5,
  maxFeeBumps: 2,
  maxSequenceRebuilds: 3,
};

/** Emits one action-labelled metric per submission outcome (issue #1058). */
export type SubmissionMetricSink = (metric: {
  action: SubmissionAction;
  metricLabel: string;
  retryAfterMs?: number;
}) => void;

export interface SubmitBatchesOptions {
  /** Shared retry budget; defaults to `DEFAULT_SUBMISSION_RETRY_BUDGET`. */
  retryBudget?: SubmissionRetryBudget;
  /** Optional metric sink so dashboards can break down outcomes by action. */
  onMetric?: SubmissionMetricSink;
  /** Optional sleep injection for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional fee-bump hook; when omitted, fee bumps are treated as permanent failures. */
  bumpFee?: (recipients: PayoutRecipient[], tx: Transaction) => Promise<Transaction>;
  /** Optional Soroban footprint restore hook (re-simulate + restore). */
  restoreFootprint?: (recipients: PayoutRecipient[]) => Promise<Transaction>;
}

interface SubmitOutcome {
  ok: boolean;
  classification?: SubmissionClassification;
  tx?: Transaction;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serial submission across a set of built batches, bisecting on failure. One
 * retry cycle per bad recipient (acceptance criterion: a bad recipient never
 * blocks the rest for more than one retry cycle).
 *
 * Every `submitTransaction` result and simulation error is routed through
 * `classifySubmissionResult()` (issue #1058) and handled according to the
 * returned action together with the shared retry budget.
 */
export async function submitBatchesSerially(
  batches: BuiltBatch[],
  horizon: Horizon.Server,
  rebuildAndResign: (recipients: PayoutRecipient[]) => Promise<Transaction>,
  quarantine: (recipient: PayoutRecipient, reasonCode: string) => Promise<void>,
  options: SubmitBatchesOptions = {},
): Promise<{ submitted: PayoutRecipient[]; quarantined: BisectionResult["quarantined"] }> {
  const submitted: PayoutRecipient[] = [];
  const quarantinedAll: BisectionResult["quarantined"] = [];
  const budget = options.retryBudget ?? DEFAULT_SUBMISSION_RETRY_BUDGET;
  const sleep = options.sleep ?? defaultSleep;
  const emit = options.onMetric ?? (() => {});

  const submitWithPolicy = async (
    recipients: PayoutRecipient[],
    initialTx: Transaction,
  ): Promise<SubmitOutcome> => {
    let tx = initialTx;
    let attempts = 0;
    let feeBumps = 0;
    let sequenceRebuilds = 0;
    let lastSubmittedBytes: string | null = null;

    while (attempts < budget.maxAttempts) {
      attempts += 1;
      const bytes = tx.toXDR();
      // Never resubmit identical bytes after a sequence rebuild.
      if (lastSubmittedBytes !== null && bytes === lastSubmittedBytes) {
        tx = await rebuildAndResign(recipients);
        sequenceRebuilds += 1;
        if (sequenceRebuilds > budget.maxSequenceRebuilds) {
          emit({ action: "fail_permanent", metricLabel: "submission_fail_permanent" });
          return { ok: false };
        }
        continue;
      }
      lastSubmittedBytes = bytes;

      try {
        await horizon.submitTransaction(tx);
        emit({ action: "none", metricLabel: "submission_success" });
        return { ok: true, tx };
      } catch (err) {
        const classification = classifySubmissionResult(err);
        emit({
          action: classification.action,
          metricLabel: classification.metricLabel,
          retryAfterMs: classification.retryAfter,
        });

        switch (classification.action) {
          case "retry_same_tx": {
            if (attempts >= budget.maxAttempts) return { ok: false, classification };
            await sleep(classification.retryAfter);
            // Allow identical bytes to be retried for transient errors.
            lastSubmittedBytes = null;
            continue;
          }
          case "rebuild_sequence": {
            if (sequenceRebuilds >= budget.maxSequenceRebuilds) {
              return { ok: false, classification };
            }
            sequenceRebuilds += 1;
            tx = await rebuildAndResign(recipients);
            lastSubmittedBytes = null;
            continue;
          }
          case "bump_fee": {
            if (feeBumps >= budget.maxFeeBumps || !options.bumpFee) {
              return { ok: false, classification };
            }
            feeBumps += 1;
            tx = await options.bumpFee(recipients, tx);
            lastSubmittedBytes = null;
            continue;
          }
          case "restore_footprint": {
            if (!options.restoreFootprint) {
              return { ok: false, classification };
            }
            tx = await options.restoreFootprint(recipients);
            lastSubmittedBytes = null;
            continue;
          }
          case "fail_permanent":
          default: {
            return { ok: false, classification };
          }
        }
      }
    }

    return { ok: false };
  };

  for (const batch of batches) {
    const outcome = await submitWithPolicy(batch.recipients, batch.transaction);
    if (outcome.ok) {
      submitted.push(...batch.recipients);
      continue;
    }

    const result = await bisectAndRetry(
      batch.recipients,
      async (subset) => {
        const tx = await rebuildAndResign(subset);
        const subOutcome = await submitWithPolicy(subset, tx);
        if (subOutcome.ok) return { ok: true };
        return {
          ok: false,
          operationCodes: extractOperationCodes(subOutcome.classification),
        };
      },
      quarantine,
    );
    submitted.push(...result.retryable);
    quarantinedAll.push(...result.quarantined);
  }

  return { submitted, quarantined: quarantinedAll };
}

function extractOperationCodes(
  classificationOrErr: SubmissionClassification | unknown,
): string[] {
  if (
    classificationOrErr &&
    typeof classificationOrErr === "object" &&
    "operationCodes" in classificationOrErr &&
    Array.isArray((classificationOrErr as { operationCodes?: unknown }).operationCodes)
  ) {
    const codes = (classificationOrErr as { operationCodes: string[] }).operationCodes;
    return codes.length > 0 ? codes : ["unknown_error"];
  }
  const response = (classificationOrErr as {
    response?: { data?: { extras?: { result_codes?: { operations?: string[] } } } };
  })?.response;
  return response?.data?.extras?.result_codes?.operations ?? ["unknown_error"];
}
