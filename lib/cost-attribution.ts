/**
 * Per-feature cost attribution (issue #1084).
 *
 * Usage is tagged at source with a coarse, PHI-free dimension tuple
 * (provider, feature, unit) and accumulated as usage counters. Provider
 * billing exports are then imported and allocated across features by usage
 * share, producing unit costs per outcome and budget alerts.
 *
 * Allocation method (see docs/operations/cost-attribution.md):
 *   1. Each provider invoice line is allocated to features in proportion to
 *      that provider's tagged usage share for the period.
 *   2. Any invoice amount that cannot be matched to tagged usage (untagged
 *      traffic, minimums, taxes, rounding) is reported as the unallocated
 *      remainder. The remainder must stay under 15% of the invoice total.
 *   3. Unit cost per outcome = allocated cost / outcome count for the feature.
 *
 * Privacy: dimensions are coarse labels only -- never a raw path, phone
 * number, template body, or any patient identifier.
 */

export type CostProvider = "hosting" | "database" | "sms" | "rpc";

export const COST_PROVIDERS: readonly CostProvider[] = [
  "hosting",
  "database",
  "sms",
  "rpc",
];

/** Maximum share of an invoice that may remain unallocated. */
export const MAX_UNALLOCATED_SHARE = 0.15;

export interface UsageTag {
  provider: CostProvider;
  /** Coarse feature label, e.g. "card_view", "sms.security.new_signin". */
  feature: string;
  /** Billing unit the provider meters, e.g. "request", "segment", "query". */
  unit: string;
}

export interface UsageCounter extends UsageTag {
  /** Number of metered units consumed in the period. */
  quantity: number;
  /** Number of completed outcomes (e.g. successful requests) for unit costing. */
  outcomes: number;
}

export interface ProviderInvoiceLine {
  provider: CostProvider;
  /** Invoice amount in minor units (e.g. cents) to avoid float drift. */
  amountMinor: number;
  currency: string;
}

export interface FeatureCostRow {
  provider: CostProvider;
  feature: string;
  unit: string;
  quantity: number;
  outcomes: number;
  allocatedMinor: number;
  /** Allocated cost per outcome in minor units; null when outcomes === 0. */
  unitCostMinor: number | null;
}

export interface ProviderAllocation {
  provider: CostProvider;
  invoicedMinor: number;
  allocatedMinor: number;
  unallocatedMinor: number;
  unallocatedShare: number;
  withinRemainderBudget: boolean;
}

export interface CostAttributionReport {
  period: string;
  currency: string;
  rows: FeatureCostRow[];
  providers: ProviderAllocation[];
  totalInvoicedMinor: number;
  totalAllocatedMinor: number;
  totalUnallocatedMinor: number;
  totalUnallocatedShare: number;
  withinRemainderBudget: boolean;
}

export interface BudgetRule {
  provider: CostProvider;
  /** Alert when allocated spend for the provider exceeds this amount. */
  monthlyLimitMinor: number;
}

export interface BudgetAlert {
  provider: CostProvider;
  spentMinor: number;
  limitMinor: number;
  /** spent / limit, rounded to 4 dp. */
  ratio: number;
  severity: "warning" | "critical";
}

/** Default budget rules; overridable per deployment. */
export const DEFAULT_BUDGET_RULES: readonly BudgetRule[] = [
  { provider: "hosting", monthlyLimitMinor: 50_000 },
  { provider: "database", monthlyLimitMinor: 75_000 },
  { provider: "sms", monthlyLimitMinor: 40_000 },
  { provider: "rpc", monthlyLimitMinor: 25_000 },
];

const WARNING_RATIO = 0.8;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Validates a usage tag; rejects empty or over-long labels. */
export function isValidUsageTag(tag: UsageTag): boolean {
  const ok = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 64;
  return COST_PROVIDERS.includes(tag.provider) && ok(tag.feature) && ok(tag.unit);
}

/**
 * Accumulates usage counters keyed by (provider, feature, unit). Counters are
 * additive so the same tag can be recorded from many request handlers.
 */
export class UsageLedger {
  private readonly counters = new Map<string, UsageCounter>();

  private static key(tag: UsageTag): string {
    return `${tag.provider}\u0000${tag.feature}\u0000${tag.unit}`;
  }

  record(tag: UsageTag, quantity = 1, outcomes = 0): void {
    if (!isValidUsageTag(tag)) {
      throw new Error("invalid usage tag");
    }
    if (quantity < 0 || outcomes < 0) {
      throw new Error("quantity and outcomes must be non-negative");
    }
    const key = UsageLedger.key(tag);
    const existing = this.counters.get(key);
    if (existing) {
      existing.quantity += quantity;
      existing.outcomes += outcomes;
    } else {
      this.counters.set(key, { ...tag, quantity, outcomes });
    }
  }

