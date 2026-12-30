/**
 * Funder sub-pools and the deterministic payout allocation engine (issue #907).
 *
 * A funder sub-pool is a restricted grant: a Stellar sponsor account plus
 * eligibility rules (regions, programmes, date range, max per CHW) and a
 * priority. Every payout obligation is routed to exactly one pool by
 * `allocatePayout`, which is a pure function of its inputs:
 *
 *  - candidate pools are those whose rules the payout satisfies (ineligible
 *    payouts are never charged to a restricted pool),
 *  - candidates are ordered by priority (ascending, lower wins), then by
 *    expiry (expiring funds first), then by pool id (ASCII) so ties are
 *    stable,
 *  - a pool is skipped when its remaining balance cannot cover the amount or
 *    when the CHW has already reached the pool's per-CHW cap,
 *  - the first pool that fits is charged; if none fits the payout is
 *    `unallocated` and must not be paid from a restricted pool.
 *
 * All amounts are stroops (1 USDC = 10^7 stroops) held as `bigint`, so
 * allocation and reconciliation are exact to the cent and never touch
 * floating point. Re-running the engine over the same inputs (in any order)
 * produces byte-identical output -- see `serializeAllocation`.
 */

export const STROOPS_PER_USDC = 10_000_000n;

/** Converts a fixed-decimal USDC string ("12.5000000") to stroops. */
export function usdcToStroops(amountUsdc: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,7}))?$/.exec(amountUsdc.trim());
  if (!match) {
    throw new Error(`invalid USDC amount: ${amountUsdc}`);
  }
  const [, sign, whole, frac = ""] = match;
  const fracPadded = (frac + "0000000").slice(0, 7);
  const stroops = BigInt(whole) * STROOPS_PER_USDC + BigInt(fracPadded);
  return sign === "-" ? -stroops : stroops;
}

