/**
 * Short-link utilities (issue #627, ADR-0006; extended for #1064).
 *
 * Generates opaque base62 codes (64-bit entropy, 11 characters) for the
 * short-link redirect prototype and manages their persistence.
 *
 * The code maps to `card_public_id` (or, for payout receipts, to a settled
 * payout transaction), not to a capability token. Resolution returns only
 * non-PII identifiers.
 */

import "server-only";

import { randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { logError } from "@/lib/logging/logger";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * Generate an 11-character base62 code from 64 bits of random data.
 * 62^11 ≈ 5.2 × 10^19, providing sufficient entropy against enumeration.
 */
export function generateShortCode(): string {
  // 8 bytes = 64 bits; interpret as an unsigned BigInt for base conversion.
  const buf = randomBytes(8);
  let n = BigInt("0x" + buf.toString("hex"));
  let code = "";
  for (let i = 0; i < 11; i++) {
    code = BASE62[Number(n % 62n)] + code;
    n = n / 62n;
  }
  return code;
}

/**
 * Create or replace the short link for a card.
 * Idempotent: if a short link already exists for `cardPublicId` it is
 * replaced with a new code (called after card regeneration).
 *
 * @returns The new short code, or null on failure (non-fatal).
 */
export async function upsertShortLink(
  cardPublicId: string,
): Promise<string | null> {
  const code = generateShortCode();
  const admin = createAdminClient();

  const { error } = await admin.from(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "short_links" as any,
  ).upsert(
    { code, card_public_id: cardPublicId },
    { onConflict: "card_public_id" },
  );

  if (error) {
    logError("shortLink: failed to upsert short link", error);
    return null;
  }

  return code;
}

/**
 * Delete the short link for a card (called when a card is permanently deleted).
 * Idempotent: no-op if no link exists.
 */
export async function deleteShortLink(cardPublicId: string): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .from("short_links" as any)
    .delete()
    .eq("card_public_id", cardPublicId);

  if (error) {
    logError("shortLink: failed to delete short link", error);
  }
}

/** Public, PII-free verification route for a settled payout receipt. */
export const PAYOUT_VERIFICATION_PATH = "/verify/payout";

/**
 * Non-PII identifiers returned when resolving a payout receipt short link.
 * Deliberately excludes CHW name, phone, and any capability token.
 */
export interface PayoutShortLinkTarget {
  transactionId: string;
  amountUsdc: string;
  period: string;
}

/**
 * Create (or reuse) the short link for a settled payout transaction.
 *
 * Idempotent: if a link already exists for `transactionId` the existing code
 * is returned so retries never mint duplicate links. The code is opaque and
 * is not a capability token — the verification page exposes only the
 * transaction, amount, and period.
 *
 * @returns The short code, or null on failure (non-fatal).
 */
export async function upsertPayoutShortLink(
  transactionId: string,
): Promise<string | null> {
  // The payout columns are not in the generated schema types yet.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient({ purpose: "payout-short-link" }) as any;

  const { data: existing, error: selectError } = await admin
    .from("short_links")
    .select("code")
    .eq("payout_transaction_id", transactionId)
    .maybeSingle();

  if (selectError) {
    logError("shortLink: failed to look up payout short link", selectError);
    return null;
  }

  if (existing && typeof existing.code === "string") {
    return existing.code;
  }

  const code = generateShortCode();
  const { error } = await admin
    .from("short_links")
    .upsert(
      { code, payout_transaction_id: transactionId },
      { onConflict: "payout_transaction_id" },
    );

  if (error) {
    logError("shortLink: failed to upsert payout short link", error);
    return null;
  }

  return code;
}

/**
 * Resolve a payout receipt short code to its non-PII verification target.
 *
 * Returns only the transaction, amount, and period identifiers — never the
 * CHW's name or phone. Returns null if the code is unknown or malformed.
 */
export async function resolvePayoutShortLink(
  code: string,
): Promise<PayoutShortLinkTarget | null> {
  if (!code || !/^[0-9A-Za-z]{11}$/.test(code)) {
    return null;
  }

  // The payout columns are not in the generated schema types yet.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient({ purpose: "payout-short-link" }) as any;
  const { data, error } = await admin
    .from("short_links")
    .select("payout_transaction_id")
    .eq("code", code)
    .maybeSingle();

  if (error) {
    logError("shortLink: failed to resolve payout short link", error);
    return null;
  }

  const transactionId =
    data && typeof data.payout_transaction_id === "string"
      ? data.payout_transaction_id
      : null;
  if (!transactionId) {
    return null;
  }

  const { data: tx, error: txError } = await admin
    .from("payout_transactions")
    .select("id, amount_usdc, period")
    .eq("id", transactionId)
    .maybeSingle();

  if (txError) {
    logError("shortLink: failed to load payout transaction", txError);
    return null;
  }
  if (!tx) {
    return null;
  }

  return {
    transactionId: String(tx.id),
    amountUsdc: String(tx.amount_usdc),
    period: String(tx.period),
  };
}

/**
 * Build the public verification URL for a payout receipt short code.
 */
export function buildPayoutVerificationUrl(code: string): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/+$/, "");
  return `${base}${PAYOUT_VERIFICATION_PATH}/${code}`;
}
