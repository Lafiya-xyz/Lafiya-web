/**
 * Deterministic monthly funder report generation.
 *
 * Implements the "generate monthly funder reports" issue: aggregated
 * verified registrations and payouts per region, each payout tied to its
 * on-chain transaction hash, with byte-for-byte reproducible output for a
 * fixed input dataset. Signing lives in report-signing.ts.
 *
 * Privacy: report rows are aggregated per region and reference only
 * pseudonymous Stellar addresses and on-chain transaction hashes -- no CHW
 * name, contact info, device data, or any patient health record field is
 * read or included. See docs/funder-report-schema.md for the full privacy
 * review notes.
 */

import { formatStroops, parseStroops, sumStroops } from "./stroops";

export const FUNDER_REPORT_SCHEMA_VERSION = 1;

export interface RegionPayoutRow {
  region: string;
  /** Count of verified CHW registrations attributed to the region in this period. */
  verifiedRegistrations: number;
  /** Count of settled payouts in this period. */
  payoutsCount: number;
  /** Sum of settled payout amounts, as a fixed-decimal string (7 dp, USDC's native precision). */
  payoutsTotalUsdc: string;
  /** Sorted, de-duplicated on-chain transaction hashes backing payoutsCount. */
  transactionHashes: string[];
}

/** Per-pool usage/remaining balance, in stroops (issue #907). */
export interface PoolReportRow {
  poolId: string;
  funderName: string;
  fundedStroops: string;
  spentStroops: string;
  remainingStroops: string;
  payoutsCount: number;
}

/**
 * Confidence band for a forecasted amount, in stroops (issue #1065).
 * `low` <= `expected` <= `high`.
 */
export interface ForecastBand {
  lowStroops: string;
  expectedStroops: string;
  highStroops: string;
}

/**
 * Aggregate (public) liquidity forecast for the incentive pool. Contains no
 * per-funder or per-pool detail so it is safe to publish in transparency views.
 */
export interface AggregateForecastSummary {
  /** ISO date (YYYY-MM-DD) the forecast was computed for. */
  asOf: string;
  /** Committed liability: held + approved payouts, in stroops. */
  committedLiabilityStroops: string;
  /** Expected liability: pending verifications x conversion rate x rate card, in stroops. */
  expectedLiabilityStroops: string;
  /** Forecast daily outflow band, in stroops. */
  dailyOutflow: ForecastBand;
  /** Forecast daily inflow band, in stroops. */
  dailyInflow: ForecastBand;
  /** Projected depletion date (YYYY-MM-DD), or null if no depletion is projected. */
  projectedDepletionDate: string | null;
  /** True when projected depletion falls within the alert horizon (default 14 days). */
  depletionAlert: boolean;
  /** Back-tested mean absolute percentage error of the outflow model, as a decimal string. */
  backtestMape: string;
}

/**
 * Per-pool forecast, admin-only. Extends the pool usage row with forecast
 * figures so operators can see which funder pool is at risk.
 */
export interface PoolForecastRow extends PoolReportRow {
  committedLiabilityStroops: string;
  expectedLiabilityStroops: string;
  dailyOutflow: ForecastBand;
  dailyInflow: ForecastBand;
  projectedDepletionDate: string | null;
  depletionAlert: boolean;
}

/**
 * A reversing/adjusting entry posted in the current open period that corrects
 * an entry belonging to a previously closed period (issue #1067). These are
 * reported separately from the period's own rows so that a closed period's
 * signed report stays byte-identical to its original.
 */
export interface PriorPeriodAdjustmentRow {
  /** The closed period whose entry is being corrected, e.g. "2026-08". */
  originalPeriod: string;
  /** Id of the ledger entry being corrected (reversing entry's `corrects_entry_id`). */
  correctsEntryId: string;
  region: string;
  /** Signed adjustment amount in USDC (7 dp); negative for reversals. */
  adjustmentUsdc: string;
  /** On-chain transaction hash of the reversing entry, if settled. */
  transactionHash: string | null;
}

export interface FunderReport {
  schemaVersion: number;
  /** UTC period, e.g. "2026-09" for a calendar month. */
  period: string;
  generatedAt: string;
  rows: RegionPayoutRow[];
  /** Present only when the caller supplies pool usage; sorted by poolId. */
  pools?: PoolReportRow[];
  /** Public aggregate forecast; safe for transparency views. */
  aggregateForecast?: AggregateForecastSummary;
  /** Admin-only per-pool forecasts; sorted by poolId. */
  poolForecasts?: PoolForecastRow[];
  /**
   * Adjustments to prior (closed) periods posted in this period. Present only
   * when non-empty, so reports without corrections are unchanged.
   */
  priorPeriodAdjustments?: PriorPeriodAdjustmentRow[];
}