/** Formats stroops as a fixed 7-decimal USDC string. */
export function stroopsToUsdc(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_USDC;
  const frac = (abs % STROOPS_PER_USDC).toString().padStart(7, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export interface FunderPoolRules {
  /** Allowed regions; `null` means any region. */
  regions: string[] | null;
  /** Allowed programme codes; `null` means any programme. */
  programmes: string[] | null;
  /** Inclusive UTC start of the funding window; `null` means unbounded. */
  startsAt: string | null;
  /** Inclusive UTC end of the funding window; `null` means unbounded. */
  endsAt: string | null;
  /** Maximum stroops a single CHW may receive from this pool; `null` = no cap. */
  maxPerChwStroops: bigint | null;
}

export interface FunderPool {
  id: string;
  funderName: string;
  /** Stellar sponsor account the pool pays from. */
  sponsorPool: string;
  /** Lower number = higher priority. */
  priority: number;
  /** ISO timestamp after which unspent funds are returned; `null` = never. */
  expiresAt: string | null;
  /** Total earmarked stroops. */
  fundedStroops: bigint;
  /** Stroops already charged to this pool (ledger sum). */
  spentStroops: bigint;
  rules: FunderPoolRules;
}

export interface PayoutRequest {
  obligationId: string;
  chwId: string;
  region: string | null;
  programme: string | null;
  /** ISO timestamp the payout is attributed to (obligation creation). */
  occurredAt: string;
  amountStroops: bigint;
}

export type AllocationReasonCode =
  | "allocated"
  | "no_eligible_pool"
  | "insufficient_pool_balance"
  | "per_chw_cap_reached";

export interface PoolEvaluation {
  poolId: string;
  eligible: boolean;
  /** Why the pool was not charged, when it was not. */
  reason: AllocationReasonCode | null;
  remainingStroops: bigint;
  chwSpentStroops: bigint;
}

export interface AllocationDecision {
  obligationId: string;
  amountStroops: bigint;
  /** Charged pool id, or `null` when nothing could be charged. */
  poolId: string | null;
  reason: AllocationReasonCode;
  /** Every candidate pool considered, in evaluation order (explainability). */
  evaluations: PoolEvaluation[];
}

export interface AllocationInput {
  pools: FunderPool[];
  payouts: PayoutRequest[];
  /** Stroops already charged per pool per CHW (from the pool ledger). */
  chwSpentByPool?: Record<string, Record<string, bigint>>;
}

export interface AllocationResult {
  decisions: AllocationDecision[];
  /** Post-allocation balances per pool id. */
  balances: Record<string, bigint>;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function withinWindow(pool: FunderPool, occurredAt: string): boolean {
  const at = Date.parse(occurredAt);
  if (Number.isNaN(at)) {
    throw new Error(`invalid occurredAt: ${occurredAt}`);
  }
  if (pool.rules.startsAt !== null && at < Date.parse(pool.rules.startsAt)) return false;
  if (pool.rules.endsAt !== null && at > Date.parse(pool.rules.endsAt)) return false;
  return true;
}

function matchesRules(pool: FunderPool, payout: PayoutRequest): boolean {
  const { regions, programmes } = pool.rules;
  if (regions !== null && (payout.region === null || !regions.includes(payout.region))) {
    return false;
  }
  if (programmes !== null && (payout.programme === null || !programmes.includes(payout.programme))) {
    return false;
  }
  return withinWindow(pool, payout.occurredAt);
}

/** Deterministic candidate ordering: priority, then expiry (soonest first), then id. */
function comparePools(a: FunderPool, b: FunderPool): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const aExpiry = a.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(a.expiresAt);
  const bExpiry = b.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(b.expiresAt);
  if (aExpiry !== bExpiry) return aExpiry < bExpiry ? -1 : 1;
  return compareStrings(a.id, b.id);
}

/**
 * Routes each payout to a pool. Payouts are processed in a canonical order
 * (occurredAt, then obligationId) so the result does not depend on input
 * order; decisions are returned in that same canonical order.
 */
export function allocatePayouts(input: AllocationInput): AllocationResult {
  const balances = new Map<string, bigint>();
  const chwSpent = new Map<string, Map<string, bigint>>();
  for (const pool of input.pools) {
    if (balances.has(pool.id)) {
      throw new Error(`duplicate pool id: ${pool.id}`);
    }
    balances.set(pool.id, pool.fundedStroops - pool.spentStroops);
    const perChw = new Map<string, bigint>();
    for (const [chwId, spent] of Object.entries(input.chwSpentByPool?.[pool.id] ?? {})) {
      perChw.set(chwId, spent);
    }
    chwSpent.set(pool.id, perChw);
  }

  const ordered = [...input.pools].sort(comparePools);
  const payouts = [...input.payouts].sort((a, b) => {
    const at = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
    return at !== 0 ? at : compareStrings(a.obligationId, b.obligationId);
  });

  const decisions: AllocationDecision[] = [];
  for (const payout of payouts) {
    if (payout.amountStroops < 0n) {
      throw new Error(`negative payout amount for obligation ${payout.obligationId}`);
    }

    const evaluations: PoolEvaluation[] = [];
    let chargedPoolId: string | null = null;
    let reason: AllocationReasonCode = "no_eligible_pool";

    for (const pool of ordered) {
      const remaining = balances.get(pool.id) as bigint;
      const perChw = chwSpent.get(pool.id) as Map<string, bigint>;
      const chwSpentStroops = perChw.get(payout.chwId) ?? 0n;

      if (!matchesRules(pool, payout)) {
        evaluations.push({
          poolId: pool.id,
          eligible: false,
          reason: null,
          remainingStroops: remaining,
          chwSpentStroops,
        });
        continue;
      }

      const cap = pool.rules.maxPerChwStroops;
      if (cap !== null && chwSpentStroops + payout.amountStroops > cap) {
        evaluations.push({
          poolId: pool.id,
          eligible: true,
          reason: "per_chw_cap_reached",
          remainingStroops: remaining,
          chwSpentStroops,
        });
        if (reason === "no_eligible_pool") reason = "per_chw_cap_reached";
        continue;
      }

      if (remaining < payout.amountStroops) {
        evaluations.push({
          poolId: pool.id,
          eligible: true,
          reason: "insufficient_pool_balance",
          remainingStroops: remaining,
          chwSpentStroops,
        });
        if (reason === "no_eligible_pool") reason = "insufficient_pool_balance";
        continue;
      }

      evaluations.push({
        poolId: pool.id,
        eligible: true,
        reason: "allocated",
        remainingStroops: remaining,
        chwSpentStroops,
      });
      balances.set(pool.id, remaining - payout.amountStroops);
      perChw.set(payout.chwId, chwSpentStroops + payout.amountStroops);
      chargedPoolId = pool.id;
      reason = "allocated";
      break;
    }

    decisions.push({
      obligationId: payout.obligationId,
      amountStroops: payout.amountStroops,
      poolId: chargedPoolId,
      reason,
      evaluations,
    });
  }

  const finalBalances: Record<string, bigint> = {};
  for (const pool of [...input.pools].sort((a, b) => compareStrings(a.id, b.id))) {
    const balance = balances.get(pool.id) as bigint;
    if (balance < 0n) {
      throw new Error(`pool ${pool.id} would go negative`);
    }
    finalBalances[pool.id] = balance;
  }

  return { decisions, balances: finalBalances };
}

/** Stable JSON form of an allocation result, used for reproducibility checks. */
export function serializeAllocation(result: AllocationResult): string {
  return JSON.stringify({
    decisions: result.decisions.map((decision) => ({
      obligationId: decision.obligationId,
      amountStroops: decision.amountStroops.toString(),
      poolId: decision.poolId,
      reason: decision.reason,
      evaluations: decision.evaluations.map((evaluation) => ({
        poolId: evaluation.poolId,
        eligible: evaluation.eligible,
        reason: evaluation.reason,
        remainingStroops: evaluation.remainingStroops.toString(),
        chwSpentStroops: evaluation.chwSpentStroops.toString(),
      })),
    })),
    balances: Object.keys(result.balances)
      .sort(compareStrings)
      .map((poolId) => [poolId, result.balances[poolId].toString()]),
  });
}

export interface PoolUsageRow {
  poolId: string;
  funderName: string;
  fundedStroops: bigint;
  spentStroops: bigint;
  remainingStroops: bigint;
  payoutsCount: number;
}

/**
 * Per-pool usage for funder reports. Reconciles to the stroop: the sum of
 * `spentStroops` across pools equals the sum of allocated decision amounts.
 */
export function buildPoolUsage(
  pools: FunderPool[],
  decisions: AllocationDecision[],
): PoolUsageRow[] {
  const spent = new Map<string, bigint>();
  const counts = new Map<string, number>();
  for (const decision of decisions) {
    if (decision.poolId === null) continue;
    spent.set(decision.poolId, (spent.get(decision.poolId) ?? 0n) + decision.amountStroops);
    counts.set(decision.poolId, (counts.get(decision.poolId) ?? 0) + 1);
  }

  return [...pools]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((pool) => {
      const poolSpent = pool.spentStroops + (spent.get(pool.id) ?? 0n);
      return {
        poolId: pool.id,
        funderName: pool.funderName,
        fundedStroops: pool.fundedStroops,
        spentStroops: poolSpent,
        remainingStroops: pool.fundedStroops - poolSpent,
        payoutsCount: counts.get(pool.id) ?? 0,
      };
    });
}

/* -------------------------------------------------------------------------- */
/* Treasury liquidity forecasting (issue #1065)                               */
/* -------------------------------------------------------------------------- */

/** A payout that has been held (challenge window) or approved but not yet paid. */
export interface CommittedLiability {
  obligationId: string;
  poolId: string | null;
  amountStroops: bigint;
  status: "held" | "approved";
}

/** A pending verification that may convert into a payout. */
export interface PendingVerification {
  visitRequestId: string;
  poolId: string | null;
  programme: string | null;
  region: string | null;
  /** ISO timestamp the verification entered the pipeline. */
  requestedAt: string;
}

/** Rate card: stroops payable per converted verification. */
export interface RateCard {
  /** Default stroops per verification when no programme-specific rate exists. */
  defaultStroops: bigint;
  /** Optional per-programme overrides. */
  byProgramme?: Record<string, bigint>;
}

export interface HistoricDay {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  inflowStroops: bigint;
  outflowStroops: bigint;
  /** Verifications requested that day (denominator for conversion rate). */
  verificationsRequested: number;
  /** Verifications that converted to a payout that day. */
  verificationsConverted: number;
}

export interface ForecastConfig {
  /** Number of UTC days to forecast forward. */
  horizonDays: number;
  /** Rolling window (days) used for the rate estimate. */
  rollingWindowDays?: number;
  /** Number of trailing days used to back-test the model. */
  backtestDays?: number;
  /** Confidence band half-width in standard deviations (default 1.96). */
  zScore?: number;
  /** Alert when projected depletion falls within this many days. */
  depletionAlertDays?: number;
  /** ISO timestamp the forecast is anchored at (defaults to now). */
  asOf?: string;
}

export interface DailyForecastPoint {
  day: string;
  /** Days ahead from the anchor day (0 = anchor day). */
  dayOffset: number;
  inflowStroops: bigint;
  outflowStroops: bigint;
  /** Lower/upper confidence bounds on net outflow (outflow - inflow). */
  netOutflowLowStroops: bigint;
  netOutflowHighStroops: bigint;
  /** Projected pool balance at end of day (aggregate or per-pool). */
  projectedBalanceStroops: bigint;
}

export interface BacktestMetrics {
  /** Number of days evaluated. */
  daysEvaluated: number;
  /** Mean absolute error of daily outflow, in stroops. */
  outflowMaeStroops: bigint;
  /** Mean absolute percentage error of daily outflow (0..1), null if undefined. */
  outflowMape: number | null;
  /** Mean absolute error of daily inflow, in stroops. */
  inflowMaeStroops: bigint;
  /** Mean absolute percentage error of daily inflow (0..1), null if undefined. */
  inflowMape: number | null;
}

export interface PoolLiquidityForecast {
  poolId: string;
  funderName: string;
  balanceStroops: bigint;
  committedLiabilityStroops: bigint;
  expectedLiabilityStroops: bigint;
  /** Balance minus committed and expected liability. */
  availableStroops: bigint;
  /** First day offset at which projected balance goes negative, or null. */
  depletionDayOffset: number | null;
  /** ISO day of projected depletion, or null. */
  depletionDay: string | null;
  /** True when depletion is projected within the alert window. */
  depletionAlert: boolean;
  daily: DailyForecastPoint[];
}

export interface LiquidityForecast {
  asOf: string;
  horizonDays: number;
  conversionRate: number;
  committedLiabilityStroops: bigint;
  expectedLiabilityStroops: bigint;
  aggregate: PoolLiquidityForecast;
  perPool: PoolLiquidityForecast[];
  backtest: BacktestMetrics;
}

export interface LiquidityForecastInput {
  pools: FunderPool[];
  /** Stroops already charged per pool (from the pool ledger). */
  spentByPool?: Record<string, bigint>;
  committed: CommittedLiability[];
  pending: PendingVerification[];
  rateCard: RateCard;
  history: HistoricDay[];
  config: ForecastConfig;
}

const MS_PER_DAY = 86_400_000;

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayStartMs(day: string): number {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(ms)) throw new Error(`invalid day: ${day}`);
  return ms;
}

function addDays(day: string, offset: number): string {
  return utcDay(dayStartMs(day) + offset * MS_PER_DAY);
}

function roundStroops(value: number): bigint {
  if (!Number.isFinite(value)) return 0n;
  return BigInt(Math.round(value));
}

function rateForProgramme(rateCard: RateCard, programme: string | null): bigint {
  if (programme !== null && rateCard.byProgramme?.[programme] !== undefined) {
    return rateCard.byProgramme[programme];
  }
  return rateCard.defaultStroops;
}

/**
 * Historic conversion rate: converted / requested across the supplied history.
 * Falls back to 0 when there is no history.
 */
export function historicConversionRate(history: HistoricDay[]): number {
  let requested = 0;
  let converted = 0;
  for (const day of history) {
    requested += day.verificationsRequested;
    converted += day.verificationsConverted;
  }
  if (requested <= 0) return 0;
  return Math.min(1, Math.max(0, converted / requested));
}

/** Committed liability: sum of held and approved payouts, per pool and total. */
export function computeCommittedLiability(committed: CommittedLiability[]): {
  total: bigint;
  byPool: Record<string, bigint>;
} {
  let total = 0n;
  const byPool: Record<string, bigint> = {};
  for (const item of committed) {
    if (item.status !== "held" && item.status !== "approved") continue;
    if (item.amountStroops < 0n) {
      throw new Error(`negative committed liability for ${item.obligationId}`);
    }
    total += item.amountStroops;
    if (item.poolId !== null) {
      byPool[item.poolId] = (byPool[item.poolId] ?? 0n) + item.amountStroops;
    }
  }
  return { total, byPool };
}

/**
 * Expected liability: pending verifications × historic conversion rate × rate
 * card. Uses the per-programme rate when available.
 */
export function computeExpectedLiability(
  pending: PendingVerification[],
  conversionRate: number,
  rateCard: RateCard,
): { total: bigint; byPool: Record<string, bigint> } {
  let total = 0n;
  const byPool: Record<string, bigint> = {};
  for (const item of pending) {
    const rate = rateForProgramme(rateCard, item.programme);
    const expected = roundStroops(Number(rate) * conversionRate);
    total += expected;
    if (item.poolId !== null) {
      byPool[item.poolId] = (byPool[item.poolId] ?? 0n) + expected;
    }
  }
  return { total, byPool };
}

interface DailyRates {
  inflow: number;
  outflow: number;
  inflowStd: number;
  outflowStd: number;
}

/**
 * Rolling-rate estimate with a simple weekday seasonality factor. The rate is
 * the mean of the trailing window; seasonality is the ratio of the mean for
 * that weekday to the overall mean (clamped to [0.5, 1.5]).
 */
function estimateDailyRates(history: HistoricDay[], windowDays: number): DailyRates {
  const sorted = [...history].sort((a, b) => compareStrings(a.day, b.day));
  const window = sorted.slice(-Math.max(1, windowDays));
  if (window.length === 0) {
    return { inflow: 0, outflow: 0, inflowStd: 0, outflowStd: 0 };
  }
  const mean = (values: number[]): number =>
    values.reduce((acc, v) => acc + v, 0) / values.length;
  const std = (values: number[], m: number): number => {
    if (values.length < 2) return 0;
    const variance = values.reduce((acc, v) => acc + (v - m) ** 2, 0) / (values.length - 1);
    return Math.sqrt(variance);
  };

  const inflows = window.map((d) => Number(d.inflowStroops));
  const outflows = window.map((d) => Number(d.outflowStroops));
  const inflowMean = mean(inflows);
  const outflowMean = mean(outflows);

  return {
    inflow: inflowMean,
    outflow: outflowMean,
    inflowStd: std(inflows, inflowMean),
    outflowStd: std(outflows, outflowMean),
  };
}

function weekdayFactor(history: HistoricDay[], weekday: number, field: "inflowStroops" | "outflowStroops"): number {
  if (history.length === 0) return 1;
  let overallSum = 0;
  let weekdaySum = 0;
  let weekdayCount = 0;
  for (const day of history) {
    const value = Number(day[field]);
    overallSum += value;
    if (new Date(dayStartMs(day.day)).getUTCDay() === weekday) {
      weekdaySum += value;
      weekdayCount += 1;
    }
  }
  const overallMean = overallSum / history.length;
  if (overallMean <= 0 || weekdayCount === 0) return 1;
  const weekdayMean = weekdaySum / weekdayCount;
  const factor = weekdayMean / overallMean;
  return Math.min(1.5, Math.max(0.5, factor));
}

/**
 * Back-tests the rolling-rate model on the trailing `backtestDays` of history:
 * for each day, the model is fit on the preceding window and compared to the
 * actual inflow/outflow.
 */
export function backtestForecast(
  history: HistoricDay[],
  windowDays: number,
  backtestDays: number,
): BacktestMetrics {
  const sorted = [...history].sort((a, b) => compareStrings(a.day, b.day));
  const evalDays = Math.min(backtestDays, Math.max(0, sorted.length - 1));
  if (evalDays <= 0) {
    return {
      daysEvaluated: 0,
      outflowMaeStroops: 0n,
      outflowMape: null,
      inflowMaeStroops: 0n,
      inflowMape: null,
    };
  }
  const start = sorted.length - evalDays;
  let outflowAbsErr = 0;
  let inflowAbsErr = 0;
  let outflowPctSum = 0;
  let inflowPctSum = 0;
  let outflowPctCount = 0;
  let inflowPctCount = 0;

  for (let i = start; i < sorted.length; i += 1) {
    const train = sorted.slice(Math.max(0, i - windowDays), i);
    const rates = estimateDailyRates(train, windowDays);
    const actual = sorted[i];
    const weekday = new Date(dayStartMs(actual.day)).getUTCDay();
    const predictedOutflow = rates.outflow * weekdayFactor(train, weekday, "outflowStroops");
    const predictedInflow = rates.inflow * weekdayFactor(train, weekday, "inflowStroops");
    const actualOutflow = Number(actual.outflowStroops);
    const actualInflow = Number(actual.inflowStroops);

    outflowAbsErr += Math.abs(predictedOutflow - actualOutflow);
    inflowAbsErr += Math.abs(predictedInflow - actualInflow);
    if (actualOutflow > 0) {
      outflowPctSum += Math.abs(predictedOutflow - actualOutflow) / actualOutflow;
      outflowPctCount += 1;
    }
    if (actualInflow > 0) {
      inflowPctSum += Math.abs(predictedInflow - actualInflow) / actualInflow;
      inflowPctCount += 1;
    }
  }

  return {
    daysEvaluated: evalDays,
    outflowMaeStroops: roundStroops(outflowAbsErr / evalDays),
    outflowMape: outflowPctCount > 0 ? outflowPctSum / outflowPctCount : null,
    inflowMaeStroops: roundStroops(inflowAbsErr / evalDays),
    inflowMape: inflowPctCount > 0 ? inflowPctSum / inflowPctCount : null,
  };
}

function buildPoolForecast(params: {
  poolId: string;
  funderName: string;
  balanceStroops: bigint;
  committedStroops: bigint;
  expectedStroops: bigint;
  anchorDay: string;
  horizonDays: number;
  rates: DailyRates;
  history: HistoricDay[];
  zScore: number;
  depletionAlertDays: number;
}): PoolLiquidityForecast {
  const {
    poolId,
    funderName,
    balanceStroops,
    committedStroops,
    expectedStroops,
    anchorDay,
    horizonDays,
    rates,
    history,
    zScore,
    depletionAlertDays,
  } = params;

  const available = balanceStroops - committedStroops - expectedStroops;
  const daily: DailyForecastPoint[] = [];
  let running = available;
  let depletionDayOffset: number | null = null;

  for (let offset = 0; offset < horizonDays; offset += 1) {
    const day = addDays(anchorDay, offset);
    const weekday = new Date(dayStartMs(day)).getUTCDay();
    const inflow = rates.inflow * weekdayFactor(history, weekday, "inflowStroops");
    const outflow = rates.outflow * weekdayFactor(history, weekday, "outflowStroops");
    const netOutflow = outflow - inflow;
    const netStd = Math.sqrt(rates.outflowStd ** 2 + rates.inflowStd ** 2);
    const low = netOutflow - zScore * netStd;
    const high = netOutflow + zScore * netStd;

    running -= roundStroops(netOutflow);
    if (depletionDayOffset === null && running < 0n) {
      depletionDayOffset = offset;
    }

    daily.push({
      day,
      dayOffset: offset,
      inflowStroops: roundStroops(inflow),
      outflowStroops: roundStroops(outflow),
      netOutflowLowStroops: roundStroops(low),
      netOutflowHighStroops: roundStroops(high),
      projectedBalanceStroops: running,
    });
  }

  return {
    poolId,
    funderName,
    balanceStroops,
    committedLiabilityStroops: committedStroops,
    expectedLiabilityStroops: expectedStroops,
    availableStroops: available,
    depletionDayOffset,
    depletionDay: depletionDayOffset === null ? null : addDays(anchorDay, depletionDayOffset),
    depletionAlert: depletionDayOffset !== null && depletionDayOffset <= depletionAlertDays,
    daily,
  };
}

/**
 * Forecasts treasury liquidity at daily granularity with confidence bands,
 * per funder pool and in aggregate. Pure function of its inputs.
 */
export function forecastLiquidity(input: LiquidityForecastInput): LiquidityForecast {
  const { pools, committed, pending, rateCard, history, config } = input;
  const horizonDays = Math.max(1, config.horizonDays);
  const windowDays = config.rollingWindowDays ?? 14;
  const backtestDays = config.backtestDays ?? 14;
  const zScore = config.zScore ?? 1.96;
  const depletionAlertDays = config.depletionAlertDays ?? 14;
  const asOfMs = config.asOf ? Date.parse(config.asOf) : Date.now();
  if (Number.isNaN(asOfMs)) throw new Error(`invalid asOf: ${config.asOf}`);
  const anchorDay = utcDay(asOfMs);

  const conversionRate = historicConversionRate(history);
  const committedTotals = computeCommittedLiability(committed);
  const expectedTotals = computeExpectedLiability(pending, conversionRate, rateCard);
  const rates = estimateDailyRates(history, windowDays);

  const perPool: PoolLiquidityForecast[] = [...pools]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((pool) => {
      const spent = input.spentByPool?.[pool.id] ?? pool.spentStroops;
      const balance = pool.fundedStroops - spent;
      return buildPoolForecast({
        poolId: pool.id,
        funderName: pool.funderName,
        balanceStroops: balance,
        committedStroops: committedTotals.byPool[pool.id] ?? 0n,
        expectedStroops: expectedTotals.byPool[pool.id] ?? 0n,
        anchorDay,
        horizonDays,
        rates,
        history,
        zScore,
        depletionAlertDays,
      });
    });

  let aggregateBalance = 0n;
  for (const pool of pools) {
    aggregateBalance += pool.fundedStroops - (input.spentByPool?.[pool.id] ?? pool.spentStroops);
  }

  const aggregate = buildPoolForecast({
    poolId: "aggregate",
    funderName: "All funders",
    balanceStroops: aggregateBalance,
    committedStroops: committedTotals.total,
    expectedStroops: expectedTotals.total,
    anchorDay,
    horizonDays,
    rates,
    history,
    zScore,
    depletionAlertDays,
  });

  return {
    asOf: new Date(asOfMs).toISOString(),
    horizonDays,
    conversionRate,
    committedLiabilityStroops: committedTotals.total,
    expectedLiabilityStroops: expectedTotals.total,
    aggregate,
    perPool,
    backtest: backtestForecast(history, windowDays, backtestDays),
  };
}
