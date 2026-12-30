import type { Metadata } from "next";
import Link from "next/link";
import fs from "node:fs";
import path from "node:path";
import {
  getAggregateLiquidityForecast,
  type AggregateLiquidityForecast,
} from "@/lib/stellar/payout-indexer/funder-report";

export const metadata: Metadata = {
  title: "Transparency Report | Health Data Platform",
  description:
    "Quarterly transparency report covering government data requests, security incidents, uptime, and funding flows. Reproducible from the public data snapshot and generator.",
};

type ReportEntry = {
  quarter: string;
  slug: string;
  publishedAt: string;
  hash: string;
  markdownPath: string;
  pdfPath?: string;
  snapshotPath: string;
  generatorPath: string;
  summary?: string;
};

const REPORTS_DIR = path.join(process.cwd(), "compliance", "transparency", "reports");
const INDEX_FILE = path.join(REPORTS_DIR, "index.json");
const RENT_METRICS_FILE = path.join(
  process.cwd(),
  "compliance",
  "transparency",
  "storage-rent.json",
);

type RentMetrics = {
  generatedAt?: string;
  currency?: string;
  budget30d?: number;
  actual30d?: number;
  forecast30d?: number;
  forecastMonthly?: number;
  cards?: number;
  strategy?: string;
  ttlExtensionFees?: number;
  rentFees?: number;
  source?: string;
};