export interface RawSettlementRecord {
  region: string;
  chwVerified: boolean;
  payoutAmountUsdc: string;
  transactionHash: string | null;
}

/** Raw reversing/adjusting entry input, as stored in the ledger. */
export interface RawAdjustmentRecord {
  /** Closed period the corrected entry belongs to. */
  originalPeriod: string;
  correctsEntryId: string;
  region: string;
  /** Signed amount in USDC (7 dp); negative for a reversal. */
  adjustmentUsdc: string;
  transactionHash: string | null;
}

/**
 * Builds a deterministic report from raw per-CHW settlement records for a
 * UTC calendar month. Determinism guarantees:
 *  - rows are sorted by region (ASCII ascending),
 *  - transactionHashes within a row are sorted and de-duplicated,
 *  - amounts are formatted with fixed 7-decimal precision (matches USDC on
 *    Stellar) using string arithmetic, never floating point, so summation
 *    order cannot change the result,
 *  - `generatedAt` is NOT part of the signed byte stream (see
 *    `canonicalReportBytes`) so re-running generation for the same period
 *    and inputs produces an identical signature.
 */
export interface ForecastInput {
  /** ISO date (YYYY-MM-DD) the forecast is computed for. */
  asOf: string;
  /** Committed liability (held + approved payouts) in stroops. */
  committedLiabilityStroops: string;
  /** Expected liability (pending verifications x conversion x rate card) in stroops. */
  expectedLiabilityStroops: string;
  /** Forecast daily outflow band in stroops. */
  dailyOutflow: ForecastBand;
  /** Forecast daily inflow band in stroops. */
  dailyInflow: ForecastBand;
  /** Back-tested MAPE of the outflow model, as a decimal string (e.g. "0.12"). */
  backtestMape: string;
  /** Alert horizon in days; defaults to 14. */
  alertHorizonDays?: number;
}

export interface PoolForecastInput extends ForecastInput {
  poolId: string;
}

export interface ForecastOptions {
  aggregate?: ForecastInput;
  perPool?: PoolForecastInput[];
}

const DEFAULT_ALERT_HORIZON_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseIsoDate(date: string): number {
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms)) {
    throw new Error(`invalid ISO date: ${date}`);
  }
  return ms;
}

/**
 * Projects the depletion date from the current balance and the expected net
 * daily burn (outflow - inflow). Returns null when the pool is not depleting.
 */
export function projectDepletionDate(
  balanceStroops: bigint,
  dailyOutflowStroops: bigint,
  dailyInflowStroops: bigint,
  asOf: string,
): string | null {
  const netBurn = dailyOutflowStroops - dailyInflowStroops;
  if (netBurn <= 0n) return null;
  if (balanceStroops <= 0n) return asOf;
  // Ceiling division so a partial day still counts as a day of runway.
  const days = (balanceStroops + netBurn - 1n) / netBurn;
  const depletionMs = parseIsoDate(asOf) + Number(days) * MS_PER_DAY;
  return new Date(depletionMs).toISOString().slice(0, 10);
}

function isWithinAlertHorizon(depletionDate: string | null, asOf: string, horizonDays: number): boolean {
  if (depletionDate === null) return false;
  const days = (parseIsoDate(depletionDate) - parseIsoDate(asOf)) / MS_PER_DAY;
  return days <= horizonDays;
}

function buildAggregateForecast(input: ForecastInput, balanceStroops: bigint): AggregateForecastSummary {
  const outflow = parseStroops(input.dailyOutflow.expectedStroops);
  const inflow = parseStroops(input.dailyInflow.expectedStroops);
  const projectedDepletionDate = projectDepletionDate(balanceStroops, outflow, inflow, input.asOf);
  const horizon = input.alertHorizonDays ?? DEFAULT_ALERT_HORIZON_DAYS;
  return {
    asOf: input.asOf,
    committedLiabilityStroops: input.committedLiabilityStroops,
    expectedLiabilityStroops: input.expectedLiabilityStroops,
    dailyOutflow: input.dailyOutflow,
    dailyInflow: input.dailyInflow,
    projectedDepletionDate,
    depletionAlert: isWithinAlertHorizon(projectedDepletionDate, input.asOf, horizon),
    backtestMape: input.backtestMape,
  };
}

