import { headers } from "next/headers";

import { logWarn } from "@/lib/logging/logger";
import { effectivePublicOrigins } from "@/lib/url/public-origins";

/**
 * Returns the canonical origin for absolute URLs (card links, QR codes, wallet
 * passes, email links).
 *
 * Issue #1027: the origin comes from the configured `PUBLIC_ORIGINS` allowlist,
 * never from request headers directly. A forwarded or Host header may select
 * one of the allowlisted origins (e.g. preview vs. production) but any other
 * host falls back to the primary origin and is logged as `host_header_rejected`.
 */
export async function getBaseUrl(): Promise<string> {
  const origins = effectivePublicOrigins(process.env);
  const primary = origins[0];

  const headersList = await headers();
  // A forwarded-host chain ("a, b") is compared by its first entry only.
  const requestedHost = (headersList.get("x-forwarded-host") ?? headersList.get("host"))
    ?.split(",")[0]
    ?.trim();
  if (!requestedHost) return primary;

  const match = origins.find(
    (origin) => new URL(origin).host === requestedHost.toLowerCase(),
  );
  if (match) return match;

  logWarn("host_header_rejected", {
    host: requestedHost.slice(0, 253),
    fallback: primary,
  });
  return primary;
}
