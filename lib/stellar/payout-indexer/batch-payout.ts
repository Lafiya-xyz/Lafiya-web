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

export const DEFAULT_MAX_OPERATIONS_PER_TRANSACTION = 100;
export const MAX_ALLOWED_OPERATIONS_PER_TRANSACTION = 100;

/**
 * Default alert threshold for treasury liquidity forecasting (issue #1065):
 * fire an alert when the projected pool depletion falls within this many days.
 */
export const DEFAULT_DEPLETION_ALERT_DAYS = 14;

export interface DepletionAlertThresholds {
  /** Alert when projected depletion is within this many days (default 14). */
  depletionWithinDays?: number;
  /** Optional absolute floor: alert when projected balance drops below this (USDC). */
  minimumBalanceUsdc?: number;
}

export type DepletionAlertSeverity = "warning" | "critical";

export interface DepletionAlert {
  severity: DepletionAlertSeverity;
  /** Funder pool id, or "aggregate" for the public/aggregate pool. */
  poolId: string;
  /** Days until projected depletion, or null when not projected to deplete. */
  daysUntilDepletion: number | null;
  projectedBalanceUsdc: number;
  thresholdDays: number;
  message: string;
}

export interface LiquidityForecastInput {
  poolId: string;
  currentBalanceUsdc: number;
  /** Daily net outflow (outflow minus inflow) in USDC, ordered oldest -> newest. */
  dailyNetOutflowUsdc: number[];
  /** Optional seasonality multipliers (e.g. 7-day weekday factors), applied to the rolling rate. */
  seasonalityMultipliers?: number[];
}

export interface LiquidityForecast {
  poolId: string;
  currentBalanceUsdc: number;
  /** Rolling average daily net outflow used as the base rate. */
  rollingDailyOutflowUsdc: number;
  /** Seasonality-adjusted daily outflow projection. */
  projectedDailyOutflowUsdc: number;
  /** Days until the pool is projected to deplete, or null if inflow covers outflow. */
  daysUntilDepletion: number | null;
  /** Projected balance after `horizonDays` (default 30). */
  projectedBalanceUsdc: number;
  /** Confidence band (low/high) around the projected balance. */
  confidenceBandUsdc: { low: number; high: number };
}

/**
 * Simple, explainable liquidity forecast: rolling average daily net outflow
 * (optionally seasonality-adjusted) projected forward against the current
 * balance. Confidence band is derived from the standard deviation of the
 * historical daily net outflow series.
 */
export function forecastLiquidity(
  input: LiquidityForecastInput,
  horizonDays = 30,
): LiquidityForecast {
  const series = input.dailyNetOutflowUsdc.filter((v) => Number.isFinite(v));
  const window = series.slice(-30);
  const rolling =
    window.length > 0 ? window.reduce((a, b) => a + b, 0) / window.length : 0;

  const seasonality = input.seasonalityMultipliers?.length
    ? input.seasonalityMultipliers.reduce((a, b) => a + b, 0) /
      input.seasonalityMultipliers.length
    : 1;
  const projectedDaily = rolling * seasonality;

  const mean = rolling;
  const variance =
    window.length > 1
      ? window.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (window.length - 1)
      : 0;
  const stdDev = Math.sqrt(variance);

  const daysUntilDepletion =
    projectedDaily > 0
      ? Math.max(0, input.currentBalanceUsdc / projectedDaily)
      : null;

  const projectedBalanceUsdc =
    input.currentBalanceUsdc - projectedDaily * horizonDays;
  const bandWidth = stdDev * Math.sqrt(horizonDays);

  return {
    poolId: input.poolId,
    currentBalanceUsdc: input.currentBalanceUsdc,
    rollingDailyOutflowUsdc: rolling,
    projectedDailyOutflowUsdc: projectedDaily,
    daysUntilDepletion,
    projectedBalanceUsdc,
    confidenceBandUsdc: {
      low: projectedBalanceUsdc - bandWidth,
      high: projectedBalanceUsdc + bandWidth,
    },
  };
}

/**
 * Evaluates a forecast against alert thresholds and returns any alerts that
 * should be emitted to operators and funders.
 */
