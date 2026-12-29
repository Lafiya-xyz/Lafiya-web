import { createServerClient } from "@supabase/ssr";
import {
  type NextFetchEvent,
  type NextRequest,
  NextResponse,
} from "next/server";

import { clientEnv } from "@/lib/env";
import { logEvent, type RouteClass } from "@/lib/logging/logger";
import {
  checkSessionLifetime,
  endSessionByPolicy,
} from "@/lib/sessions/lifetime";
import {
  createSessionTouchThrottle,
  sessionIdFromAccessToken,
} from "@/lib/sessions/throttle";
import { coarseUserAgent } from "@/lib/sessions/user-agent";
import type { Database } from "@/lib/supabase/types";
import { setReturnTargetCookie } from "@/lib/url/return-target";

const PROTECTED_PREFIXES = ["/profile"];
const AUTH_ONLY_PATHS = ["/signin", "/signup"];
const CSP_REPORT_PATH = "/api/csp-report";
const CSP_REPORT_ENDPOINT_NAME = "csp-endpoint";
const ANALYTICS_PATH = "/api/analytics";
const sessionTouchThrottle = createSessionTouchThrottle();

// Issue #1147: shared with app/api/csp-report and app/api/e so the CSP
// reporting endpoint and the analytics beacon stay in sync with the proxy.
const CSP_REPORT_PATH = "/api/csp-report";
const CSP_REPORT_ENDPOINT_NAME = "csp-endpoint";
const ANALYTICS_PATH = "/api/e";

const sessionTouchThrottle = createSessionTouchThrottle();

// Issue #1071: card views may be embedded by explicitly allowlisted partner
// origins (clinic portals, EHR launch contexts). `frame-ancestors` stays
// `'none'` by default; only origins listed in this env var are permitted.
// Format: comma-separated origins, e.g. "https://portal.example.com,https://ehr.example.org".
function getPartnerFrameAncestors(): string[] {
  const raw = process.env.PARTNER_FRAME_ANCESTORS ?? "";
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => /^https?:\/\/[^\s;'"]+$/i.test(origin));
}

// Issue #1071: view-session cookies must be CHIPS-partitioned when the card
// is rendered inside a partner iframe so the browser keeps them scoped to the
// top-level partner site. Only applied to cookies that are not already
// partitioned and only when the request is actually embedded.
function isEmbeddedRequest(request: NextRequest): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  return dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
}

// Roles are stored in app_metadata, which can only be written by the service
// role. Never trust user_metadata here — it is user-writable.
const ADMIN_ROLES = ["operator", "reviewer", "finance"] as const;

function getAdminRoles(user: { app_metadata?: Record<string, unknown> } | null) {
  const raw = user?.app_metadata?.roles;
  const roles = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return roles.filter((role): role is (typeof ADMIN_ROLES)[number] =>
    (ADMIN_ROLES as readonly string[]).includes(role),
  );
}

