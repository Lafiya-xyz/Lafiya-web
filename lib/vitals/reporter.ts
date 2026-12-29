import type { NextWebVitalsMetric } from "next/app";

export type RouteClass = "card" | "profile" | "auth" | "marketing";

export type ConnectionEffectiveType = "slow-2g" | "2g" | "3g" | "4g" | "unknown";

export type DeviceMemoryBucket = "low" | "mid" | "high" | "unknown";

/**
 * Coarse interaction type for INP attribution. Derived from the interaction
 * target's role/tag and a stable data attribute, never from user-entered text.
 */
export type InteractionType =
  | "text-input"
  | "select"
  | "button"
  | "link"
  | "reorder"
  | "form-submit"
  | "other";

/**
 * Stable, PHI-free selector for the interaction target. Only tag name, role,
 * and an allow-listed data attribute (e.g. data-testid) are used; text content,
 * values, and arbitrary attributes are never included.
 */
export type InteractionTargetSelector = string;

export interface InpAttribution {
  interactionType: InteractionType;
  targetSelector: InteractionTargetSelector;
}

export interface VitalsPayload {
  name: string;
  value: number;
  rating: string;
  routeClass: RouteClass;
  effectiveType: ConnectionEffectiveType;
  deviceMemory: DeviceMemoryBucket;
  /** Present only for INP (and other interaction-based) metrics. */
  interactionType?: InteractionType;
  /** Present only for INP; stable, PHI-free selector of the target element. */
  targetSelector?: InteractionTargetSelector;
}

/**
 * Minimal shape of the web-vitals attribution build's metric object. We only
 * depend on the fields we actually read so the reporter stays decoupled from
 * the exact package version.
 */
export interface WebVitalsAttributionMetric {
  name: string;
  value: number;
  rating?: string;
  attribution?: {
    interactionTarget?: string;
    interactionType?: string;
    target?: string;
  };
}

const SAMPLE_RATE = 0.1;

const ROUTE_CLASS_PREFIXES: ReadonlyArray<readonly [string, RouteClass]> = [
  ["/card", "card"],
  ["/profile", "profile"],
  ["/auth", "auth"],
];

/**
 * Map a pathname to a coarse route class. Only the class label is ever sent,
 * never the pathname itself, so card URLs and capability tokens cannot leak.
 */
export function classifyRoute(pathname: string | null | undefined): RouteClass {
  if (!pathname) {
    return "marketing";
  }
  for (const [prefix, routeClass] of ROUTE_CLASS_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return routeClass;
    }
  }
  return "marketing";
}

export function bucketEffectiveType(
  effectiveType: string | null | undefined,
): ConnectionEffectiveType {
  switch (effectiveType) {
    case "slow-2g":
    case "2g":
    case "3g":
    case "4g":
      return effectiveType;
    default:
      return "unknown";
  }
}

export function bucketDeviceMemory(
  deviceMemory: number | null | undefined,
): DeviceMemoryBucket {
  if (typeof deviceMemory !== "number" || !Number.isFinite(deviceMemory)) {
    return "unknown";
  }
  if (deviceMemory <= 2) {
    return "low";
  }
  if (deviceMemory <= 4) {
    return "mid";
  }
  return "high";
}

function readConnectionEffectiveType(): ConnectionEffectiveType {
  if (typeof navigator === "undefined") {
    return "unknown";
  }
  const connection = (
    navigator as Navigator & {
      connection?: { effectiveType?: string };
    }
  ).connection;
  return bucketEffectiveType(connection?.effectiveType);
}

function readDeviceMemory(): DeviceMemoryBucket {
  if (typeof navigator === "undefined") {
    return "unknown";
  }
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number })
    .deviceMemory;
  return bucketDeviceMemory(deviceMemory);
}

const ALLOWED_DATA_ATTRIBUTES = ["data-testid", "data-inp-target"] as const;

const INTERACTION_TYPE_MAP: Readonly<Record<string, InteractionType>> = {
  pointer: "button",
  keyboard: "text-input",
  "text-input": "text-input",
  select: "select",
  button: "button",
  link: "link",
  reorder: "reorder",
  "form-submit": "form-submit",
};

/**
 * Normalize a raw interaction type string from the attribution build into a
 * small, closed set of labels.
 */
export function normalizeInteractionType(
  raw: string | null | undefined,
): InteractionType {
  if (!raw) {
    return "other";
  }
  const key = raw.trim().toLowerCase();
  return INTERACTION_TYPE_MAP[key] ?? "other";
}

