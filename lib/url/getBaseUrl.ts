import { headers } from "next/headers";

import { logWarn } from "@/lib/logging/logger";

import { resolvePublicOrigins } from "./public-origins";

/**
 * Returns the canonical origin for absolute URLs (card links, QR codes, wallet
 * passes, emails). The origin is always one of the configured `PUBLIC_ORIGINS`
 * (issue #1027). Request headers only select among those origins by host;
 * they never introduce a new one. Unknown hosts fall back to the primary
 * origin and emit a `host_header_rejected` event.
 */
export async function getBaseUrl(): Promise<string> {
  const origins = resolvePublicOrigins(process.env);
  const headersList = await headers();
  const requestedHost = (
    headersList.get("x-forwarded-host") ?? headersList.get("host") ?? ""
  )
    .split(",")[0]
    .trim()
    .toLowerCase();

  const matched = origins.find(
    (origin) => new URL(origin).host.toLowerCase() === requestedHost,
  );
  if (matched) return matched;

  if (requestedHost) {
    logWarn("host_header_rejected", {
      event: "host_header_rejected",
      requestedHost: requestedHost.slice(0, 253),
    });
  }
  return origins[0];
}