export function evaluateDepletionAlerts(
  forecast: LiquidityForecast,
  thresholds: DepletionAlertThresholds = {},
): DepletionAlert[] {
  const thresholdDays = thresholds.depletionWithinDays ?? DEFAULT_DEPLETION_ALERT_DAYS;
  const alerts: DepletionAlert[] = [];

  if (
    forecast.daysUntilDepletion !== null &&
    forecast.daysUntilDepletion <= thresholdDays
  ) {
    const severity: DepletionAlertSeverity =
      forecast.daysUntilDepletion <= Math.max(1, Math.floor(thresholdDays / 2))
        ? "critical"
        : "warning";
    alerts.push({
      severity,
      poolId: forecast.poolId,
      daysUntilDepletion: forecast.daysUntilDepletion,
      projectedBalanceUsdc: forecast.projectedBalanceUsdc,
      thresholdDays,
      message: `Pool ${forecast.poolId} projected to deplete in ${forecast.daysUntilDepletion.toFixed(
        1,
      )} days (threshold ${thresholdDays} days).`,
    });
  }

  if (
    thresholds.minimumBalanceUsdc !== undefined &&
    forecast.projectedBalanceUsdc < thresholds.minimumBalanceUsdc
  ) {
    alerts.push({
      severity: "warning",
      poolId: forecast.poolId,
      daysUntilDepletion: forecast.daysUntilDepletion,
      projectedBalanceUsdc: forecast.projectedBalanceUsdc,
      thresholdDays,
      message: `Pool ${forecast.poolId} projected balance ${forecast.projectedBalanceUsdc.toFixed(
        2,
      )} USDC below minimum ${thresholds.minimumBalanceUsdc} USDC.`,
    });
  }

  return alerts;
}

export interface DepletionAlertSink {
  operatorAlert?: (alert: DepletionAlert) => Promise<void> | void;
  funderAlert?: (alert: DepletionAlert) => Promise<void> | void;
}

/**
 * Runs forecasts for each pool, evaluates thresholds, and dispatches alerts to
 * operator and funder sinks. Returns all alerts emitted.
 */
export async function emitDepletionAlerts(
  forecasts: LiquidityForecast[],
  thresholds: DepletionAlertThresholds,
  sinks: DepletionAlertSink,
): Promise<DepletionAlert[]> {
  const emitted: DepletionAlert[] = [];
  for (const forecast of forecasts) {
    const alerts = evaluateDepletionAlerts(forecast, thresholds);
    for (const alert of alerts) {
      emitted.push(alert);
      await sinks.operatorAlert?.(alert);
      await sinks.funderAlert?.(alert);
    }
  }
  return emitted;
}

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

/** Serial submission across a set of built batches, bisecting on failure. One retry cycle per bad recipient (acceptance criterion: a bad recipient never blocks the rest for more than one retry cycle). */
export async function submitBatchesSerially(
  batches: BuiltBatch[],
  horizon: Horizon.Server,
  rebuildAndResign: (recipients: PayoutRecipient[]) => Promise<Transaction>,
  quarantine: (recipient: PayoutRecipient, reasonCode: string) => Promise<void>,
): Promise<{ submitted: PayoutRecipient[]; quarantined: BisectionResult["quarantined"] }> {
  const submitted: PayoutRecipient[] = [];
  const quarantinedAll: BisectionResult["quarantined"] = [];

  for (const batch of batches) {
    try {
      await horizon.submitTransaction(batch.transaction);
      submitted.push(...batch.recipients);
    } catch (err) {
      const operationCodes = extractOperationCodes(err);
      const result = await bisectAndRetry(
        batch.recipients,
        async (subset) => {
          try {
            const tx = await rebuildAndResign(subset);
            await horizon.submitTransaction(tx);
            return { ok: true };
          } catch (subErr) {
            return { ok: false, operationCodes: extractOperationCodes(subErr) };
          }
        },
        quarantine,
      );
      submitted.push(...result.retryable);
      quarantinedAll.push(...result.quarantined);
      void operationCodes; // top-level codes are informational only; per-subset codes drive quarantine reasons
    }
  }

  return { submitted, quarantined: quarantinedAll };
}

function extractOperationCodes(err: unknown): string[] {
  const response = (err as { response?: { data?: { extras?: { result_codes?: { operations?: string[] } } } } })
    ?.response;
  return response?.data?.extras?.result_codes?.operations ?? ["unknown_error"];
}
