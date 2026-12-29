/**
 * Issue #1028: the only sanitizer for post-sign-in / step-up return targets.
 *
 * Anything that is not a plain, same-origin, allowlisted path falls back to
 * DEFAULT_RETURN_PATH. Never redirect to a value that has not passed through
 * sanitizeReturnPath().
 */

export const DEFAULT_RETURN_PATH = "/profile";

/** Path prefixes a user may be returned to (matched on whole segments). */
export const RETURN_PATH_PREFIXES = ["/profile", "/chw", "/admin"] as const;

/**
 * Capability routes carry a bearer token in the URL. They must never be a
 * return target, even if an allowlisted prefix is ever widened to cover them.
 */
const CAPABILITY_PREFIXES = ["/card"] as const;

/** Query keys that must never survive into a return target. */
const DENYLISTED_QUERY_KEY =
  /token|secret|code|key|password|otp|session|auth|assertion|signature|capability/i;

const CANONICAL_ORIGIN = "https://app.lafiya.invalid";
const MAX_LENGTH = 512;

// Any control character, backslash, percent-escape (encoded slashes, double
// encoding) or non-ASCII code point (Unicode confusables such as fullwidth
// slashes) is rejected outright. Whitespace is covered by the control range
// and the ASCII space check below.
const FORBIDDEN_CHARS = /[\\%\s\u0000-\u001f\u007f-￿]/;

function startsWithSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Returns a same-origin, allowlisted, relative path (with a sanitized query
 * and no fragment), or DEFAULT_RETURN_PATH for anything else.
 */
export function sanitizeReturnPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LENGTH) {
    return DEFAULT_RETURN_PATH;
  }
  if (FORBIDDEN_CHARS.test(raw) || !raw.startsWith("/") || raw.startsWith("//")) {
    return DEFAULT_RETURN_PATH;
  }

  let url: URL;
  try {
    url = new URL(raw, CANONICAL_ORIGIN);
  } catch {
    return DEFAULT_RETURN_PATH;
  }
  if (url.origin !== CANONICAL_ORIGIN) return DEFAULT_RETURN_PATH;

  // URL() normalises dot-segments ("/profile/../card"). Requiring the parsed
  // pathname to equal the raw path rejects any input that needed rewriting.
  const rawPath = raw.split(/[?#]/, 1)[0];
  if (url.pathname !== rawPath) return DEFAULT_RETURN_PATH;

  const { pathname } = url;
  if (CAPABILITY_PREFIXES.some((prefix) => startsWithSegment(pathname, prefix))) {
    return DEFAULT_RETURN_PATH;
  }
  if (!RETURN_PATH_PREFIXES.some((prefix) => startsWithSegment(pathname, prefix))) {
    return DEFAULT_RETURN_PATH;
  }

  const params = new URLSearchParams(url.search);
  for (const key of [...params.keys()]) {
    if (DENYLISTED_QUERY_KEY.test(key)) params.delete(key);
  }
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}
