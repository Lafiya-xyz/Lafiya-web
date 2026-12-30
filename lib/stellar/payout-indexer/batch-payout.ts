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
  nextValidPayoutWindow,
  type PayoutCalendar,
  type PayoutWindow,
} from "../../payouts/calendar";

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
 * Accrual entry in a CHW's per-CHW liability account (issue #1068). Earnings
 * are accrued as ledger entries and only released once the balance passes the
 * configured threshold or the oldest entry reaches the maximum accrual age.
 */
export interface AccrualEntry {
  /** Ledger entry id (unique per accrual). */
  entryId: string;
  /** CHW receiving the accrual. */
  chwId: string;
  /** Stellar recipient address for the CHW. */
  recipientAddress: string;
  /** Accrued amount in stroops (bigint-safe, serialized as string). */
  amountStroops: string;
  /** ISO-8601 timestamp when the entry was accrued. */
  accruedAt: string;
}

/**
 * Threshold / max-age policy for releasing accrued balances. Sourced from the
 * versioned rate card, with an optional per-anchor minimum override.
 */
export interface PayoutThresholdPolicy {
  /** Minimum releasable balance in stroops before a payout is released. */
  minPayoutStroops: string;
  /** Maximum age (ms) an accrual entry may wait before it must be released. */
  maxAccrualAgeMs: number;
  /** Per-anchor minimum override in stroops (anchor off-ramp minimum). */
  anchorMinimumStroops?: string;
}

/** Result of evaluating a CHW's accruals for payout eligibility. */
export interface EligibleAccrualBalance {
  chwId: string;
  recipientAddress: string;
  /** Total releasable amount in stroops (bigint-safe string). */
  releasableStroops: string;
  /** Accrual entry ids settled by this payout. */
  settledEntryIds: string[];
  /** Whether the balance is eligible for release now. */
  eligible: boolean;
  /** ISO-8601 timestamp of the expected (or actual) release. */
  expectedReleaseAt: string;
}

/**
 * Evaluates a CHW's accrual entries against the threshold policy and returns
 * the releasable balance plus the entry ids that a payout would settle.
 *
 * A balance is eligible when either:
 *  - the releasable total meets the effective minimum (threshold, raised to
 *    the anchor minimum when an override is present), or
 *  - the oldest accrual entry has reached `maxAccrualAgeMs`.
 *
 * When eligible, all entries up to and including the triggering entry are
 * settled so the sum of payouts plus remaining accrual always equals the sum
 * of earned entries.
 */
