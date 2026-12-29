import * as Sentry from "@sentry/nextjs";

import { isDomainError } from "../errors/domain-error";

export type LogLevel = "debug" | "info" | "warn" | "error";

// Log level hierarchy: debug < info < warn < error
const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

let currentLogLevel: LogLevel = (
  process.env.NODE_ENV === "production" ? "warn" : "debug"
) as LogLevel;

export function setLogLevel(level: LogLevel): void {
  currentLogLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLogLevel;
}

function shouldLog(level: LogLevel): boolean {
  return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[currentLogLevel];
}

/**
 * Typed log event schema.
 *
 * Every structured log must declare one of these event names and the
 * required fields below. Free-form objects are rejected at compile time
 * because `LogEvent` is a discriminated union keyed on `event`.
 *
 * PHI-safe: only coarse, non-identifying fields are permitted. Never add
 * patient identifiers, capability tokens, or raw request bodies here.
 */
export type RouteClass =
  | "public"
  | "authenticated"
  | "emergency"
  | "internal"
  | "webhook";

export type Outcome = "success" | "failure" | "partial";

interface LogEventBase {
  /** Coarse route classification — never the raw path or query string. */
  route_class: RouteClass;
  outcome: Outcome;
  /** Wall-clock duration of the operation in milliseconds. */
  duration_ms: number;
}

export interface CardViewEvent extends LogEventBase {
  event: "card_view";
}

export interface CardCreateEvent extends LogEventBase {
  event: "card_create";
}

export interface CardUpdateEvent extends LogEventBase {
  event: "card_update";
}

export interface AuthEvent extends LogEventBase {
  event: "auth";
}

export interface ApiRequestEvent extends LogEventBase {
  event: "api_request";
}

export interface JobRunEvent extends LogEventBase {
  event: "job_run";
}

export interface ErrorEvent extends LogEventBase {
  event: "error";
}

/**
 * Issue #1020: a Server Action was rejected because the caller runs a
 * previous deployment. Counted per (old, new) build pair; build IDs are
 * public deploy identifiers, not user data.
 */
export interface VersionSkewEvent extends LogEventBase {
  event: "version_skew";
  from_build_id: string;
  to_build_id: string;
}

export type LogEvent =
  | CardViewEvent
  | CardCreateEvent
  | CardUpdateEvent
  | AuthEvent
  | ApiRequestEvent
  | JobRunEvent
  | ErrorEvent
  | VersionSkewEvent;

export type LogEventName = LogEvent["event"];

/**
 * Sampling policy: fraction of matching events that are emitted.
 *
 * High-volume success logs (e.g. card views) are sampled aggressively to
 * bound cost and privacy surface, while failures and warnings are always
 * kept. Values are per-event and per-level; the most specific match wins.
 */
export interface SamplingPolicy {
  /** Default sampling rate applied to all events at a given level. */
  byLevel: Record<LogLevel, number>;
  /** Per-event overrides, e.g. 1% sampling for card-view success. */
  byEvent: Partial<Record<LogEventName, number>>;
}

export const DEFAULT_SAMPLING: SamplingPolicy = {
  byLevel: {
    debug: 0.1,
    info: 0.1,
    warn: 1,
    error: 1,
  },
  byEvent: {
    // Card views are the highest-volume success path — keep 1%.
    card_view: 0.01,
  },
};

let samplingPolicy: SamplingPolicy = DEFAULT_SAMPLING;

export function setSamplingPolicy(policy: SamplingPolicy): void {
  samplingPolicy = policy;
}

export function getSamplingPolicy(): SamplingPolicy {
  return samplingPolicy;
}

/**
 * Resolves the sampling rate for an event. Failures are never sampled away:
 * any non-success outcome is always emitted so incidents stay observable.
 */
export function getSamplingRate(
  event: LogEventName,
  level: LogLevel,
  outcome: Outcome,
): number {
  if (outcome !== "success") {
    return 1;
  }
  const byEvent = samplingPolicy.byEvent[event];
  if (typeof byEvent === "number") {
    return byEvent;
  }
  return samplingPolicy.byLevel[level] ?? 1;
}

/**
 * Decides whether an event should be emitted given a sampling rate.
 * `random` is injectable so sampling can be tested deterministically.
 */
export function shouldSample(
  rate: number,
  random: () => number = Math.random,
): boolean {
  if (rate >= 1) {
    return true;
  }
  if (rate <= 0) {
    return false;
  }
  return random() < rate;
}

