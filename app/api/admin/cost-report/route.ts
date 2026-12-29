/**
 * Monthly per-feature cost attribution report (issue #1084).
 *
 * GET /api/admin/cost-report?period=YYYY-MM&format=json|csv
 *
 * Reads the period's tagged usage counters and provider billing exports via
 * `loadCostInputsForPeriod` (a thin seam over the usage ledger and the
 * provider billing export tables), allocates invoice amounts by usage share,
 * and returns unit costs per outcome plus budget alerts.
 *
 * Privacy: only coarse feature labels, quantities and amounts are returned --
 * no PHI, no capability tokens, no raw request paths.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  allocateCosts,
  evaluateBudgets,
  serializeCostReportCsv,
  type ProviderInvoiceLine,
  type UsageCounter,
} from "@/lib/cost-attribution";
import { requireAdminSession } from "@/lib/auth/admin-session";

interface CostInputs {
  usage: UsageCounter[];
  invoices: ProviderInvoiceLine[];
}

async function loadCostInputsForPeriod(period: string): Promise<CostInputs> {
  // Seam for the real query against the usage-counter and provider billing
  // export tables, scoped to the UTC month `period`. Left unimplemented here
  // (see file header) -- callers wiring this up should read the tagged usage
  // counters and the imported hosting/database/SMS/RPC invoice lines.
  throw new Error(`loadCostInputsForPeriod not wired to a data source yet (period=${period})`);
}

export async function GET(request: NextRequest) {
  const session = await requireAdminSession(request);
  if (!session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const period = request.nextUrl.searchParams.get("period");
  const format = request.nextUrl.searchParams.get("format") ?? "json";

  if (!period || !/^\d{4}-\d{2}$/.test(period)) {
    return NextResponse.json({ error: "period query param must be YYYY-MM" }, { status: 400 });
  }
  if (format !== "json" && format !== "csv") {
    return NextResponse.json({ error: "format must be json or csv" }, { status: 400 });
  }

  const { usage, invoices } = await loadCostInputsForPeriod(period);
  const report = allocateCosts(period, usage, invoices);
  const alerts = evaluateBudgets(report);

  if (format === "csv") {
    return NextResponse.json({
      format,
      period: report.period,
      body: serializeCostReportCsv(report),
      alerts,
    });
  }

  return NextResponse.json({ format, report, alerts });
}
