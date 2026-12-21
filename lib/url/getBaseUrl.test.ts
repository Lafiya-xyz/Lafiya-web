/**
 * Unit tests for lib/url/getBaseUrl.ts (issue #1027)
 *
 * getBaseUrl() must only ever return an origin from the configured
 * PUBLIC_ORIGINS allowlist. Request headers may select between allowed
 * origins but can never introduce a new one.
 *
 * We mock next/headers so tests run without a real HTTP context.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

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

// Import after the mocks are registered.
import { getBaseUrl } from "./getBaseUrl";

function mockHeaders(values: Record<string, string | null>) {
  mockHeadersGet.mockImplementation((name: string) => values[name] ?? null);
}

const PRODUCTION_ORIGINS = "https://lafiya.xyz,https://www.lafiya.xyz";

describe("getBaseUrl (PUBLIC_ORIGINS allowlist)", () => {
  beforeEach(() => {
    mockHeadersGet.mockReset();
    mockLogWarn.mockReset();
    vi.stubEnv("PUBLIC_ORIGINS", PRODUCTION_ORIGINS);
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("VERCEL_URL", "");
    vi.stubEnv("VERCEL_BRANCH_URL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the primary origin when no host headers are present", async () => {
    mockHeaders({ "x-forwarded-host": null, host: null });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("never produces a link to an attacker host from X-Forwarded-Host", async () => {
    mockHeaders({
      "x-forwarded-host": "evil.example",
      host: "lafiya.xyz",
      "x-forwarded-proto": "https",
    });

    const url = await getBaseUrl();
    expect(url).toBe("https://lafiya.xyz");
    expect(url).not.toContain("evil.example");
    expect(mockLogWarn).toHaveBeenCalledWith(
      "host_header_rejected",
      expect.objectContaining({
        host: "evil.example",
        fallback: "https://lafiya.xyz",
      }),
    );
  });

  it("never produces a link to an attacker host from Host when no forwarded host is set", async () => {
    mockHeaders({
      "x-forwarded-host": null,
      host: "evil.example",
      "x-forwarded-proto": "https",
    });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
    expect(mockLogWarn).toHaveBeenCalledWith(
      "host_header_rejected",
      expect.objectContaining({ host: "evil.example" }),
    );
  });

  it("ignores X-Forwarded-Proto and does not introduce a scheme or port", async () => {
    mockHeaders({
      "x-forwarded-host": "lafiya.xyz:8443",
      host: null,
      "x-forwarded-proto": "http",
    });

    expect(await getBaseUrl()).toBe("https://lafiya.xyz");
  });

  it("selects an allowed alternate origin named by the forwarded host", async () => {
    mockHeaders({
      "x-forwarded-host": "www.lafiya.xyz",
      host: "lafiya.xyz",
      "x-forwarded-proto": "https",
    });

    expect(await getBaseUrl()).toBe("https://www.lafiya.xyz");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("matches the forwarded host case-insensitively", async () => {
    mockHeaders({ "x-forwarded-host": "WWW.Lafiya.XYZ", host: null });

    expect(await getBaseUrl()).toBe("https://www.lafiya.xyz");
  });

  it("uses only the first entry of a comma-separated forwarded host list", async () => {
    mockHeaders({
      "x-forwarded-host": "www.lafiya.xyz, evil.example",
      host: null,
    });

    expect(await getBaseUrl()).toBe("https://www.lafiya.xyz");
  });

  it("returns no trailing slash", async () => {
    mockHeaders({ "x-forwarded-host": "lafiya.xyz", host: null });

    expect((await getBaseUrl()).endsWith("/")).toBe(false);
  });

  it("keeps local development working with the built-in local origins", async () => {
    vi.stubEnv("PUBLIC_ORIGINS", "");
    mockHeaders({ "x-forwarded-host": null, host: "localhost:3000" });

    expect(await getBaseUrl()).toBe("http://localhost:3000");
  });

  it("falls back to the local origin for an unknown host when nothing is configured", async () => {
    vi.stubEnv("PUBLIC_ORIGINS", "");
    mockHeaders({ "x-forwarded-host": "evil.example", host: null });

    expect(await getBaseUrl()).toBe("http://localhost:3000");
  });

  describe("preview deployments", () => {
    beforeEach(() => {
      vi.stubEnv("PUBLIC_ORIGINS", "https://lafiya.xyz");
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("VERCEL_URL", "my-app-git-feat-abc123.vercel.app");
      vi.stubEnv("VERCEL_BRANCH_URL", "my-app-git-feat.vercel.app");
    });

    it("produces the preview deployment's own link", async () => {
      mockHeaders({
        "x-forwarded-host": "my-app-git-feat-abc123.vercel.app",
        host: "my-app-git-feat-abc123.vercel.app",
        "x-forwarded-proto": "https",
      });

      expect(await getBaseUrl()).toBe(
        "https://my-app-git-feat-abc123.vercel.app",
      );
    });

    it("produces the branch alias link", async () => {
      mockHeaders({ "x-forwarded-host": "my-app-git-feat.vercel.app" });

      expect(await getBaseUrl()).toBe("https://my-app-git-feat.vercel.app");
    });

    it("ignores PUBLIC_ORIGINS and rejects production hosts on previews", async () => {
      mockHeaders({ "x-forwarded-host": "lafiya.xyz" });

      expect(await getBaseUrl()).toBe(
        "https://my-app-git-feat-abc123.vercel.app",
      );
      expect(mockLogWarn).toHaveBeenCalledWith(
        "host_header_rejected",
        expect.anything(),
      );
    });
  });
});