/**
 * Retention policy per sink. Documented here so the platform settings and
 * the code stay in sync. See README for the operator-facing summary.
 *
 * - Vercel (stdout/console): 7 days — platform log drain retention.
 * - Sentry: 30 days — error/event retention on the team plan.
 * - Supabase (Postgres logs): 7 days — default log retention window.
 */
export const RETENTION_DAYS: Record<"vercel" | "sentry" | "supabase", number> = {
  vercel: 7,
  sentry: 30,
  supabase: 7,
};

// `JSON.stringify` throws on BigInt (e.g. a ledger number in log context),
// which would otherwise turn a log call into a thrown error for its caller.
function stringifyLogPayload(payload: unknown): string {
  return JSON.stringify(payload, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

/**
 * Hard Rule: Patient health-data fields and authentication credentials
 * must NEVER be logged.
 *
 * The following emergency data model and auth fields are explicitly redacted:
 * - name, age, dateOfBirth/date_of_birth, dob
 * - language, photoUrl/photo_url
 * - bloodGroup/blood_group, genotype
 * - allergies, medications, chronicConditions/chronic_conditions
 * - emergencyContacts/emergency_contacts, phone, relationship
 * - email, password
 * - internal user/record/card identifiers and record commitments
 */
export const SENSITIVE_KEYS = new Set([
  "name",
  "age",
  "dateofbirth",
  "date_of_birth",
  "dob",
  "language",
  "photourl",
  "photo_url",
  "bloodgroup",
  "blood_group",
  "genotype",
  "allergies",
  "medications",
  "chronicconditions",
  "chronic_conditions",
  "emergencycontacts",
  "emergency_contacts",
  "phone",
  "relationship",
  "email",
  "password",
  "user_id",
  "userid",
  "record_id",
  "recordid",
  "record_hash",
  "recordhash",
  "card_id",
  "cardid",
  "card_public_id",
  "cardpublicid",
  "commitment",
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "xapikey",
  "api_key",
  "access_token",
  "refresh_token",
  "service_role_key",
  "secret",
  "token",
  "capability",
]);

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const UUID_REGEX =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const HASH_REGEX = /\b[0-9a-f]{64}\b/gi;
const CAPABILITY_REGEX = /\blafiya_e1_[A-Za-z0-9_-]{43}\b/g;
const BEARER_TOKEN_REGEX = /\bBearer\s+[^\s,;]+/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const STELLAR_SECRET_REGEX = /\bS[A-Z2-7]{55}\b/g;
const PHONE_REGEX = /(?<![A-Za-z0-9])\+?[1-9]\d{7,14}(?![A-Za-z0-9])/g;
const DATE_OF_BIRTH_REGEX =
  /\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g;

/** Redacts any raw email addresses found in strings. */
export function redactString(val: string): string {
  return val
    .replace(EMAIL_REGEX, "[REDACTED_EMAIL]")
    .replace(UUID_REGEX, "[REDACTED_ID]")
    .replace(HASH_REGEX, "[REDACTED_HASH]")
    .replace(CAPABILITY_REGEX, "[REDACTED_CAPABILITY]")
    .replace(BEARER_TOKEN_REGEX, "[REDACTED_BEARER]")
    .replace(JWT_REGEX, "[REDACTED_JWT]")
    .replace(STELLAR_SECRET_REGEX, "[REDACTED_STELLAR_SECRET]")
    .replace(PHONE_REGEX, "[REDACTED_PHONE]")
    .replace(DATE_OF_BIRTH_REGEX, "[REDACTED_DATE]");
}

/** Recursively redacts sensitive keys and emails from any object/structure. */
export function redactSensitiveData(
  data: unknown,
  visited = new WeakSet<object>(),
): unknown {
  if (data === null || data === undefined) {
    return data;
  }

  if (typeof data === "string") {
    return redactString(data);
  }

  if (typeof data !== "object") {
    return data;
  }

  if (visited.has(data)) {
    return "[Circular]";
  }

  if (data instanceof Error) {
    const errorObj: Record<string, unknown> = {
      name: data.name,
      message: redactString(data.message),
      stack: data.stack ? redactString(data.stack) : undefined,
    };
    visited.add(data);
    for (const key of Object.keys(data)) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_KEYS.has(lowerKey)) {
        errorObj[key] = "[REDACTED]";
      } else {
        errorObj[key] = redactSensitiveData(
          (data as unknown as Record<string, unknown>)[key],
          visited,
        );
      }
    }
    return errorObj;
  }

  if (Array.isArray(data)) {
    const arrayResult: unknown[] = [];
    visited.add(data);
    for (const item of data) {
      if (item && typeof item === "object") {
        arrayResult.push(redactSensitiveData(item, visited));
      } else {
        arrayResult.push(redactString(String(item)));
      }
    }
    return arrayResult;
  }

  const result: Record<string, unknown> = {};
  visited.add(data);
  for (const key of Object.keys(data)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_KEYS.has(lowerKey)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = redactSensitiveData(
        (data as Record<string, unknown>)[key],
        visited,
      );
    }
  }
  return result;
}

