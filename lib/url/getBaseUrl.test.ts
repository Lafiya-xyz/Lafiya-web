/**
 * Unit tests for lib/url/getBaseUrl.ts (issue #1027)
 *
 * getBaseUrl() only ever returns an origin from the PUBLIC_ORIGINS allowlist.
 * Request headers may select between allowed origins by host, but a host that
 * is not allowlisted falls back to the primary origin and is logged.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock next/headers and the logger before importing the module under test.
// ---------------------------------------------------------------------------
const mockHeadersGet = vi.fn<[string], string | null>();
const mockLogWarn = vi.fn();

vi.mock("next/headers", () => ({
  headers: () => ({
    get: mockHeadersGet,
  }),
}));

vi.mock("@/lib/logging/logger", () => ({
  logWarn: (...args: unknown[]) => mockLogWarn(...args),
}));

import { getBaseUrl } from "./getBaseUrl";

function mockHeaders(values: Record<string, string | null>) {
  mockHeadersGet.mockImplementation((name: string) => values[name] ?? null);
}

describe("getBaseUrl", () => {
  const originalPublicOrigins = process.env.PUBLIC_ORIGINS;
  const originalVercelEnv = process.env.VERCEL_ENV;

  beforeEach(() => {
    mockHeadersGet.mockReset();
    mockLogWarn.mockReset();
    process.env.PUBLIC_ORIGINS = "https://lafiya.xyz,https://staging.lafiya.xyz";
    delete process.env.VERCEL_ENV;
  });

  afterEach(() => {
    if (originalPublicOrigins === undefined) delete process.env.PUBLIC_ORIGINS;
    else process.env.PUBLIC_ORIGINS = originalPublicOrigins;
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
  });

  it("returns the primary origin when the host matches it", async () => {
    mockHeaders({ "x-forwarded-host": "lafiya.xyz", host: "lafiya.xyz" });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("lets the request select another allowlisted origin", async () => {
    mockHeaders({
      "x-forwarded-host": "staging.lafiya.xyz",
      host: "staging.lafiya.xyz",
    });

    expect(await getBaseUrl()).toBe("https://staging.lafiya.xyz");
  });

  it("never produces a link to a host outside the allowlist", async () => {
    mockHeaders({ "x-forwarded-host": "evil.example", host: "lafiya.xyz" });

    const url = await getBaseUrl();
    expect(url).toBe("https://lafiya.xyz");
    expect(url).not.toContain("evil.example");
  });

  it("ignores a spoofed x-forwarded-proto and keeps the configured scheme", async () => {
    mockHeaders({
      "x-forwarded-host": "lafiya.xyz",
      "x-forwarded-proto": "http",
    });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
  });

  it("logs a host_header_rejected event for a foreign host", async () => {
    mockHeaders({ "x-forwarded-host": "evil.example", host: "lafiya.xyz" });

    await getBaseUrl();
    expect(mockLogWarn).toHaveBeenCalledWith(
      "host_header_rejected",
      expect.objectContaining({ requestedHost: "evil.example" }),
    );
  });

  it("falls back to the primary origin when no host header is present", async () => {
    mockHeaders({ "x-forwarded-host": null, host: null });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("uses the first entry of x-forwarded-host when a proxy chain appends hosts", async () => {
    mockHeaders({
      "x-forwarded-host": "staging.lafiya.xyz, evil.example",
      host: "lafiya.xyz",
    });

    expect(await getBaseUrl()).toBe("https://staging.lafiya.xyz");
  });

  it("matches the Vercel preview origin derived from VERCEL_URL", async () => {
    delete process.env.PUBLIC_ORIGINS;
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "lafiya-web-git-feat-abc123.vercel.app";
    process.env.VERCEL_BRANCH_URL = "lafiya-web-git-feat.vercel.app";

    mockHeaders({
      "x-forwarded-host": "lafiya-web-git-feat-abc123.vercel.app",
      host: "lafiya-web-git-feat-abc123.vercel.app",
    });

    expect(await getBaseUrl()).toBe(
      "https://lafiya-web-git-feat-abc123.vercel.app",
    );

    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_BRANCH_URL;
  });

  it("does not trust a Host header on a preview when it is not the derived origin", async () => {
    delete process.env.PUBLIC_ORIGINS;
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "lafiya-web-git-feat-abc123.vercel.app";

    mockHeaders({ "x-forwarded-host": "evil.example", host: "evil.example" });

    expect(await getBaseUrl()).toBe(
      "https://lafiya-web-git-feat-abc123.vercel.app",
    );

    delete process.env.VERCEL_URL;
  });

  it("defaults to localhost outside production when PUBLIC_ORIGINS is unset", async () => {
    delete process.env.PUBLIC_ORIGINS;
    mockHeaders({ "x-forwarded-host": null, host: "localhost:3000" });

    expect(await getBaseUrl()).toBe("http://localhost:3000");
  });

  it("does not include a trailing slash", async () => {
    mockHeaders({ "x-forwarded-host": "lafiya.xyz" });

    expect((await getBaseUrl()).endsWith("/")).toBe(false);
  });
});
