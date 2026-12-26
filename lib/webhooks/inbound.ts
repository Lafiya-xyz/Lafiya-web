/**
 * Unified inbound provider webhook verification (issue #1029).
 *
 * Every inbound callback (email events, Termii and Twilio receipts, and future
 * anchor / KYC callbacks) goes through `verifyInboundWebhook`, which:
 *
 *   1. reads the raw body exactly once, with a size cap, and requires UTF-8;
 *   2. checks the provider signature (HMAC over a provider-defined canonical
 *      string) in constant time, accepting the current and previous secret so
 *      rotation rejects no legitimate deliveries;
 *   3. enforces a ±5 minute window when the provider sends a signed timestamp;
 *   4. claims the delivery id in a TTL'd Postgres table, so a replay is
 *      acknowledged without side effects.
 *
 * Adding a provider means adding one adapter below, not copying security code.
 */

import { createHash, createHmac } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { logWarn } from "@/lib/logging/logger";
import { constantTimeEqual } from "@/lib/security/timing";
import { createAdminClient } from "@/lib/supabase/admin";

export type InboundProvider = "email" | "termii" | "twilio";

export const INBOUND_MAX_BODY_BYTES = 256 * 1024;
export const INBOUND_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
/** How long a claimed delivery id is remembered. Longer than any provider retry schedule. */
export const INBOUND_DEDUP_TTL_SECONDS = 24 * 60 * 60;

export interface CanonicalInput {
  raw: string;
  url: string;
  timestamp: string | null;
}

export interface InboundWebhookAdapter {
  provider: InboundProvider;
  /** Env var holding the current secret. `<env>_PREVIOUS` is also accepted during rotation. */
  secretEnv: string;
  signature: {
    algorithm: "sha1" | "sha256" | "sha512";
    encodings: ReadonlyArray<"hex" | "base64">;
    headers: ReadonlyArray<string>;
    /** Optional scheme prefix on the header value, e.g. `sha256=`. */
    prefix?: string;
  };
  /** Header with a signed unix-seconds timestamp. When set, it is required and must be in the window. */
  timestampHeader?: string;
  /** Header carrying a provider delivery id. Falls back to the SHA-256 of the body. */
  deliveryIdHeader?: string;
  canonical(input: CanonicalInput): string;
}

export type InboundRejectionReason =
  | "payload_too_large"
  | "invalid_body"
  | "unconfigured"
  | "missing_signature"
  | "missing_timestamp"
  | "timestamp_out_of_window"
  | "invalid_signature";

export type InboundVerdict =
  | { status: "accepted"; raw: string; deliveryId: string; release: () => Promise<void> }
  | { status: "duplicate"; deliveryId: string }
  | { status: "rejected"; reason: InboundRejectionReason; httpStatus: number };

export interface VerifyOptions {
  maxBytes?: number;
  /** Epoch milliseconds; defaults to `Date.now()`. */
  now?: number;
  /** Claims a delivery id; resolves true on first (or expired) claim. Defaults to the Postgres RPC. */
  claim?: (provider: InboundProvider, deliveryId: string, ttlSeconds: number) => Promise<boolean>;
  /** Releases a claim so the provider's retry is processed. Defaults to deleting the row. */
  release?: (provider: InboundProvider, deliveryId: string) => Promise<void>;
  /** Overrides env lookup for secrets. */
  env?: (name: string) => string | undefined;
}

/** Twilio: callback URL followed by sorted key/value pairs (values sorted per key). */
function twilioCanonical({ raw, url }: CanonicalInput): string {
  const base = process.env.TWILIO_STATUS_CALLBACK_URL ?? url;
  const params = new URLSearchParams(raw);
  const keys = [...new Set(params.keys())].sort();
  let out = base;
  for (const key of keys) {
    for (const value of params.getAll(key).sort()) out += key + value;
  }
  return out;
}

export const INBOUND_ADAPTERS: Readonly<Record<InboundProvider, InboundWebhookAdapter>> = {
  email: {
    provider: "email",
    secretEnv: "EMAIL_WEBHOOK_SECRET",
    signature: {
      algorithm: "sha256",
      encodings: ["hex", "base64"],
      headers: ["x-webhook-signature", "x-signature"],
      prefix: "sha256=",
    },
    canonical: ({ raw }) => raw,
  },
  termii: {
    provider: "termii",
    secretEnv: "TERMII_WEBHOOK_SECRET",
    signature: {
      algorithm: "sha512",
      encodings: ["hex"],
      headers: ["x-termii-signature"],
    },
    canonical: ({ raw }) => raw,
  },
  twilio: {
    provider: "twilio",
    secretEnv: "TWILIO_AUTH_TOKEN",
    signature: {
      algorithm: "sha1",
      encodings: ["base64"],
      headers: ["x-twilio-signature"],
    },
    canonical: twilioCanonical,
  },
};

