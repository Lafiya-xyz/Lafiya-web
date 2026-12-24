/**
 * RED/USE service metrics with exemplars (issue #1080).
 *
 * A dependency-free, in-process metrics layer that emits:
 *  - RED metrics (Rate, Errors, Duration) per route, job, outbox handler and
 *    provider client.
 *  - USE metrics (Utilisation, Saturation, Errors) for DB pools and queues.
 *
 * Design constraints:
 *  - Low-cardinality labels only. Label values are validated against a
 *    closed allowlist per label key; an ID-shaped value (uuid, numeric id,
 *    long opaque token) is rejected so a route param can never explode the
 *    series count. `assertLowCardinality` is the guard the test suite calls.
 *  - Histogram buckets carry exemplars: the trace id of the observation that
 *    landed in the bucket, so a dashboard can jump from a bucket to its trace.
 *  - Export is OTLP/HTTP JSON with batching and a serverless flush hook.
 *
 * PHI-safe: only route/job/provider names, a coarse outcome and a duration
 * are ever emitted. No card id, capability token, record hash or patient
 * field may be used as a label value.
 */

export type MetricKind = "counter" | "histogram" | "gauge";

/** Closed set of label keys. Adding a key here is a deliberate act. */
export const ALLOWED_LABEL_KEYS = [
  "route",
  "job",
  "handler",
  "provider",
  "pool",
  "queue",
  "method",
  "status",
  "outcome",
  "operation",
] as const;

export type LabelKey = (typeof ALLOWED_LABEL_KEYS)[number];

export type Labels = Partial<Record<LabelKey, string>>;

/** Label keys whose values must never look like an identifier. */
const ID_SHAPED = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^\d+$/, // bare numeric id
  /^[A-Za-z0-9_-]{24,}$/, // long opaque token / hash
];

/** True when `value` looks like an identifier rather than a low-cardinality label. */
export function isIdShaped(value: string): boolean {
  return ID_SHAPED.some((re) => re.test(value));
}

/**
 * Cardinality guard. Throws when a label key is not in the allowlist or when
 * its value is ID-shaped. Called on every observation and directly by the
 * cardinality guard test.
 */
export function assertLowCardinality(labels: Labels): void {
  for (const [key, value] of Object.entries(labels)) {
    if (value === undefined) continue;
    if (!(ALLOWED_LABEL_KEYS as readonly string[]).includes(key)) {
      throw new Error(`metrics: label key "${key}" is not allowlisted`);
    }
    if (isIdShaped(value)) {
      throw new Error(
        `metrics: label "${key}" has an ID-shaped value; use a low-cardinality label`,
      );
    }
  }
}

/** Stable, sorted label string used as the series key. */
export function labelKey(labels: Labels): string {
  return Object.entries(labels)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

/** Default latency buckets in milliseconds; the last bucket is +Inf. */
export const DEFAULT_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
] as const;

export interface Exemplar {
  /** Trace id of the observation that landed in this bucket. */
  traceId: string;
  /** Observation value (ms for histograms). */
  value: number;
  /** Unix epoch milliseconds. */
  timestampMs: number;
}

interface Series {
  labels: Labels;
  kind: MetricKind;
  /** Counter/gauge value. */
  value: number;
  /** Histogram cumulative bucket counts, aligned with `buckets` (+Inf last). */
  buckets: number[];
  /** Exemplar per bucket index (last observation that landed there). */
  exemplars: (Exemplar | null)[];
  count: number;
  sum: number;
}

export interface MetricFamily {
  name: string;
  kind: MetricKind;
  unit: string;
  description: string;
  buckets?: readonly number[];
  series: Map<string, Series>;
}

const families = new Map<string, MetricFamily>();

function family(
  name: string,
  kind: MetricKind,
  unit: string,
  description: string,
  buckets?: readonly number[],
): MetricFamily {
  let f = families.get(name);
  if (!f) {
    f = { name, kind, unit, description, buckets, series: new Map() };
    families.set(name, f);
  }
  return f;
}

function seriesFor(f: MetricFamily, labels: Labels): Series {
  const key = labelKey(labels);
  let s = f.series.get(key);
  if (!s) {
    const bucketCount = f.buckets ? f.buckets.length + 1 : 0;
    s = {
      labels,
      kind: f.kind,
      value: 0,
      buckets: new Array(bucketCount).fill(0),
      exemplars: new Array(bucketCount).fill(null),
      count: 0,
      sum: 0,
    };
    f.series.set(key, s);
  }
  return s;
}

/** Increment a counter. */
export function incrementCounter(
  name: string,
  labels: Labels,
  by = 1,
  description = "",
): void {
  assertLowCardinality(labels);
  const f = family(name, "counter", "1", description);
  seriesFor(f, labels).value += by;
}

/** Set a gauge (utilisation, saturation, queue depth). */
export function setGauge(
  name: string,
  labels: Labels,
  value: number,
  description = "",
): void {
  assertLowCardinality(labels);
  const f = family(name, "gauge", "1", description);
  seriesFor(f, labels).value = value;
}