  snapshot(): UsageCounter[] {
    return [...this.counters.values()]
      .map((c) => ({ ...c }))
      .sort(
        (a, b) =>
          a.provider.localeCompare(b.provider) ||
          a.feature.localeCompare(b.feature) ||
          a.unit.localeCompare(b.unit),
      );
  }
}

/**
 * Allocates provider invoice lines across features by usage share and
 * computes unit costs per outcome.
 */
export function allocateCosts(
  period: string,
  usage: readonly UsageCounter[],
  invoices: readonly ProviderInvoiceLine[],
): CostAttributionReport {
  const currency = invoices[0]?.currency ?? "USD";
  const invoicedByProvider = new Map<CostProvider, number>();
  for (const line of invoices) {
    if (line.currency !== currency) {
      throw new Error(`mixed currencies in invoice set: ${line.currency} vs ${currency}`);
    }
    invoicedByProvider.set(
      line.provider,
      (invoicedByProvider.get(line.provider) ?? 0) + line.amountMinor,
    );
  }

  const rows: FeatureCostRow[] = [];
  const providers: ProviderAllocation[] = [];

  for (const provider of COST_PROVIDERS) {
    const providerUsage = usage.filter((u) => u.provider === provider);
    const totalQuantity = providerUsage.reduce((sum, u) => sum + u.quantity, 0);
    const invoicedMinor = invoicedByProvider.get(provider) ?? 0;

    let allocatedMinor = 0;
    for (const counter of providerUsage) {
      const share = totalQuantity > 0 ? counter.quantity / totalQuantity : 0;
      const allocated = Math.round(invoicedMinor * share);
      allocatedMinor += allocated;
      rows.push({
        provider,
        feature: counter.feature,
        unit: counter.unit,
        quantity: counter.quantity,
        outcomes: counter.outcomes,
        allocatedMinor: allocated,
        unitCostMinor:
          counter.outcomes > 0 ? round4(allocated / counter.outcomes) : null,
      });
    }

    const unallocatedMinor = invoicedMinor - allocatedMinor;
    const unallocatedShare =
      invoicedMinor > 0 ? round4(unallocatedMinor / invoicedMinor) : 0;
    providers.push({
      provider,
      invoicedMinor,
      allocatedMinor,
      unallocatedMinor,
      unallocatedShare,
      withinRemainderBudget: unallocatedShare < MAX_UNALLOCATED_SHARE,
    });
  }

  const totalInvoicedMinor = providers.reduce((s, p) => s + p.invoicedMinor, 0);
  const totalAllocatedMinor = providers.reduce((s, p) => s + p.allocatedMinor, 0);
  const totalUnallocatedMinor = totalInvoicedMinor - totalAllocatedMinor;
  const totalUnallocatedShare =
    totalInvoicedMinor > 0 ? round4(totalUnallocatedMinor / totalInvoicedMinor) : 0;

  return {
    period,
    currency,
    rows,
    providers,
    totalInvoicedMinor,
    totalAllocatedMinor,
    totalUnallocatedMinor,
    totalUnallocatedShare,
    withinRemainderBudget: totalUnallocatedShare < MAX_UNALLOCATED_SHARE,
  };
}

/** Evaluates budget rules against an attribution report. */
export function evaluateBudgets(
  report: CostAttributionReport,
  rules: readonly BudgetRule[] = DEFAULT_BUDGET_RULES,
): BudgetAlert[] {
  const alerts: BudgetAlert[] = [];
  for (const rule of rules) {
    const provider = report.providers.find((p) => p.provider === rule.provider);
    if (!provider || rule.monthlyLimitMinor <= 0) continue;
    const ratio = round4(provider.allocatedMinor / rule.monthlyLimitMinor);
    if (ratio >= 1) {
      alerts.push({
        provider: rule.provider,
        spentMinor: provider.allocatedMinor,
        limitMinor: rule.monthlyLimitMinor,
        ratio,
        severity: "critical",
      });
    } else if (ratio >= WARNING_RATIO) {
      alerts.push({
        provider: rule.provider,
        spentMinor: provider.allocatedMinor,
        limitMinor: rule.monthlyLimitMinor,
        ratio,
        severity: "warning",
      });
    }
  }
  return alerts;
}

/** Serializes a report as a stable CSV for the monthly cost report. */
export function serializeCostReportCsv(report: CostAttributionReport): string {
  const header = [
    "period",
    "provider",
    "feature",
    "unit",
    "quantity",
    "outcomes",
    "allocated_minor",
    "unit_cost_minor",
  ].join(",");
  const lines = report.rows.map((r) =>
    [
      report.period,
      r.provider,
      r.feature,
      r.unit,
      r.quantity,
      r.outcomes,
      r.allocatedMinor,
      r.unitCostMinor === null ? "" : r.unitCostMinor,
    ].join(","),
  );
  return [header, ...lines].join("\n");
}
