/**
 * Secret-scanning partner endpoint: GitHub (and other scanners) POST leaked
 * credentials here. Requests are authenticated by an ECDSA P-256 signature
 * over the raw body, using the scanner's published public key, so the endpoint
 * cannot be driven by anyone who merely knows its URL.
 *
 * Reported keys are revoked immediately. A leaked key gets no overlap window.
 */

import { verify } from "node:crypto";

import { revokeLeakedPartnerKey, type LeakReportOutcome } from "@/lib/security/partner-keys";

export const GITHUB_SECRET_SCANNING_KEYS_URL = "https://api.github.com/meta/public_keys/secret_scanning";
const KEY_CACHE_TTL_MS = 60 * 60 * 1000;
export const MAX_REPORT_BODY_BYTES = 64 * 1024;

export interface LeakReport {
  token: string;
  type?: string;
  url?: string;
  source?: string;
}

/** Response item required by the scanner: `label` is `revoked` once the key is disabled. */
export interface LeakLabel {
  token_raw: string;
  token_type: string;
  label: "revoked" | "false_positive";
}

export type PublicKeyResolver = (keyId: string) => Promise<string | null>;

let keyCache: { fetchedAt: number; keys: Map<string, string> } | null = null;

/** Loads the scanner's published public keys (PEM), cached for one hour. */
export async function fetchSecretScanningPublicKeys(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<Map<string, string>> {
  if (keyCache && now - keyCache.fetchedAt < KEY_CACHE_TTL_MS) return keyCache.keys;
  const response = await fetchImpl(GITHUB_SECRET_SCANNING_KEYS_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`secret-scanning key fetch failed: ${response.status}`);
  const body = (await response.json()) as { public_keys?: { key_identifier: string; key: string }[] };
  const keys = new Map((body.public_keys ?? []).map((k) => [k.key_identifier, k.key]));
  keyCache = { fetchedAt: now, keys };
  return keys;
}

const defaultResolver: PublicKeyResolver = async (keyId) =>
  (await fetchSecretScanningPublicKeys()).get(keyId) ?? null;

/** ECDSA-SHA256 over the raw body; the signature is base64 DER. Never throws. */
export function verifySecretScanningSignature(
  rawBody: string,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    return verify(
      "sha256",
      Buffer.from(rawBody, "utf8"),
      publicKeyPem,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

export async function verifySecretScanningRequest(
  rawBody: string,
  headers: { keyId: string | null; signature: string | null },
  resolvePublicKey: PublicKeyResolver = defaultResolver,
): Promise<boolean> {
  if (!headers.keyId || !headers.signature) return false;
  const pem = await resolvePublicKey(headers.keyId);
  if (!pem) return false;
  return verifySecretScanningSignature(rawBody, headers.signature, pem);
}

/** Validates the request body shape; returns null when it is not a list of reports. */
export function parseLeakReports(raw: unknown): LeakReport[] | null {
  if (!Array.isArray(raw)) return null;
  const reports: LeakReport[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const r = item as Record<string, unknown>;
    if (typeof r.token !== "string" || r.token.length === 0 || r.token.length > 512) return null;
    reports.push({
      token: r.token,
      type: typeof r.type === "string" ? r.type.slice(0, 128) : undefined,
      url: typeof r.url === "string" ? r.url.slice(0, 2048) : undefined,
      source: typeof r.source === "string" ? r.source.slice(0, 128) : undefined,
    });
  }
  return reports;
}

/**
 * Revokes every reported key that matches one of ours. A revocation failure
 * throws, so the caller returns 5xx and the scanner retries the whole batch.
 */
export async function processLeakReports(
  reports: LeakReport[],
  revoke: (token: string, report: { source: string; reportUrl?: string }) => Promise<LeakReportOutcome> =
    revokeLeakedPartnerKey,
): Promise<LeakLabel[]> {
  const labels: LeakLabel[] = [];
  for (const report of reports) {
    const outcome = await revoke(report.token, {
      source: report.source ?? "secret-scanning",
      reportUrl: report.url,
    });
    labels.push({
      token_raw: report.token,
      token_type: report.type ?? "unknown",
      label: outcome === "unknown" ? "false_positive" : "revoked",
    });
  }
  return labels;
}
