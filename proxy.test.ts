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

  it("does not apply the bearer-URL header set to unrelated routes", async () => {
    const request = new NextRequest("http://localhost:3000/");

    const response = await proxy(request);

    expect(response.headers.get("Cache-Control")).not.toBe(
      "private, no-store, max-age=0",
    );
  });
});

describe("proxy Host allowlist in production (#1027)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a Host outside PUBLIC_ORIGINS with 421 in production", async () => {
    vi.stubEnv("LAFIYA_DEPLOYMENT_ENV", "production");
    vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");

    const request = new NextRequest("https://evil.example/card/abc", {
      headers: { host: "evil.example" },
    });

    const response = await proxy(request);

    expect(response.status).toBe(421);
  });

  it("serves a Host inside PUBLIC_ORIGINS in production", async () => {
    vi.stubEnv("LAFIYA_DEPLOYMENT_ENV", "production");
    vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");

    const request = new NextRequest("https://lafiya.xyz/", {
      headers: { host: "lafiya.xyz" },
    });

    const response = await proxy(request);

    expect(response.status).not.toBe(421);
  });

  it("does not enforce the allowlist outside production", async () => {
    vi.stubEnv("LAFIYA_DEPLOYMENT_ENV", "preview");
    vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");

    const request = new NextRequest("http://localhost:3000/", {
      headers: { host: "localhost:3000" },
    });

    const response = await proxy(request);

    expect(response.status).not.toBe(421);
  });
});
