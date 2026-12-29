import { NextRequest, NextResponse } from 'next/server';
import { BoundedMap } from '@/lib/bounded-map';

export const runtime = 'nodejs';

const MAX_BODY_BYTES = 2048;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;

const ROUTE_CLASSES = ['card', 'profile', 'auth', 'marketing'] as const;
const METRICS = ['LCP', 'INP', 'CLS', 'TTFB'] as const;
const CONNECTION_TYPES = ['slow-2g', '2g', '3g', '4g'] as const;
const MEMORY_BUCKETS = ['low', 'mid', 'high'] as const;
const INTERACTION_TYPES = [
  'keyboard',
  'pointer',
  'tap',
  'click',
  'input',
  'scroll',
  'other',
] as const;

type RouteClass = (typeof ROUTE_CLASSES)[number];
type Metric = (typeof METRICS)[number];
type ConnectionType = (typeof CONNECTION_TYPES)[number];
type MemoryBucket = (typeof MEMORY_BUCKETS)[number];
type InteractionType = (typeof INTERACTION_TYPES)[number];

// Stable, PHI-free selector labels. Anything outside this allowlist is rejected
// so free-form text (names, emails, phone numbers, notes) can never reach RUM.
const SELECTOR_LABELS = [
  'tag-input',
  'medication-add',
  'medication-name',
  'contact-list',
  'contact-row',
  'contact-reorder',
  'allergy-input',
  'profile-form',
  'unknown',
] as const;

type SelectorLabel = (typeof SELECTOR_LABELS)[number];

// Coarse PHI heuristics: emails, phone-like digit runs, and long free-text
// strings. Applied to every string field before it is accepted.
const PHI_PATTERNS: readonly RegExp[] = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  /\+?\d[\d\s().-]{6,}\d/,
  /\b\d{3}-\d{2}-\d{4}\b/,
];

interface VitalsPayload {
  routeClass: RouteClass;
  metric: Metric;
  value: number;
  connection: ConnectionType | 'unknown';
  memory: MemoryBucket | 'unknown';
  interactionType?: InteractionType;
  selectorLabel?: SelectorLabel;
}

interface AggregationBucket {
  day: string;
  routeClass: RouteClass;
  metric: Metric;
  interactionType?: InteractionType;
  samples: number[];
}

// Both stores are bounded: rate-limit keys by IP cardinality, aggregation
// buckets by day x route class x metric, and samples per bucket so a single
// hot bucket cannot grow for the instance lifetime.
const RATE_LIMIT_STORE_MAX = 10_000;
const AGGREGATION_BUCKETS_MAX = 256;
const MAX_SAMPLES_PER_BUCKET = 1_000;
const rateLimitStore = new BoundedMap<string, number[]>(RATE_LIMIT_STORE_MAX);
const aggregationStore = new BoundedMap<string, AggregationBucket>(AGGREGATION_BUCKETS_MAX);

function isRouteClass(value: unknown): value is RouteClass {
  return typeof value === 'string' && (ROUTE_CLASSES as readonly string[]).includes(value);
}

function isMetric(value: unknown): value is Metric {
  return typeof value === 'string' && (METRICS as readonly string[]).includes(value);
}

function isConnectionType(value: unknown): value is ConnectionType | 'unknown' {
  return value === 'unknown' || (typeof value === 'string' && (CONNECTION_TYPES as readonly string[]).includes(value));
}

function isMemoryBucket(value: unknown): value is MemoryBucket | 'unknown' {
  return value === 'unknown' || (typeof value === 'string' && (MEMORY_BUCKETS as readonly string[]).includes(value));
}

function isInteractionType(value: unknown): value is InteractionType {
  return typeof value === 'string' && (INTERACTION_TYPES as readonly string[]).includes(value);
}

function isSelectorLabel(value: unknown): value is SelectorLabel {
  return typeof value === 'string' && (SELECTOR_LABELS as readonly string[]).includes(value);
}