/** Reads the body once, stopping as soon as it exceeds `maxBytes`. */
async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return "too_large";
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Whether the given header value matches any expected MAC in any accepted encoding. */
function signatureMatches(
  adapter: InboundWebhookAdapter,
  headerValue: string,
  macs: Buffer[],
): boolean {
  const { encodings, prefix } = adapter.signature;
  let given = headerValue.trim();
  if (prefix && given.startsWith(prefix)) given = given.slice(prefix.length);
  let ok = false;
  for (const mac of macs) {
    for (const encoding of encodings) {
      const expected = mac.toString(encoding);
      // Hex is case-insensitive; base64 is case-sensitive.
      const candidate = encoding === "hex" ? given.toLowerCase() : given;
      ok = constantTimeEqual(expected, candidate) || ok;
    }
  }
  return ok;
}

function db(): SupabaseClient {
  // inbound_webhook_deliveries is not in the generated types yet.
  return createAdminClient({ purpose: "inbound-webhooks" }) as unknown as SupabaseClient;
}

async function defaultClaim(provider: InboundProvider, deliveryId: string, ttlSeconds: number) {
  const { data, error } = await db().rpc("claim_inbound_webhook_delivery", {
    p_provider: provider,
    p_delivery_id: deliveryId,
    p_ttl_seconds: ttlSeconds,
  });
  if (error) throw error;
  return data === true;
}

async function defaultRelease(provider: InboundProvider, deliveryId: string) {
  const { error } = await db()
    .from("inbound_webhook_deliveries")
    .delete()
    .eq("provider", provider)
    .eq("delivery_id", deliveryId);
  if (error) throw error;
}

function reject(provider: InboundProvider, reason: InboundRejectionReason, httpStatus: number): InboundVerdict {
  logWarn("webhooks: rejected inbound delivery", { provider, reason });
  return { status: "rejected", reason, httpStatus };
}

/** Verifies an inbound delivery with the given adapter. Exported for tests and custom adapters. */
export async function verifyWithAdapter(
  adapter: InboundWebhookAdapter,
  request: Request,
  options: VerifyOptions = {},
): Promise<InboundVerdict> {
  const { provider } = adapter;
  const env = options.env ?? ((name: string) => process.env[name]);
  const now = options.now ?? Date.now();
  const claim = options.claim ?? defaultClaim;
  const release = options.release ?? defaultRelease;

  const bytes = await readBoundedBody(request, options.maxBytes ?? INBOUND_MAX_BODY_BYTES);
  if (bytes === "too_large") return reject(provider, "payload_too_large", 413);
  const raw = decodeUtf8(bytes);
  if (raw === null) return reject(provider, "invalid_body", 400);

  // Current and previous secret both count while a rotation is in flight.
  const secrets = [adapter.secretEnv, `${adapter.secretEnv}_PREVIOUS`]
    .map((name) => env(name))
    .filter((value): value is string => Boolean(value));
  if (secrets.length === 0) return reject(provider, "unconfigured", 401);

  const headerValue = adapter.signature.headers
    .map((name) => request.headers.get(name))
    .find((value): value is string => Boolean(value));
  if (!headerValue) return reject(provider, "missing_signature", 401);

  let timestamp: string | null = null;
  if (adapter.timestampHeader) {
    timestamp = request.headers.get(adapter.timestampHeader);
    if (!timestamp) return reject(provider, "missing_timestamp", 401);
    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds) || Math.abs(now - seconds * 1000) > INBOUND_TIMESTAMP_TOLERANCE_MS) {
      return reject(provider, "timestamp_out_of_window", 401);
    }
  }

  const canonical = adapter.canonical({ raw, url: request.url, timestamp });
  const macs = secrets.map((secret) =>
    createHmac(adapter.signature.algorithm, secret).update(canonical, "utf8").digest(),
  );
  if (!signatureMatches(adapter, headerValue, macs)) {
    return reject(provider, "invalid_signature", 401);
  }

  const deliveryId =
    (adapter.deliveryIdHeader && request.headers.get(adapter.deliveryIdHeader)) ||
    createHash("sha256").update(raw, "utf8").digest("hex");
  if (!(await claim(provider, deliveryId, INBOUND_DEDUP_TTL_SECONDS))) {
    return { status: "duplicate", deliveryId };
  }

  return {
    status: "accepted",
    raw,
    deliveryId,
    release: () => release(provider, deliveryId),
  };
}

/**
 * Verifies an inbound webhook from a known provider. Callers must respond
 * 200 to `duplicate` without side effects, and call `release()` if processing
 * fails so the provider's retry is not dropped as a duplicate.
 */
export function verifyInboundWebhook(
  provider: InboundProvider,
  request: Request,
  options?: VerifyOptions,
): Promise<InboundVerdict> {
  return verifyWithAdapter(INBOUND_ADAPTERS[provider], request, options);
}