function buildPoolForecastRow(
  pool: PoolUsageRow,
  input: PoolForecastInput,
): PoolForecastRow {
  const remaining = parseStroops(pool.remainingStroops);
  const outflow = parseStroops(input.dailyOutflow.expectedStroops);
  const inflow = parseStroops(input.dailyInflow.expectedStroops);
  const projectedDepletionDate = projectDepletionDate(remaining, outflow, inflow, input.asOf);
  const horizon = input.alertHorizonDays ?? DEFAULT_ALERT_HORIZON_DAYS;
  return {
    ...pool,
    committedLiabilityStroops: input.committedLiabilityStroops,
    expectedLiabilityStroops: input.expectedLiabilityStroops,
    dailyOutflow: input.dailyOutflow,
    dailyInflow: input.dailyInflow,
    projectedDepletionDate,
    depletionAlert: isWithinAlertHorizon(projectedDepletionDate, input.asOf, horizon),
  };
}

export function buildFunderReport(
  period: string,
  records: RawSettlementRecord[],
  generatedAt: Date = new Date(),
  poolUsage: PoolUsageRow[] = [],
  adjustments: RawAdjustmentRecord[] = [],
  forecast: ForecastOptions = {},
): FunderReport {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    throw new Error(`period must be a UTC "YYYY-MM" string, got: ${period}`);
  }

  const byRegion = new Map<string, RawSettlementRecord[]>();
  for (const record of records) {
    const list = byRegion.get(record.region) ?? [];
    list.push(record);
    byRegion.set(record.region, list);
  }

  const rows: RegionPayoutRow[] = [...byRegion.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([region, regionRecords]) => {
      const verifiedRegistrations = regionRecords.filter((r) => r.chwVerified).length;
      const paid = regionRecords.filter((r) => r.transactionHash !== null);
      const transactionHashes = [...new Set(paid.map((r) => r.transactionHash as string))].sort();

      return {
        region,
        verifiedRegistrations,
        payoutsCount: paid.length,
        payoutsTotalUsdc: formatStroops(
          sumStroops(paid.map((r) => parseStroops(r.payoutAmountUsdc))),
        ),
        transactionHashes,
      };
    });

  const poolRows = poolUsage.length > 0 ? buildPoolReportRows(poolUsage) : undefined;

  let aggregateForecast: AggregateForecastSummary | undefined;
  if (forecast.aggregate) {
    const totalRemaining = poolRows
      ? sumStroops(poolRows.map((p) => parseStroops(p.remainingStroops)))
      : parseStroops(forecast.aggregate.committedLiabilityStroops) * 0n;
    aggregateForecast = buildAggregateForecast(forecast.aggregate, totalRemaining);
  }

  let poolForecasts: PoolForecastRow[] | undefined;
  if (forecast.perPool && forecast.perPool.length > 0 && poolRows) {
    const byId = new Map(poolRows.map((p) => [p.poolId, p]));
    poolForecasts = forecast.perPool
      .filter((pf) => byId.has(pf.poolId))
      .map((pf) => buildPoolForecastRow(byId.get(pf.poolId) as PoolReportRow, pf))
      .sort((a, b) => (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0));
  }

  const priorPeriodAdjustments = buildPriorPeriodAdjustmentRows(adjustments);

  return {
    schemaVersion: FUNDER_REPORT_SCHEMA_VERSION,
    period,
    generatedAt: generatedAt.toISOString(),
    rows,
    ...(poolRows ? { pools: poolRows } : {}),
    ...(aggregateForecast ? { aggregateForecast } : {}),
    ...(poolForecasts ? { poolForecasts } : {}),
    ...(priorPeriodAdjustments.length > 0 ? { priorPeriodAdjustments } : {}),
  };
}

/**
 * Normalizes prior-period adjustments into a deterministic, sorted list.
 * Sorted by (originalPeriod, correctsEntryId, region) so output is stable.
 */
export function buildPriorPeriodAdjustmentRows(
  adjustments: RawAdjustmentRecord[],
): PriorPeriodAdjustmentRow[] {
  return adjustments
    .map((a) => ({
      originalPeriod: a.originalPeriod,
      correctsEntryId: a.correctsEntryId,
      region: a.region,
      adjustmentUsdc: formatStroops(parseStroops(a.adjustmentUsdc)),
      transactionHash: a.transactionHash,
    }))
    .sort((a, b) => {
      if (a.originalPeriod !== b.originalPeriod) {
        return a.originalPeriod < b.originalPeriod ? -1 : 1;
      }
      if (a.correctsEntryId !== b.correctsEntryId) {
        return a.correctsEntryId < b.correctsEntryId ? -1 : 1;
      }
      return a.region < b.region ? -1 : a.region > b.region ? 1 : 0;
    });
}

