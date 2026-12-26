/**
 * @module lib/qr/canonicalOrigins
 *
 * Canonical Lafiya card origins and look-alike domain classification.
 *
 * Used by the in-app scanner (`lib/qr/scanner.ts`), the published
 * `public/.well-known/lafiya-origins.json`, and the certificate-transparency
 * look-alike monitor (`lib/qr/ctLookalikeMonitor.ts`). Keep
 * `CANONICAL_CARD_HOSTS` and the published file in sync: the test suite
 * fails when they drift.
 */

/** Hosts that serve genuine emergency cards. */
export const CANONICAL_CARD_HOSTS = [
  "lafiya.net",
  "www.lafiya.net",
  "app.lafiya.net",
] as const;

/** Registrable domain that owns every canonical host. */
export const CANONICAL_BASE_DOMAIN = "lafiya.net";

/** Brand token that look-alike registrations imitate. */
export const BRAND_TOKEN = "lafiya";

export type HostClassification = "canonical" | "lookalike" | "unknown";

/** Classic Levenshtein edit distance. */
export function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

/**
 * Classifies a hostname (as returned by `URL.hostname`, so IDNs are already
 * punycode) against the canonical Lafiya origins.
 *
 * - `canonical`: a canonical host, or a subdomain of `CANONICAL_BASE_DOMAIN`.
 * - `lookalike`: punycode/non-ASCII labels, the brand token anywhere in a
 *   foreign name, or a near-miss of a canonical host.
 * - `unknown`: anything else.
 */
export function classifyCardHost(host: string): HostClassification {
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!h) return "unknown";

  if (h === CANONICAL_BASE_DOMAIN || h.endsWith(`.${CANONICAL_BASE_DOMAIN}`)) {
    return "canonical";
  }
  if (h.includes("xn--") || /[^\x00-\x7f]/.test(h)) return "lookalike";
  if (h.includes(BRAND_TOKEN)) return "lookalike";
  if (CANONICAL_CARD_HOSTS.some((c) => levenshtein(h, c) <= 2)) return "lookalike";
  return "unknown";
}
