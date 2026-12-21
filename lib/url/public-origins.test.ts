import { describe, expect, it } from "vitest";

import {
  effectivePublicOrigins,
  isProductionDeployment,
  LOCAL_DEV_PUBLIC_ORIGINS,
  PublicOriginsError,
  resolvePublicOrigins,
} from "./public-origins";

describe("resolvePublicOrigins (#1027)", () => {
  it("parses a comma-separated allowlist, primary first, deduplicated", () => {
    expect(
      resolvePublicOrigins({
        PUBLIC_ORIGINS:
          " https://lafiya.xyz , https://www.lafiya.xyz,https://lafiya.xyz/",
      }),
    ).toEqual(["https://lafiya.xyz", "https://www.lafiya.xyz"]);
  });

  it("returns an empty list when nothing is configured", () => {
    expect(resolvePublicOrigins({})).toEqual([]);
    expect(resolvePublicOrigins({ PUBLIC_ORIGINS: "  " })).toEqual([]);
  });

  it("rejects entries that are not bare origins, without echoing the value", () => {
    expect(() =>
      resolvePublicOrigins({ PUBLIC_ORIGINS: "https://lafiya.xyz/card" }),
    ).toThrow(PublicOriginsError);
    expect(() =>
      resolvePublicOrigins({ PUBLIC_ORIGINS: "https://user:pw@lafiya.xyz" }),
    ).toThrow(PublicOriginsError);
    expect(() =>
      resolvePublicOrigins({ PUBLIC_ORIGINS: "ftp://lafiya.xyz" }),
    ).toThrow(PublicOriginsError);
    expect(() =>
      resolvePublicOrigins({ PUBLIC_ORIGINS: "not a url" }),
    ).toThrow(/PUBLIC_ORIGINS entry is not a valid URL/);
  });

  it("derives the origin from VERCEL_URL and VERCEL_BRANCH_URL on previews only", () => {
    expect(
      resolvePublicOrigins({
        VERCEL_ENV: "preview",
        VERCEL_URL: "app-git-feat-abc.vercel.app",
        VERCEL_BRANCH_URL: "app-git-feat.vercel.app",
        PUBLIC_ORIGINS: "https://lafiya.xyz",
      }),
    ).toEqual([
      "https://app-git-feat-abc.vercel.app",
      "https://app-git-feat.vercel.app",
    ]);
  });

  it("ignores PUBLIC_ORIGINS on previews", () => {
    expect(
      resolvePublicOrigins({
        VERCEL_ENV: "preview",
        PUBLIC_ORIGINS: "https://lafiya.xyz",
      }),
    ).toEqual([]);
  });
});

describe("effectivePublicOrigins (#1027)", () => {
  it("falls back to the local-dev origins when nothing is configured", () => {
    expect(effectivePublicOrigins({})).toEqual([...LOCAL_DEV_PUBLIC_ORIGINS]);
  });

  it("uses the configured origins when present", () => {
    expect(
      effectivePublicOrigins({ PUBLIC_ORIGINS: "https://lafiya.xyz" }),
    ).toEqual(["https://lafiya.xyz"]);
  });
});

describe("isProductionDeployment (#1027)", () => {
  it("is true for production and mainnet only", () => {
    expect(isProductionDeployment({ LAFIYA_DEPLOYMENT_ENV: "production" })).toBe(
      true,
    );
    expect(isProductionDeployment({ LAFIYA_DEPLOYMENT_ENV: "mainnet" })).toBe(
      true,
    );
    expect(isProductionDeployment({ LAFIYA_DEPLOYMENT_ENV: "staging" })).toBe(
      false,
    );
    expect(isProductionDeployment({})).toBe(false);
  });
});