/**
 * Public transparency view of a report: aggregate rows plus the aggregate
 * forecast only. Per-pool forecasts and pool usage are stripped so funder
 * identities and per-pool balances never leak into public views.
 */
export function toPublicTransparencyView(report: FunderReport): FunderReport {
  return {
    schemaVersion: report.schemaVersion,
    period: report.period,
    generatedAt: report.generatedAt,
    rows: report.rows,
    ...(report.aggregateForecast ? { aggregateForecast: report.aggregateForecast } : {}),
  };
}

/**
 * Admin view of a report: includes per-pool usage and per-pool forecasts.
 */
export function toAdminView(report: FunderReport): FunderReport {
  return { ...report };
}

/** JSON serialization with stable key ordering (used for both output and the signed byte stream). */
export function serializeReportJson(report: FunderReport): string {
  return JSON.stringify(
    {
      schemaVersion: report.schemaVersion,
      period: report.period,
      rows: report.rows.map((row) => ({
        region: row.region,
        verifiedRegistrations: row.verifiedRegistrations,
        payoutsCount: row.payoutsCount,
        payoutsTotalUsdc: row.payoutsTotalUsdc,
        transactionHashes: row.transactionHashes,
      })),
      ...(report.priorPeriodAdjustments && report.priorPeriodAdjustments.length > 0
        ? {
            priorPeriodAdjustments: report.priorPeriodAdjustments.map((adj) => ({
              originalPeriod: adj.originalPeriod,
              correctsEntryId: adj.correctsEntryId,
              region: adj.region,
              adjustmentUsdc: adj.adjustmentUsdc,
              transactionHash: adj.transactionHash,
            })),
          }
        : {}),
    },
    null,
    2,
  );
}

export function serializeReportCsv(report: FunderReport): string {
  const header = "region,verified_registrations,payouts_count,payouts_total_usdc,transaction_hashes";
  const lines = report.rows.map((row) =>
    [
      row.region,
      row.verifiedRegistrations,
      row.payoutsCount,
      row.payoutsTotalUsdc,
      `"${row.transactionHashes.join(";")}"`,
    ].join(","),
  );
  const adjustmentLines = (report.priorPeriodAdjustments ?? []).map((adj) =>
    [
      `adjustment:${adj.originalPeriod}`,
      adj.correctsEntryId,
      adj.region,
      adj.adjustmentUsdc,
      adj.transactionHash ?? "",
    ].join(","),
  );
  return [header, ...lines, ...adjustmentLines].join("\n") + "\n";
}

/**
 * Canonical byte stream used for signing -- excludes `generatedAt` so the
 * signature is reproducible for identical (period, rows) regardless of when
 * the report was generated.
 *
 * Prior-period adjustments are included only when present, so a report for a
 * closed period with no corrections produces exactly the same bytes as the
 * originally signed report (issue #1067).
 */
export function canonicalReportBytes(report: FunderReport): Buffer {
  const payload: Record<string, unknown> = {
    schemaVersion: report.schemaVersion,
    period: report.period,
    rows: report.rows,
  };
  if (report.priorPeriodAdjustments && report.priorPeriodAdjustments.length > 0) {
    payload.priorPeriodAdjustments = report.priorPeriodAdjustments;
  }
  return Buffer.from(JSON.stringify(payload), "utf8");
}

/** Aggregate forecast as shown on the public transparency page, in USDC. */
export interface AggregateLiquidityForecast {
  committedLiability: number;
  expectedLiability: number;
  projectedBalance14d: number;
  projectedDaysToDepletion: number | null;
  confidenceBand14d: { low: number; expected: number; high: number };
  daily: { date: string; inflow: number; outflow: number; projectedBalance: number }[];
  depletionAlert: boolean;
  /** Mean absolute percentage error on a 0-1 scale. */
  backtestMape: number;
}

/**
 * Latest published aggregate forecast. Returns null until forecasts are
 * persisted somewhere; the page then shows its "not available yet" state.
 */
export function getAggregateLiquidityForecast(): AggregateLiquidityForecast | null {
  return null;
}
