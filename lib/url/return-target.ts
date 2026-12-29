/**
 * Issue #1028: carries the return target across sign-in in a signed,
 * short-lived `__Host-` cookie rather than in a URL, so it cannot be tampered
 * with, logged, or leaked through a Referer or shared link.
 *
 * Without RETURN_TARGET_SIGNING_KEY (>= 32 chars) no cookie is issued and
 * every sign-in falls back to DEFAULT_RETURN_PATH.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import type { NextResponse } from "next/server";

import { DEFAULT_RETURN_PATH, sanitizeReturnPath } from "./safe-redirect";

export const RETURN_TARGET_COOKIE = "__Host-lafiya-return-to";
export const RETURN_TARGET_TTL_SECONDS = 300;

const MAC_DOMAIN = "lafiya:return-target:v1|";

function signingKey(): string | undefined {
  const key = process.env.RETURN_TARGET_SIGNING_KEY;
  return key && key.length >= 32 ? key : undefined;
}

function mac(payload: string, key: string): string {
  return createHmac("sha256", key)
    .update(MAC_DOMAIN + payload, "utf8")
    .digest("base64url");
}

/** Encodes `<base64url(path)>.<expiresAtSeconds>.<hmac>`. */
export function encodeReturnTarget(
  path: string,
  nowSeconds: number,
  key: string,
): string {
  const safePath = sanitizeReturnPath(path);
  const payload = `${Buffer.from(safePath, "utf8").toString("base64url")}.${
    nowSeconds + RETURN_TARGET_TTL_SECONDS
  }`;
  return `${payload}.${mac(payload, key)}`;
}

/**
 * Verifies signature and expiry, then re-sanitizes the decoded path. Any
 * failure yields DEFAULT_RETURN_PATH.
 */
export function decodeReturnTarget(
  value: string | undefined,
  nowSeconds: number,
  key: string,
): string {
  if (!value) return DEFAULT_RETURN_PATH;
  const parts = value.split(".");
  if (parts.length !== 3) return DEFAULT_RETURN_PATH;
  const [encodedPath, expiresAt, signature] = parts;

  const expected = Buffer.from(mac(`${encodedPath}.${expiresAt}`, key));
  const given = Buffer.from(signature, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return DEFAULT_RETURN_PATH;
  }

  const expiry = Number(expiresAt);
  if (
    !Number.isSafeInteger(expiry) ||
    expiry <= nowSeconds ||
    expiry > nowSeconds + RETURN_TARGET_TTL_SECONDS
  ) {
    return DEFAULT_RETURN_PATH;
  }

  return sanitizeReturnPath(
    Buffer.from(encodedPath, "base64url").toString("utf8"),
  );
}

/**
 * Attaches the signed return-target cookie to a response that redirects to
 * sign-in. No-op when the signing key is not configured.
 */
export function setReturnTargetCookie(
  response: NextResponse,
  path: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  const key = signingKey();
  if (!key) return;
  response.cookies.set(
    RETURN_TARGET_COOKIE,
    encodeReturnTarget(path, nowSeconds, key),
    {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: RETURN_TARGET_TTL_SECONDS,
    },
  );
}

/**
 * Server-action helper: returns the verified return path. The cookie is
 * signed and expires after RETURN_TARGET_TTL_SECONDS, and any value it can
 * produce is allowlisted, so replaying it is harmless and it is not cleared.
 */
export async function consumeReturnTarget(): Promise<string> {
  const store = await cookies();
  const value = store.get(RETURN_TARGET_COOKIE)?.value;

  const key = signingKey();
  if (!key) return DEFAULT_RETURN_PATH;
  return decodeReturnTarget(value, Math.floor(Date.now() / 1000), key);
}