function loadRentMetrics(): RentMetrics | null {
  try {
    const raw = fs.readFileSync(RENT_METRICS_FILE, "utf8");
    const parsed = JSON.parse(raw) as RentMetrics;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function formatAmount(value: number | undefined, currency?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const formatted = value.toLocaleString("en-US", {
    maximumFractionDigits: 2,
  });
  return currency ? `${formatted} ${currency}` : formatted;
}

function formatCount(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US");
}

function loadReports(): ReportEntry[] {
  try {
    const raw = fs.readFileSync(INDEX_FILE, "utf8");
    const parsed = JSON.parse(raw) as { reports?: ReportEntry[] };
    const reports = Array.isArray(parsed.reports) ? parsed.reports : [];
    return reports
      .filter((r) => typeof r.quarter === "string" && typeof r.slug === "string")
      .sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1));
  } catch {
    return [];
  }
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

function shortHash(hash: string): string {
  if (hash.length <= 24) return hash;
  return `${hash.slice(0, 16)}…${hash.slice(-8)}`;
}

function formatCurrency(amount: number): string {
  return amount.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
}

function formatDays(days: number | null): string {
  if (days === null || !Number.isFinite(days)) return "Not projected";
  if (days <= 0) return "Depleted";
  return `${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"}`;
}

function loadAggregateForecast(): AggregateLiquidityForecast | null {
  try {
    return getAggregateLiquidityForecast();
  } catch {
    return null;
  }
}

export default function TransparencyPage() {
  const reports = loadReports();
  const latest = reports[0];
  const forecast = loadAggregateForecast();
  const rent = loadRentMetrics();
  const budgetExceeded =
    rent &&
    typeof rent.actual30d === "number" &&
    typeof rent.budget30d === "number" &&
    rent.actual30d > rent.budget30d;

  return (
    <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6 lg:px-8">
      <header className="mb-10">
        <h1 className="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">
          Transparency Report
        </h1>
        <p className="mt-4 text-lg text-gray-700">
          Trust in a health-data platform depends on openness. We publish a
          quarterly transparency report covering government data requests,
          security incidents, uptime against our service-level objectives, and
          funding flows. Each report is generated from system data and can be
          reproduced from the public data snapshot and generator in this
          repository.
        </p>
      </header>

      <section aria-labelledby="latest-heading" className="mb-12">
        <h2
          id="latest-heading"
          className="text-2xl font-semibold text-gray-900"
        >
          Latest report
        </h2>

        {latest ? (
          <article className="mt-4 rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xl font-semibold text-gray-900">
                {latest.quarter} Transparency Report
              </h3>
              <p className="text-sm text-gray-600">
                Published{" "}
                <time dateTime={latest.publishedAt}>
                  {formatDate(latest.publishedAt)}
                </time>
              </p>
            </div>

            {latest.summary ? (
              <p className="mt-3 text-gray-700">{latest.summary}</p>
            ) : null}

            <dl className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Signed hash (SHA-256)
                </dt>
                <dd className="mt-1 break-all font-mono text-sm text-gray-900">
                  <abbr title={latest.hash} aria-label="Full signed hash">
                    {shortHash(latest.hash)}
                  </abbr>
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Report quarter
                </dt>
                <dd className="mt-1 text-sm text-gray-900">{latest.quarter}</dd>
              </div>
            </dl>

            <div className="mt-6 flex flex-wrap gap-3">
              <Link
                href={latest.markdownPath}
                className="inline-flex items-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
              >
                Read report (Markdown)
              </Link>
              {latest.pdfPath ? (
                <Link
                  href={latest.pdfPath}
                  className="inline-flex items-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
                >
                  Download PDF
                </Link>
              ) : null}
            </div>

            <div className="mt-6 rounded-md bg-gray-50 p-4">
              <h4 className="text-sm font-semibold text-gray-900">
                Reproduce this report
              </h4>
              <p className="mt-1 text-sm text-gray-700">
                The report is reproducible from the repository and the data
                snapshot. Verify the signed hash against the generated output.
              </p>
              <ul className="mt-2 space-y-1 text-sm">
                <li>
                  <Link
                    href={latest.snapshotPath}
                    className="text-blue-700 underline hover:text-blue-900"
                  >
                    Data snapshot
                  </Link>
                </li>
                <li>
                  <Link
                    href={latest.generatorPath}
                    className="text-blue-700 underline hover:text-blue-900"
                  >
                    Generator script
                  </Link>
                </li>
              </ul>
            </div>
          </article>
        ) : (
          <p className="mt-4 rounded-md border border-gray-200 bg-gray-50 p-4 text-gray-700">
            No transparency report has been published yet. Reports are generated
            quarterly from system data.
          </p>
        )}
      </section>

      <section aria-labelledby="liquidity-heading" className="mb-12">
        <h2
          id="liquidity-heading"
          className="text-2xl font-semibold text-gray-900"
        >
          Incentive pool liquidity forecast
        </h2>
        <p className="mt-2 text-gray-700">
          Aggregate forecast of the incentive pool across all funders, derived
          from open visit requests, pending payout intents, and challenge-window
          holds. Per-funder-pool forecasts are available to administrators only.
        </p>

        {forecast ? (
          <article className="mt-4 rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Committed liability (held and approved)
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatCurrency(forecast.committedLiability)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Expected liability (pending verifications)
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatCurrency(forecast.expectedLiability)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Projected balance in 14 days
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatCurrency(forecast.projectedBalance14d)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Projected time to depletion
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatDays(forecast.projectedDaysToDepletion)}
                </dd>
              </div>
            </dl>

            <div className="mt-6">
              <h3 className="text-sm font-semibold text-gray-900">
                Confidence band (14-day projection)
              </h3>
              <p className="mt-1 text-sm text-gray-700">
                Low {formatCurrency(forecast.confidenceBand14d.low)} · Expected{" "}
                {formatCurrency(forecast.confidenceBand14d.expected)} · High{" "}
                {formatCurrency(forecast.confidenceBand14d.high)}
              </p>
            </div>

            <div className="mt-6">
              <h3 className="text-sm font-semibold text-gray-900">
                Daily forecast
              </h3>
              <div className="mt-2 overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead>
                    <tr className="text-left text-gray-500">
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Date
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Inflow
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Outflow
                      </th>
                      <th scope="col" className="py-2 pr-4 font-medium">
                        Projected balance
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {forecast.daily.map((day) => (
                      <tr key={day.date}>
                        <td className="py-2 pr-4 text-gray-900">
                          <time dateTime={day.date}>{day.date}</time>
                        </td>
                        <td className="py-2 pr-4 text-gray-700">
                          {formatCurrency(day.inflow)}
                        </td>
                        <td className="py-2 pr-4 text-gray-700">
                          {formatCurrency(day.outflow)}
                        </td>
                        <td className="py-2 pr-4 text-gray-900">
                          {formatCurrency(day.projectedBalance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="mt-6 rounded-md bg-gray-50 p-4 text-sm text-gray-700">
              <p>
                <span className="font-semibold text-gray-900">
                  Depletion risk:
                </span>{" "}
                {forecast.depletionAlert
                  ? "Projected depletion within 14 days. Operators and funders have been alerted to top up the pool."
                  : "No depletion projected within the next 14 days."}
              </p>
              <p className="mt-2">
                <span className="font-semibold text-gray-900">
                  Back-test error:
                </span>{" "}
                Mean absolute percentage error of{" "}
                {(forecast.backtestMape * 100).toFixed(1)}% over the
                back-test window.
              </p>
            </div>
          </article>
        ) : (
          <p className="mt-4 rounded-md border border-gray-200 bg-gray-50 p-4 text-gray-700">
            No aggregate liquidity forecast is available yet.
          </p>
        )}
      </section>

      <section aria-labelledby="rent-heading" className="mb-12">
        <h2 id="rent-heading" className="text-2xl font-semibold text-gray-900">
          Soroban storage rent &amp; TTL-extension spend
        </h2>
        <p className="mt-2 text-gray-700">
          Persistent contract storage on Soroban pays rent, and TTL extension
          costs grow with the number of attestations. We publish the modeled
          forecast alongside actual spend tracked from the indexers, and compare
          the trailing 30-day burn against the published budget.
        </p>

        {rent ? (
          <div className="mt-4 rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
            {budgetExceeded ? (
              <p
                role="alert"
                className="mb-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm font-medium text-red-800"
              >
                30-day storage-rent burn exceeds the published budget.
              </p>
            ) : null}

            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Actual spend (trailing 30 days)
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatAmount(rent.actual30d, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Forecast spend (30 days)
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatAmount(rent.forecast30d, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  30-day budget
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatAmount(rent.budget30d, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Modeled monthly forecast
                </dt>
                <dd className="mt-1 text-lg font-semibold text-gray-900">
                  {formatAmount(rent.forecastMonthly, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Rent fees
                </dt>
                <dd className="mt-1 text-sm text-gray-900">
                  {formatAmount(rent.rentFees, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  TTL-extension fees
                </dt>
                <dd className="mt-1 text-sm text-gray-900">
                  {formatAmount(rent.ttlExtensionFees, rent.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  Modeled card count
                </dt>
                <dd className="mt-1 text-sm text-gray-900">
                  {formatCount(rent.cards)}
                </dd>
              </div>
              <div>
                <dt className="text-sm font-medium text-gray-500">
                  TTL strategy
                </dt>
                <dd className="mt-1 text-sm text-gray-900">
                  {rent.strategy ?? "—"}
                </dd>
              </div>
            </dl>

            <p className="mt-4 text-xs text-gray-500">
              {rent.generatedAt ? (
                <>
                  Metrics generated{" "}
                  <time dateTime={rent.generatedAt}>
                    {formatDate(rent.generatedAt)}
                  </time>
                  .{" "}
                </>
              ) : null}
              {rent.source ? <>Source: {rent.source}. </> : null}
              See the capacity model documentation for assumptions and the
              comparison of eager versus on-read TTL extension strategies.
            </p>
          </div>
        ) : (
          <p className="mt-4 rounded-md border border-gray-200 bg-gray-50 p-4 text-gray-700">
            Storage-rent metrics have not been published yet. Figures are
            generated from the capacity model and indexer fee data.
          </p>
        )}
      </section>

      <section aria-labelledby="privacy-heading" className="mb-12">
        <h2 id="privacy-heading" className="text-2xl font-semibold text-gray-900">
          Privacy protections
        </h2>
        <ul className="mt-4 list-disc space-y-2 pl-6 text-gray-700">
          <li>
            Legal requests are reported only in aggregate counts by category and
            outcome. Individual requests, requesters, and affected accounts are
            never disclosed.
          </li>
          <li>
            Security incidents are reported at the aggregate level (counts,
            severity, and remediation status). No personal health information
            (PHI) or individual incident details are included.
          </li>
          <li>
            Small-count suppression is applied so that aggregated figures cannot
            be used to re-identify individuals.
          </li>
          <li>
            Uptime and SLO results are reported as aggregate measurements against
            published objectives.
          </li>
        </ul>
      </section>

      <section aria-labelledby="previous-heading">
        <h2
          id="previous-heading"
          className="text-2xl font-semibold text-gray-900"
        >
          Previous quarters
        </h2>
        {reports.length > 1 ? (
          <ul className="mt-4 divide-y divide-gray-200 rounded-lg border border-gray-200 bg-white">
            {reports.slice(1).map((report) => (
              <li
                key={report.slug}
                className="flex flex-wrap items-center justify-between gap-2 p-4"
              >
                <div>
                  <Link
                    href={report.markdownPath}
                    className="font-medium text-blue-700 underline hover:text-blue-900"
                  >
                    {report.quarter} Transparency Report
                  </Link>
                  <p className="text-sm text-gray-600">
                    Published{" "}
                    <time dateTime={report.publishedAt}>
                      {formatDate(report.publishedAt)}
                    </time>
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs font-medium text-gray-500">
                    Signed hash
                  </p>
                  <p className="break-all font-mono text-xs text-gray-900">
                    <abbr title={report.hash} aria-label="Full signed hash">
                      {shortHash(report.hash)}
                    </abbr>
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 text-gray-700">
            No previous quarterly reports are available yet.
          </p>
        )}
      </section>
    </main>
  );
}