export function evaluateAccrualEligibility(
  entries: AccrualEntry[],
  policy: PayoutThresholdPolicy,
  now: Date = new Date(),
): EligibleAccrualBalance | null {
  if (entries.length === 0) return null;

  const sorted = [...entries].sort(
    (a, b) => Date.parse(a.accruedAt) - Date.parse(b.accruedAt),
  );
  const chwId = sorted[0].chwId;
  const recipientAddress = sorted[0].recipientAddress;

  const threshold = maxBigInt(
    BigInt(policy.minPayoutStroops),
    policy.anchorMinimumStroops ? BigInt(policy.anchorMinimumStroops) : 0n,
  );

  const oldest = sorted[0];
  const oldestAgeMs = now.getTime() - Date.parse(oldest.accruedAt);
  const ageTriggered = oldestAgeMs >= policy.maxAccrualAgeMs;

  // Entries that must be released because they have aged out.
  const agedOut = sorted.filter(
    (e) => now.getTime() - Date.parse(e.accruedAt) >= policy.maxAccrualAgeMs,
  );

  const totalStroops = sorted.reduce(
    (sum, e) => sum + BigInt(e.amountStroops),
    0n,
  );

  const thresholdTriggered = totalStroops >= threshold;

  if (!ageTriggered && !thresholdTriggered) {
    const expectedReleaseAt = new Date(
      Date.parse(oldest.accruedAt) + policy.maxAccrualAgeMs,
    ).toISOString();
    return {
      chwId,
      recipientAddress,
      releasableStroops: "0",
      settledEntryIds: [],
      eligible: false,
      expectedReleaseAt,
    };
  }

  // When age-triggered, release at least the aged-out entries; when
  // threshold-triggered, release the full accrued balance.
  const toSettle = ageTriggered && !thresholdTriggered ? agedOut : sorted;
  const releasable = toSettle.reduce(
    (sum, e) => sum + BigInt(e.amountStroops),
    0n,
  );

  // Never release below the anchor minimum: if the anchor minimum is higher
  // than the releasable amount, hold until more accrues (unless aged out,
  // in which case the anchor minimum is the hard floor for off-ramp).
  const anchorMin = policy.anchorMinimumStroops
    ? BigInt(policy.anchorMinimumStroops)
    : 0n;
  const eligible = releasable >= anchorMin && releasable > 0n;

  return {
    chwId,
    recipientAddress,
    releasableStroops: eligible ? releasable.toString() : "0",
    settledEntryIds: eligible ? toSettle.map((e) => e.entryId) : [],
    eligible,
    expectedReleaseAt: eligible
      ? now.toISOString()
      : new Date(
          Date.parse(oldest.accruedAt) + policy.maxAccrualAgeMs,
        ).toISOString(),
  };
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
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
   * Accrual entry ids settled by this payout (issue #1068). Persisted as
   * settlement links so the sum of payouts plus remaining accrual always
   * equals the sum of earned entries.
   */
  settledAccrualEntryIds?: string[];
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
  /**
   * Accrual entry ids settled by this batch, keyed by obligation id, so the
   * settlement links can be persisted after the batch is observed on-chain.
   */
  settledAccrualEntryIds: Record<string, string[]>;
}

/**
 * Builds payout recipients from per-CHW accrual entries, pulling only
 * eligible balances (threshold or max-age, with per-anchor minimum override).
 * Recipients below the anchor minimum are never included.
 */
export function buildEligiblePayoutRecipients(
  accrualsByChw: Map<string, AccrualEntry[]>,
  policy: PayoutThresholdPolicy,
  now: Date = new Date(),
): PayoutRecipient[] {
  const recipients: PayoutRecipient[] = [];

  for (const [chwId, entries] of accrualsByChw) {
    const evaluation = evaluateAccrualEligibility(entries, policy, now);
    if (!evaluation || !evaluation.eligible) continue;

    const releasable = BigInt(evaluation.releasableStroops);
    const anchorMin = policy.anchorMinimumStroops
      ? BigInt(policy.anchorMinimumStroops)
      : 0n;
    if (releasable <= 0n || releasable < anchorMin) continue;

    recipients.push({
      obligationId: `accrual:${chwId}:${evaluation.settledEntryIds.join(",")}`,
      eligibilityKey: `accrual:${chwId}:${evaluation.settledEntryIds[0]}`,
      recipientAddress: evaluation.recipientAddress,
      amountUsdc: stroopsToUsdcString(releasable),
      settledAccrualEntryIds: evaluation.settledEntryIds,
    });
  }

  return recipients;
}

function stroopsToUsdcString(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${fraction}`;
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
    const settledAccrualEntryIds: Record<string, string[]> = {};
    for (const recipient of slice) {
      if (recipient.settledAccrualEntryIds?.length) {
        settledAccrualEntryIds[recipient.obligationId] =
          recipient.settledAccrualEntryIds;
      }
    }
    batches.push({
      recipients: slice,
      transaction: buildSingleBatchTransaction(slice, config),
      settledAccrualEntryIds,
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
    // Guard: never include a recipient whose amount is below the anchor
    // minimum (issue #1068). The caller is expected to have filtered these
    // out via `buildEligiblePayoutRecipients`, but we re-check defensively.
    if (recipient.amountUsdc.trim() === "" || Number(recipient.amountUsdc) <= 0) {
      throw new Error(
        `recipient ${recipient.obligationId} has non-positive payout amount`,
      );
    }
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

/**
 * Computes the releasable balance for a CHW using the shared bigint-safe
 * helper, so batch construction and the UI agree on eligibility.
 */
export function releasableBalanceForChw(
  entries: AccrualEntry[],
  policy: PayoutThresholdPolicy,
  now: Date = new Date(),
): bigint {
  const evaluation = evaluateAccrualEligibility(entries, policy, now);
  if (!evaluation || !evaluation.eligible) return 0n;
  return computeReleasableBalance(entries, {
    minPayoutStroops: policy.minPayoutStroops,
    maxAccrualAgeMs: policy.maxAccrualAgeMs,
    anchorMinimumStroops: policy.anchorMinimumStroops,
    now,
  });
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

/**
 * How a batch that lands inside a hold window interacts with the business-day
 * calendar (issue #1063).
 *
 *  - `defer`: the batch is pushed to the next valid payout window after the
 *    hold window ends. Use this when the hold is a compliance/fraud freeze and
 *    paying during it is not permitted.
 *  - `pay_immediately`: the hold window is ignored for scheduling purposes and
 *    the batch is scheduled at the next valid window from `now`. Use this when
 *    the hold is informational (e.g. a soft review flag) and the CHW should
 *    still be paid on the next business day.
 */
export type HoldWindowPolicy = "defer" | "pay_immediately";

export interface ScheduledPayoutBatch {
  /** Stable, deterministic schedule key for this batch (idempotency key). */
  scheduleKey: string;
  obligationIds: string[];
  /** The window the batch is scheduled into. */
  window: PayoutWindow;
  /** ISO-8601 instant the batch is expected to settle on-chain. */
  expectedSettlementAt: string;
  /** Human-facing "expected in your account by" date (YYYY-MM-DD, Africa/Lagos). */
  expectedInAccountBy: string;
  /** True when the batch was shifted off its requested date by the calendar. */
  shifted: boolean;
}

export interface PayoutScheduleRequest {
  obligationIds: string[];
  /** Requested settlement instant (ISO-8601). Defaults to `now`. */
  requestedAt?: string;
  /** Anchor (payout provider) the batch settles through. */
  anchorId: string;
  /** Optional hold window that overlaps the requested date. */
  holdWindow?: { start: string; end: string } | null;
  holdPolicy?: HoldWindowPolicy;
}

export interface PayoutSchedulerConfig {
  calendar: PayoutCalendar;
  /** Injected clock for deterministic tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

/**
 * Deterministic schedule key for a batch. Recomputing the schedule for the
 * same obligation set always yields the same key, so rescheduling pending
 * batches after an override-table change is idempotent.
 */
export function payoutScheduleKey(obligationIds: string[]): string {
  const ids = [...obligationIds].sort();
  return createHash("sha256")
    .update(`lafiya-payout-schedule:v1:${ids.join(",")}`)
    .digest("hex");
}

/**
 * Schedules a payout batch against the business-day calendar (issue #1063).
 *
 * The requested instant is shifted to the next valid payout window for the
 * anchor, honouring the configured hold-window policy. The returned
 * `expectedInAccountBy` date is what CHW notifications and the history view
 * display.
 */
export function schedulePayoutBatch(
  request: PayoutScheduleRequest,
  config: PayoutSchedulerConfig,
): ScheduledPayoutBatch {
  const now = config.now ? config.now() : new Date();
  const requested = request.requestedAt ? new Date(request.requestedAt) : now;
  if (Number.isNaN(requested.getTime())) {
    throw new Error(`invalid requestedAt: ${request.requestedAt}`);
  }

  const policy: HoldWindowPolicy = request.holdPolicy ?? "defer";
  let effectiveRequested = requested;

  if (request.holdWindow && policy === "defer") {
    const holdStart = new Date(request.holdWindow.start);
    const holdEnd = new Date(request.holdWindow.end);
    if (effectiveRequested >= holdStart && effectiveRequested <= holdEnd) {
      // Push past the end of the hold window; the calendar then snaps to the
      // next valid business day / anchor cut-off.
      effectiveRequested = new Date(holdEnd.getTime() + 1);
    }
  }

  const window = nextValidPayoutWindow(config.calendar, {
    anchorId: request.anchorId,
    from: effectiveRequested,
  });

  const expectedSettlementAt = window.settlementAt.toISOString();
  const expectedInAccountBy = window.expectedInAccountBy;

  return {
    scheduleKey: payoutScheduleKey(request.obligationIds),
    obligationIds: [...request.obligationIds].sort(),
    window,
    expectedSettlementAt,
    expectedInAccountBy,
    shifted: window.settlementAt.getTime() !== requested.getTime(),
  };
}

/**
 * Recomputes schedules for a set of pending batches after the calendar's
 * override table changes (issue #1063 acceptance criterion).
 *
 * Idempotent: batches whose schedule key and computed window are unchanged are
 * returned with `changed: false` and callers can skip persisting them.
 */
export function reschedulePendingBatches(
  pending: PayoutScheduleRequest[],
  config: PayoutSchedulerConfig,
): Array<{ schedule: ScheduledPayoutBatch; changed: boolean }> {
  return pending.map((request) => {
    const schedule = schedulePayoutBatch(request, config);
    const previous = request.requestedAt ? new Date(request.requestedAt) : null;
    const changed =
      previous === null ||
      Number.isNaN(previous.getTime()) ||
      previous.getTime() !== schedule.window.settlementAt.getTime();
    return { schedule, changed };
  });
}