/**
 * Emits a schema-conforming structured log event.
 *
 * The event is validated against the typed union at compile time, redacted,
 * and sampled according to the active policy. Failures are never sampled away.
 */
export function logEvent(
  level: LogLevel,
  event: LogEvent,
  random: () => number = Math.random,
): void {
  if (!shouldLog(level)) {
    return;
  }

  const rate = getSamplingRate(event.event, level, event.outcome);
  if (!shouldSample(rate, random)) {
    return;
  }

  const logPayload = {
    level,
    timestamp: new Date().toISOString(),
    ...(redactSensitiveData(event) as Record<string, unknown>),
  };

  const serialized = stringifyLogPayload(logPayload);
  if (level === "error") {
    console.error(serialized);
  } else if (level === "warn") {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

/**
 * Logs an error to console.error as structured JSON and captures it in Sentry.
 * Recursively redacts all sensitive fields and email patterns.
 *
 * Sentry errors are caught and never allowed to propagate — a logging failure
 * must not crash whatever code was trying to log something.
 */
export function logError(
  message: string,
  error?: unknown,
  context?: Record<string, unknown>,
): void {
  if (!shouldLog("error")) {
    return;
  }

  const timestamp = new Date().toISOString();
  const redactedError =
    error !== undefined ? redactSensitiveData(error) : undefined;
  const redactedContext =
    context !== undefined
      ? (redactSensitiveData(context) as Record<string, unknown>)
      : undefined;

  const logPayload = {
    level: "error",
    message: redactString(message),
    timestamp,
    error: redactedError,
    context: redactedContext,
  };

  console.error(stringifyLogPayload(logPayload));

  try {
    if (error instanceof Error) {
      Sentry.withScope((scope) => {
        if (redactedContext) {
          scope.setExtras(redactedContext);
        }
        // Never send the original error to telemetry. Database/provider error
        // messages may interpolate identifiers which are not safe to retain.
        const telemetryError = new Error(redactString(error.message));
        if (isDomainError(error)) {
          // Domain errors are grouped by their stable catalogue code (#1021).
          telemetryError.name = error.code;
          scope.setTag("error.code", error.code);
        }
        Sentry.captureException(telemetryError);
      });
    } else if (error) {
      Sentry.captureMessage(redactString(message), {
        level: "error",
        extra: {
          error: redactedError,
          ...redactedContext,
        },
      });
    } else {
      Sentry.captureMessage(redactString(message), {
        level: "error",
        extra: redactedContext,
      });
    }
  } catch (sentryError) {
    if (process.env.NODE_ENV === "development") {
      console.warn(
        "[logger] logError: Sentry sink threw — logging is degraded.",
        sentryError,
      );
    }
  }
}

/**
 * Logs information to console.log as structured JSON.
 * Recursively redacts all sensitive fields and email patterns.
 */
export function logInfo(
  message: string,
  context?: Record<string, unknown>,
): void {
  if (!shouldLog("info")) {
    return;
  }

  const timestamp = new Date().toISOString();
  const redactedContext =
    context !== undefined
      ? (redactSensitiveData(context) as Record<string, unknown>)
      : undefined;

  const logPayload = {
    level: "info",
    message: redactString(message),
    timestamp,
    context: redactedContext,
  };

  console.log(stringifyLogPayload(logPayload));
}

/**
 * Logs a warning to console.warn as structured JSON.
 * Recursively redacts all sensitive fields and email patterns.
 */
export function logWarn(
  message: string,
  context?: Record<string, unknown>,
): void {
  if (!shouldLog("warn")) {
    return;
  }

  const timestamp = new Date().toISOString();
  const redactedContext =
    context !== undefined
      ? (redactSensitiveData(context) as Record<string, unknown>)
      : undefined;

  const logPayload = {
    level: "warn",
    message: redactString(message),
    timestamp,
    context: redactedContext,
  };

  console.warn(stringifyLogPayload(logPayload));
}