function containsPhi(value: string): boolean {
  return PHI_PATTERNS.some((pattern) => pattern.test(value));
}

function hasPhiInRaw(raw: unknown): boolean {
  if (typeof raw === 'string') return containsPhi(raw);
  if (Array.isArray(raw)) return raw.some(hasPhiInRaw);
  if (typeof raw === 'object' && raw !== null) {
    return Object.values(raw as Record<string, unknown>).some(hasPhiInRaw);
  }
  return false;
}

function parsePayload(raw: unknown): VitalsPayload | null {
  if (typeof raw !== 'object' || raw === null) return null;
  if (hasPhiInRaw(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (!isRouteClass(candidate.routeClass)) return null;
  if (!isMetric(candidate.metric)) return null;
  if (typeof candidate.value !== 'number' || !Number.isFinite(candidate.value) || candidate.value < 0) return null;
  if (!isConnectionType(candidate.connection)) return null;
  if (!isMemoryBucket(candidate.memory)) return null;

  const payload: VitalsPayload = {
    routeClass: candidate.routeClass,
    metric: candidate.metric,
    value: candidate.value,
    connection: candidate.connection,
    memory: candidate.memory,
  };

  if (candidate.interactionType !== undefined) {
    if (!isInteractionType(candidate.interactionType)) return null;
    payload.interactionType = candidate.interactionType;
  }
  if (candidate.selectorLabel !== undefined) {
    if (!isSelectorLabel(candidate.selectorLabel)) return null;
    payload.selectorLabel = candidate.selectorLabel;
  }
  // INP samples must be attributable to an interaction type.
  if (payload.metric === 'INP' && payload.interactionType === undefined) return null;

  return payload;
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const timestamps = rateLimitStore.get(key) ?? [];
  const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    rateLimitStore.set(key, recent);
    return true;
  }
  recent.push(now);
  rateLimitStore.set(key, recent);
  return false;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function recordSample(payload: VitalsPayload): void {
  const day = new Date().toISOString().slice(0, 10);
  const interactionSuffix = payload.interactionType ? `:${payload.interactionType}` : '';
  const key = `${day}:${payload.routeClass}:${payload.metric}${interactionSuffix}`;
  const bucket = aggregationStore.get(key) ?? {
    day,
    routeClass: payload.routeClass,
    metric: payload.metric,
    interactionType: payload.interactionType,
    samples: [],
  };
  bucket.samples.push(payload.value);
  if (bucket.samples.length > MAX_SAMPLES_PER_BUCKET) bucket.samples.shift();
  aggregationStore.set(key, bucket);
}

function p75ByRouteClass(): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  for (const bucket of aggregationStore.values()) {
    result[bucket.routeClass] = result[bucket.routeClass] ?? {};
    result[bucket.routeClass][bucket.metric] = percentile(bucket.samples, 75);
  }
  return result;
}

function p75InpByInteractionType(): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  for (const bucket of aggregationStore.values()) {
    if (bucket.metric !== 'INP' || !bucket.interactionType) continue;
    result[bucket.routeClass] = result[bucket.routeClass] ?? {};
    result[bucket.routeClass][bucket.interactionType] = percentile(bucket.samples, 75);
  }
  return result;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'payload too large' }, { status: 413 });
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
  if (isRateLimited(ip)) {
    return NextResponse.json({ error: 'rate limited' }, { status: 429 });
  }

  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'payload too large' }, { status: 413 });
    }
    raw = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: 'invalid payload' }, { status: 400 });
  }

  const payload = parsePayload(raw);
  if (!payload) {
    return NextResponse.json({ error: 'invalid payload' }, { status: 400 });
  }

  recordSample(payload);
  return new NextResponse(null, { status: 204 });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    p75: p75ByRouteClass(),
    inpP75ByInteractionType: p75InpByInteractionType(),
  });
}
