import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// docs/card-caching-strategy.md is the source of truth for what the live
// /card/* response headers must be: "Live: /card/* uses dynamic,
// `private, no-store` responses. Referrer, CSP, and robot headers protect
// the bearer URL from third-party leakage." This test pins that contract
// down so a future proxy.ts edit can't silently regress the offline
// strategy documented there.

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null } }),
    },
  })),
}));

vi.mock("@/lib/env", () => ({
  clientEnv: {
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon-key",
  },
}));

import { proxy } from "./proxy";

describe("proxy headers for /card/[id]", () => {
  it("matches the caching strategy documented in docs/card-caching-strategy.md", async () => {
    const request = new NextRequest(
      "http://localhost:3000/card/11111111-1111-1111-1111-111111111111",
    );

    const response = await proxy(request);

    // "Live: /card/* uses dynamic, `private, no-store` responses."
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0",
    );
    // "Referrer, CSP, and robot headers protect the bearer URL from
    // third-party leakage."
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Robots-Tag")).toBe(
      "noindex, nofollow, noarchive",
    );
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'",
    );
  });

  it("answers 421 Misdirected Request in production for a foreign Host (issue #1027)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");
    try {
      const request = new NextRequest("https://evil.example/profile", {
        headers: { host: "evil.example" },
      });

      const response = await proxy(request);

      expect(response.status).toBe(421);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("serves an allowlisted Host in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");
    try {
      const request = new NextRequest("https://lafiya.xyz/", {
        headers: { host: "lafiya.xyz" },
      });

      const response = await proxy(request);

      expect(response.status).not.toBe(421);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not apply the bearer-URL header set to unrelated routes", async () => {
    const request = new NextRequest("http://localhost:3000/");

    const response = await proxy(request);

    expect(response.headers.get("Cache-Control")).not.toBe(
      "private, no-store, max-age=0",
    );
  });
});

describe("proxy cache headers for authenticated routes (#1047)", () => {
  // Every authenticated route must be served `no-store` so Back after
  // sign-out cannot restore PHI from the HTTP or back/forward cache.
  const AUTHENTICATED_PATHS = [
    "/profile",
    "/profile/privacy",
    "/profile/security",
    "/profile/consent/history",
  ];

  it.each(AUTHENTICATED_PATHS)(
    "serves %s as private, no-store for a signed-in user",
    async (pathname) => {
      const { createServerClient } = await import("@supabase/ssr");
      vi.mocked(createServerClient).mockReturnValueOnce({
        auth: {
          getUser: vi.fn().mockResolvedValue({
            data: { user: { id: "user-1", app_metadata: {} } },
          }),
          getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
        },
        rpc: vi.fn(),
      } as never);

      const response = await proxy(
        new NextRequest(`http://localhost:3000${pathname}`),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-store, max-age=0",
      );
    },
  );
});
