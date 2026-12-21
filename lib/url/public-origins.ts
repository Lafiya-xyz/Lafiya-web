/**
 * Canonical origin allowlist (issue #1027).
 *
 * Absolute URLs (card links, QR codes, wallet passes, email links) may only
 * point at origins listed here. Request headers can choose between these
 * origins (production vs. preview) but can never introduce a new one, so a
 * spoofed `X-Forwarded-Host` / `Host` cannot redirect a capability link.
 *
 * Pure module: no `server-only`, no I/O, so `proxy.ts`, `getBaseUrl()` and
 * `lib/runtime-config.ts` can all share one parser.
 */

/** Origins used outside production when nothing is configured (local dev, tests). */
export const LOCAL_DEV_PUBLIC_ORIGINS: readonly string[] = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

/** Deployments that must run with a configured, https-only allowlist. */
export function isProductionDeployment(env: NodeJS.ProcessEnv): boolean {
  const deployment = env.LAFIYA_DEPLOYMENT_ENV;
  return deployment === "production" || deployment === "mainnet";
}

/**
 * Thrown for malformed allowlist entries. Messages name the variable but never
 * echo the value, so they are safe for startup logs.
 */
export class PublicOriginsError extends Error {}

function toOrigin(raw: string, source: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PublicOriginsError(`${source} entry is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PublicOriginsError(`${source} entries must be http(s) URLs`);
  }
  if (
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new PublicOriginsError(
      `${source} entries must be bare origins (scheme://host[:port])`,
    );
  }
  return url.origin;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Returns the configured canonical origins, primary first. Empty when nothing
 * is configured (callers decide whether that is acceptable).
 *
 * On Vercel previews the list is derived from `VERCEL_URL` and
 * `VERCEL_BRANCH_URL` only; `PUBLIC_ORIGINS` is ignored there.
 */
export function resolvePublicOrigins(env: NodeJS.ProcessEnv): string[] {
  if (env.VERCEL_ENV === "preview") {
    return unique(
      [env.VERCEL_URL, env.VERCEL_BRANCH_URL]
        .map((host) => host?.trim())
        .filter((host): host is string => Boolean(host))
        .map((host) => toOrigin(`https://${host}`, "VERCEL_URL")),
    );
  }

  const raw = env.PUBLIC_ORIGINS;
  if (!raw || raw.trim() === "") return [];
  return unique(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "")
      .map((entry) => toOrigin(entry, "PUBLIC_ORIGINS")),
  );
}

/** Configured origins, or the local-dev defaults when none are configured. */
export function effectivePublicOrigins(env: NodeJS.ProcessEnv): string[] {
  const configured = resolvePublicOrigins(env);
  return configured.length > 0 ? configured : [...LOCAL_DEV_PUBLIC_ORIGINS];
}
