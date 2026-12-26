/**
 * Canonical origin allowlist for absolute URL generation (issue #1027).
 *
 * Card links, QR codes, wallet passes and email links must only ever point at
 * an origin configured by the operator. Request headers (Host,
 * X-Forwarded-Host) may select between configured origins but can never
 * introduce a new one, which closes the Host-header poisoning path.
 *
 * Pure module (no server-only import, no I/O) so it can run in the proxy, in
 * startup validation and in unit tests.
 */

/** Used outside production when no origin is configured. */
export const DEV_DEFAULT_PUBLIC_ORIGIN = "http://localhost:3000";

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

/**
 * Parses a comma-separated `PUBLIC_ORIGINS` value into normalised origins.
 * Each entry must be a bare origin (scheme + host[:port]). Plain http is only
 * accepted for loopback hosts. Throws a value-free error naming the problem.
 */
export function parsePublicOrigins(raw: string): string[] {
  const origins: string[] = [];
  for (const entry of raw.split(",")) {
    const candidate = entry.trim();
    if (!candidate) continue;

    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      throw new Error("PUBLIC_ORIGINS entries must be absolute URLs");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("PUBLIC_ORIGINS entries must use http(s)");
    }
    if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
      throw new Error("PUBLIC_ORIGINS entries must use https outside localhost");
    }
    const isBareOrigin =
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash;
    if (!isBareOrigin) {
      throw new Error(
        "PUBLIC_ORIGINS entries must be bare origins (no path, query or credentials)",
      );
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (origins.length === 0) {
    throw new Error("PUBLIC_ORIGINS must list at least one origin");
  }
  return origins;
}

/**
 * Resolves the allowlist for this process, in order:
 *   1. Explicit `PUBLIC_ORIGINS` (first entry is the primary origin).
 *   2. On Vercel previews only, derived from `VERCEL_BRANCH_URL` and
 *      `VERCEL_URL` (hostnames without scheme; always https).
 *   3. Outside production, `DEV_DEFAULT_PUBLIC_ORIGIN`.
 *
 * Production without `PUBLIC_ORIGINS` is rejected at startup by
 * `getRuntimeConfig()`, so this never silently derives a production origin.
 */
export function resolvePublicOrigins(env: NodeJS.ProcessEnv): string[] {
  if (env.PUBLIC_ORIGINS?.trim()) {
    return parsePublicOrigins(env.PUBLIC_ORIGINS);
  }
  if (env.VERCEL_ENV === "preview") {
    const derived: string[] = [];
    for (const host of [env.VERCEL_BRANCH_URL, env.VERCEL_URL]) {
      if (!host?.trim()) continue;
      const origin = `https://${host.trim()}`;
      if (!derived.includes(origin)) derived.push(origin);
    }
    if (derived.length > 0) return derived;
  }
  return [DEV_DEFAULT_PUBLIC_ORIGIN];
}