export async function proxy(request: NextRequest) {
  // Issue #1027: in production, only serve requests addressed to an origin we
  // were configured to generate links for. A foreign Host is a misdirected
  // request, so refuse it before any session work or link generation.
  if (process.env.NODE_ENV === "production") {
    const host = request.headers.get("host")?.trim().toLowerCase();
    const allowedHosts = resolvePublicOrigins(process.env).map(
      (origin) => new URL(origin).host.toLowerCase(),
    );
    if (!host || !allowedHosts.includes(host)) {
      return new NextResponse(null, { status: 421 });
    }
  }

  // Issue #520: this is a high-frequency, unauthenticated, browser-fired
  // endpoint -- it must never wait on (or be redirected by) the session
  // check below, so it is excluded from the whole auth pipeline, not just
  // the redirect logic.
  if (request.nextUrl.pathname === CSP_REPORT_PATH) {
    return NextResponse.next({ request });
  }

  // Issue #1020: a Server Action from a previous deployment cannot be served
  // by this build. Reject it with a typed 409 before any auth work, so the
  // client can reload and keep its input rather than fail opaquely.
  if (request.headers.has("next-action")) {
    const skew = detectVersionSkew(
      request.headers.get(DEPLOYMENT_ID_HEADER) ??
        request.nextUrl.searchParams.get("dpl"),
      BUILD_ID,
    );
    if (skew) {
      const { pathname } = request.nextUrl;
      const isProtected = PROTECTED_PREFIXES.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
      );
      const routeClass: RouteClass = isProtected ? "authenticated" : "public";
      logEvent("warn", {
        event: "version_skew",
        route_class: routeClass,
        outcome: "failure",
        duration_ms: 0,
        from_build_id: skew.clientBuildId,
        to_build_id: skew.serverBuildId,
      });
      const body: VersionSkewBody = {
        error: VERSION_SKEW_ERROR,
        buildId: skew.serverBuildId,
      };
      return NextResponse.json(body, {
        status: 409,
        headers: { "Cache-Control": "no-store" },
      });
    }
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient<Database>(
    clientEnv.NEXT_PUBLIC_SUPABASE_URL,
    clientEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          response = NextResponse.next({ request });
          const embedded = isEmbeddedRequest(request);
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, {
              ...options,
              // CHIPS: partition view-session cookies in embedded contexts so
              // they survive third-party cookie blocking without leaking
              // across top-level sites.
              ...(embedded && !options?.partitioned
                ? { partitioned: true, sameSite: options?.sameSite ?? "none", secure: true }
                : {}),
            }),
          );
        },
      },
    },
  );

  // getUser() (not getSession()) revalidates the token against the auth
  // server on every request rather than trusting a potentially-stale JWT —
  // required reading before touching this: https://supabase.com/docs/guides/auth/server-side/nextjs
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  const isPublicCard = pathname === "/card" || pathname.startsWith("/card/");
  const isAnalytics = pathname === ANALYTICS_PATH;

  let sessionEnded = false;
  if (user) {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const sessionId = sessionIdFromAccessToken(session?.access_token);

    // Issue #1041: idle and absolute lifetimes per role. Checked before the
    // touch so an expired session is never refreshed. The public card page is
    // served without a redirect, but the session is still ended.
    if (sessionId) {
      const lifetime = await checkSessionLifetime(supabase, {
        isAdmin: getAdminRoles(user).length > 0,
        now: Date.now(),
      });
      if (lifetime.status === "expired") {
        sessionEnded = true;
        await endSessionByPolicy(supabase, lifetime);
        await supabase.auth.signOut({ scope: "local" });
        if (!isPublicCard) return sessionExpiredRedirect(request, response);
      }
    }

    // Last-seen for the sessions panel (#523). getUser() above has already
    // verified the token with the Auth server. The session id read here is
    // only a throttle key: touch_my_session() takes the real one from the
    // JWT Postgres verifies, and rewrites last_seen_at at most once per
    // five minutes.
    if (sessionId && !sessionEnded && sessionTouchThrottle.shouldTouch(sessionId)) {
      const { browser, os } = coarseUserAgent(
        request.headers.get("user-agent"),
      );
      const touch = Promise.resolve(
        supabase.rpc("touch_my_session", { p_browser: browser, p_os: os }),
      ).then(
        () => undefined,
        // Best effort: a failed last-seen write must never block navigation.
        () => undefined,
      );
      if (event) event.waitUntil(touch);
    }
  }

  if (isAnalytics) {
    // The analytics beacon is cookieless and must not be cached, indexed, or
    // carry the card capability as a referrer to any downstream service.
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }

  if (isPublicCard) {
    // The URL is a bearer capability (legacy UUID or current capability). It
    // must never be sent as a referrer, placed in a shared CDN cache, indexed,
    // or allowed to trigger third-party network requests from the card page.
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    // Issue #872: lets the service worker tell first-party card responses
    // from captive-portal pages before trusting or caching them.
    response.headers.set("X-Lafiya-Origin", "1");
    // Issue #520: report-to (Reporting API v1, via Reporting-Endpoints)
    // covers current browsers; report-uri stays alongside it for Safari,
    // which has never implemented the Reporting API. Both point at the
    // same PHI-safe-sampling endpoint.
    const reportUri = new URL(CSP_REPORT_PATH, request.url).toString();
    response.headers.set(
      "Reporting-Endpoints",
      `${CSP_REPORT_ENDPOINT_NAME}="${reportUri}"`,
    );
    // Issue #1071: `frame-ancestors` remains `'none'` unless a partner origin
    // allowlist is explicitly configured. Allowlisted partners may embed the
    // card; every other origin is still blocked.
    const partnerAncestors = getPartnerFrameAncestors();
    const frameAncestors =
      partnerAncestors.length > 0
        ? `'self' ${partnerAncestors.join(" ")}`
        : "'none'";
    response.headers.set(
      "Content-Security-Policy",
      `default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors}; object-src 'none'; connect-src 'self'; img-src 'self' data: blob: https://*.supabase.co http://127.0.0.1:54321; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; report-to ${CSP_REPORT_ENDPOINT_NAME}; report-uri ${reportUri}`,
    );
  }
  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  const isAuthOnly = AUTH_ONLY_PATHS.includes(pathname);
  const isAdmin =
    pathname === "/admin" || pathname.startsWith("/admin/");

  if (!user && isProtected) {
    const signInUrl = new URL("/signin", request.url);
    const redirect = NextResponse.redirect(signInUrl);
    setReturnTargetCookie(redirect, pathname);
    return redirect;
  }

  if (user && isAuthOnly) {
    return NextResponse.redirect(new URL("/profile", request.url));
  }

  if (isAdmin) {
    // Admin routes are never cached and never indexed.
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");

    if (!user) {
      const signInUrl = new URL("/signin", request.url);
      const redirect = NextResponse.redirect(signInUrl);
      setReturnTargetCookie(redirect, pathname);
      return redirect;
    }

    // Roles come from app_metadata (service-role-set only). Non-admins are
    // treated as if the route does not exist.
    if (getAdminRoles(user).length === 0) {
      return new NextResponse(null, { status: 404 });
    }

    // Require AAL2 (MFA) for every admin route. The assurance level is read
    // from the verified token claims, not from user-controlled input.
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal?.currentLevel !== "aal2") {
      const mfaUrl = new URL("/signin", request.url);
      mfaUrl.searchParams.set("mfa", "required");
      const redirect = NextResponse.redirect(mfaUrl);
      setReturnTargetCookie(redirect, pathname);
      return redirect;
    }
  }

  if (isProtected) {
    // Issue #1047: authenticated profile documents and RSC payloads must never
    // be stored in the HTTP cache or restored from the back/forward cache, so
    // Back after sign-out cannot re-display PHI from a shared device.
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for static assets and image
     * optimization files, so the session cookie still gets refreshed on
     * every navigable page without doing this work for every asset.
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