/** Record a histogram observation, attaching `traceId` as the bucket exemplar. */
export function observeHistogram(
  name: string,
  labels: Labels,
  value: number,
  traceId: string | null = null,
  buckets: readonly number[] = DEFAULT_BUCKETS_MS,
  description = "",
): void {
  assertLowCardinality(labels);
  const f = family(name, "histogram", "ms", description, buckets);
  const s = seriesFor(f, labels);
  s.count++;
  s.sum += value;
  const idx = buckets.findIndex((bound) => value <= bound);
  const bucketIndex = idx === -1 ? buckets.length : idx;
  for (let i = bucketIndex; i < s.buckets.length; i++) s.buckets[i]++;
  if (traceId) {
    s.exemplars[bucketIndex] = { traceId, value, timestampMs: Date.now() };
  }
}

// ─── RED helpers ────────────────────────────────────────────────────────────

export type RedTarget =
  | { route: string }
  | { job: string }
  | { handler: string }
  | { provider: string };

function targetLabels(target: RedTarget): Labels {
  return target as Labels;
}

/** Record one RED observation: request count, error count and duration. */
export function observeRed(
  target: RedTarget,
  durationMs: number,
  ok: boolean,
  traceId: string | null = null,
): void {
  const labels = targetLabels(target);
  incrementCounter("lafiya_red_requests_total", labels, 1, "RED request count");
  if (!ok) {
    incrementCounter("lafiya_red_errors_total", labels, 1, "RED error count");
  }
  observeHistogram(
    "lafiya_red_duration_ms",
    labels,
    durationMs,
    traceId,
    DEFAULT_BUCKETS_MS,
    "RED request duration",
  );
}

// ─── USE helpers ────────────────────────────────────────────────────────────

/** Record USE metrics for a DB pool or queue. */
export function observeUse(
  target: { pool: string } | { queue: string },
  sample: { utilisation: number; saturation: number; errors?: number },
): void {
  const labels = target as Labels;
  setGauge("lafiya_use_utilisation", labels, sample.utilisation, "USE utilisation");
  setGauge("lafiya_use_saturation", labels, sample.saturation, "USE saturation");
  if (sample.errors !== undefined) {
    incrementCounter("lafiya_use_errors_total", labels, sample.errors, "USE errors");
  }
}

// ─── OTLP export ────────────────────────────────────────────────────────────

interface OtlpValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
}

function otlpAttributes(labels: Labels) {
  return Object.entries(labels)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ({ key: k, value: { stringValue: v as string } }));
}

/** Serialise all families to an OTLP/HTTP JSON metrics payload. */
export function toOtlpPayload(nowMs = Date.now()): Record<string, unknown> {
  const metrics: Record<string, unknown>[] = [];
  for (const f of families.values()) {
    const dataPoints: Record<string, unknown>[] = [];
    for (const s of f.series.values()) {
      const attrs = otlpAttributes(s.labels);
      if (f.kind === "histogram") {
        const bounds = f.buckets ?? DEFAULT_BUCKETS_MS;
        const bucketCounts = s.buckets.map((c) => String(c));
        const explicitBounds = bounds.map((b) => b);
        const exemplars = s.exemplars
          .map((e) =>
            e
              ? {
                  timeUnixNano: String(e.timestampMs * 1_000_000),
                  asDouble: e.value,
                  traceId: e.traceId,
                }
              : null,
          )
          .filter((e): e is NonNullable<typeof e> => e !== null);
        dataPoints.push({
          attributes: attrs,
          startTimeUnixNano: String(nowMs * 1_000_000),
          timeUnixNano: String(nowMs * 1_000_000),
          count: String(s.count),
          sum: s.sum,
          bucketCounts,
          explicitBounds,
          ...(exemplars.length ? { exemplars } : {}),
        });
      } else {
        const value: OtlpValue =
          f.kind === "counter"
            ? { intValue: String(s.value) }
            : { doubleValue: s.value };
        dataPoints.push({
          attributes: attrs,
          startTimeUnixNano: String(nowMs * 1_000_000),
          timeUnixNano: String(nowMs * 1_000_000),
          ...(f.kind === "counter" ? { asInt: String(s.value) } : { asDouble: s.value }),
          value,
        });
      }
    }
    metrics.push({
      name: f.name,
      unit: f.unit,
      description: f.description,
      [f.kind === "histogram"
        ? "histogram"
        : f.kind === "counter"
          ? "sum"
          : "gauge"]: { dataPoints },
    });
  }
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "lafiya-web" } }],
        },
        scopeMetrics: [{ scope: { name: "lafiya-web" }, metrics }],
      },
    ],
  };
}

/** Reset all in-process metrics (tests only). */
export function resetMetrics(): void {
  families.clear();
}

// ─── Batching + serverless flush ────────────────────────────────────────────

const pending: Record<string, unknown>[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;

/** Queue the current snapshot for OTLP export; flushes on a short timer. */
export function enqueueExport(nowMs = Date.now()): void {
  pending.push(toOtlpPayload(nowMs));
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushMetrics();
  }, 1_000);
  // Do not keep the event loop alive for a pending flush.
  if (typeof flushTimer === "object" && "unref" in flushTimer) flushTimer.unref();
}

/**
 * Flush queued snapshots to the OTLP endpoint. Safe to call from a serverless
 * handler's `after()`/`waitUntil` hook; concurrent calls coalesce.
 */
export async function flushMetrics(): Promise<void> {
  if (flushing) return flushing;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  if (!endpoint || pending.length === 0) return;
  const batch = pending.splice(0, pending.length);
  flushing = (async () => {
    try {
      await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch.length === 1 ? batch[0] : { resourceMetrics: batch.flatMap((b) => (b.resourceMetrics as unknown[]) ?? []) }),
      });
    } catch {
      // Metrics export must never break a request path.
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}
