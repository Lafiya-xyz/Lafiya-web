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
======

<<<<<<< SEARCH
export function buildFunderReport(
  period: string,
  records: RawSettlementRecord[],
  generatedAt: Date = new Date(),
  poolUsage: PoolUsageRow[] = [],
): FunderReport {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    throw new Error(`period must be a UTC "YYYY-MM" string, got: ${period}`);
  }
=======
export function buildFunderReport(
  period: string,
  records: RawSettlementRecord[],
  generatedAt: Date = new Date(),
  poolUsage: PoolUsageRow[] = [],
  adjustments: RawAdjustmentRecord[] = [],
): FunderReport {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    throw new Error(`period must be a UTC "YYYY-MM" string, got: ${period}`);
  }
======

<<<<<<< SEARCH
  return {
    schemaVersion: FUNDER_REPORT_SCHEMA_VERSION,
    period,
    generatedAt: generatedAt.toISOString(),
    rows,
    ...(poolUsage.length > 0 ? { pools: buildPoolReportRows(poolUsage) } : {}),
  };
}
=======
  const priorPeriodAdjustments = buildPriorPeriodAdjustmentRows(adjustments);

  return {
    schemaVersion: FUNDER_REPORT_SCHEMA_VERSION,
    period,
    generatedAt: generatedAt.toISOString(),
    rows,
    ...(poolUsage.length > 0 ? { pools: buildPoolReportRows(poolUsage) } : {}),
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
======

<<<<<<< SEARCH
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
  return [header, ...lines].join("\n") + "\n";
}

/**
 * Canonical byte stream used for signing -- excludes `generatedAt` so the
 * signature is reproducible for identical (period, rows) regardless of when
 * the report was generated.
 */
export function canonicalReportBytes(report: FunderReport): Buffer {
  return Buffer.from(
    JSON.stringify({ schemaVersion: report.schemaVersion, period: report.period, rows: report.rows }),
    "utf8",
  );
}
=======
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
export function buildFunderReport(
  period: string,
  records: RawSettlementRecord[],
  generatedAt: Date = new Date(),
  poolUsage: PoolUsageRow[] = [],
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

  return {
    schemaVersion: FUNDER_REPORT_SCHEMA_VERSION,
    period,
    generatedAt: generatedAt.toISOString(),
    rows,
    ...(poolUsage.length > 0 ? { pools: buildPoolReportRows(poolUsage) } : {}),
  };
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
  return [header, ...lines].join("\n") + "\n";
}

/**
 * Canonical byte stream used for signing -- excludes `generatedAt` so the
 * signature is reproducible for identical (period, rows) regardless of when
 * the report was generated.
 */
export function canonicalReportBytes(report: FunderReport): Buffer {
  return Buffer.from(
    JSON.stringify({ schemaVersion: report.schemaVersion, period: report.period, rows: report.rows }),
    "utf8",
  );
}