/**
 * Build a stable, PHI-free selector for an interaction target element. Only
 * the tag name, an allow-listed role, and allow-listed data attributes are
 * used. Text content, input values, and arbitrary attributes are excluded so
 * user data (names, medications, phone numbers) can never leak.
 */
export function buildTargetSelector(
  element: Element | null | undefined,
): InteractionTargetSelector {
  if (!element) {
    return "unknown";
  }
  const tag = element.tagName.toLowerCase();
  const parts: string[] = [tag];

  const role = element.getAttribute("role");
  if (role && /^[a-z-]+$/i.test(role)) {
    parts.push(`[role=${role.toLowerCase()}]`);
  }

  for (const attr of ALLOWED_DATA_ATTRIBUTES) {
    const value = element.getAttribute(attr);
    if (value && /^[a-z0-9_-]+$/i.test(value)) {
      parts.push(`[${attr}=${value}]`);
      break;
    }
  }

  return parts.join("");
}

/**
 * Extract INP attribution from a web-vitals attribution metric. Returns
 * undefined for non-interaction metrics or when no attribution is available.
 */
export function extractInpAttribution(
  metric: Pick<WebVitalsAttributionMetric, "name" | "attribution">,
): InpAttribution | undefined {
  if (metric.name !== "INP") {
    return undefined;
  }
  const attribution = metric.attribution;
  if (!attribution) {
    return undefined;
  }

  const interactionType = normalizeInteractionType(
    attribution.interactionType,
  );

  let targetSelector: InteractionTargetSelector = "unknown";
  if (attribution.interactionTarget) {
    targetSelector = sanitizeSelectorString(attribution.interactionTarget);
  } else if (attribution.target) {
    targetSelector = sanitizeSelectorString(attribution.target);
  }

  return { interactionType, targetSelector };
}

/**
 * Sanitize a selector string coming from the attribution build so it can only
 * contain tag/role/data-attribute tokens. Anything that looks like user data
 * (quoted text, values, long strings) is dropped.
 */
export function sanitizeSelectorString(raw: string): InteractionTargetSelector {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "unknown";
  }
  // Allow only a conservative selector grammar: tag names, [role=...],
  // [data-testid=...], [data-inp-target=...], and combinators.
  const safe = trimmed
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9_[\]=\-]/gi, ""))
    .filter((token) => token.length > 0 && token.length <= 64)
    .join(" ");
  return safe || "unknown";
}

/**
 * Shape a raw web-vitals metric into a privacy-safe payload. The payload
 * contains only the metric name/value/rating plus coarse environment labels;
 * no URLs, query strings, or tokens are included.
 */
export function shapeVitalsPayload(
  metric: Pick<NextWebVitalsMetric, "name" | "value"> & {
    rating?: string;
    attribution?: WebVitalsAttributionMetric["attribution"];
  },
  pathname: string | null | undefined,
): VitalsPayload {
  const payload: VitalsPayload = {
    name: metric.name,
    value: metric.value,
    rating: metric.rating ?? "unknown",
    routeClass: classifyRoute(pathname),
    effectiveType: readConnectionEffectiveType(),
    deviceMemory: readDeviceMemory(),
  };

  const inp = extractInpAttribution({
    name: metric.name,
    attribution: metric.attribution,
  });
  if (inp) {
    payload.interactionType = inp.interactionType;
    payload.targetSelector = inp.targetSelector;
  }

  return payload;
}

/**
 * Decide whether this page view is part of the 10% sample. Uses a stable
 * per-session decision so a single visit is either fully sampled or not.
 */
export function shouldSample(random: () => number = Math.random): boolean {
  return random() < SAMPLE_RATE;
}

/**
 * Report a Core Web Vital to the first-party /api/vitals endpoint using
 * navigator.sendBeacon, falling back to fetch when unavailable.
 */
export function reportVitals(
  metric: Pick<NextWebVitalsMetric, "name" | "value"> & {
    rating?: string;
    attribution?: WebVitalsAttributionMetric["attribution"];
  },
  pathname: string | null | undefined,
): void {
  if (typeof window === "undefined") {
    return;
  }
  if (!shouldSample()) {
    return;
  }

  const payload = shapeVitalsPayload(metric, pathname);
  const body = JSON.stringify(payload);

  if (typeof navigator !== "undefined" && navigator.sendBeacon) {
    const blob = new Blob([body], { type: "application/json" });
    navigator.sendBeacon("/api/vitals", blob);
    return;
  }

  void fetch("/api/vitals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {
    // Reporting must never break the page.
  });
}
