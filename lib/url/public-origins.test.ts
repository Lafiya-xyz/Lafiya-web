import { describe, expect, it } from "vitest";

import {
  DEV_DEFAULT_PUBLIC_ORIGIN,
  parsePublicOrigins,
  resolvePublicOrigins,
} from "./public-origins";

describe("parsePublicOrigins (issue #1027)", () => {
  it("normalises entries to bare origins and keeps the first as primary", () => {
    expect(parsePublicOrigins(" https://lafiya.xyz/ , https://Staging.lafiya.xyz:443 ")).toEqual([
      "https://lafiya.xyz",
      "https://staging.lafiya.xyz",
    ]);
  });

  it("drops duplicate entries", () => {
    expect(parsePublicOrigins("https://lafiya.xyz,https://lafiya.xyz")).toEqual([
      "https://lafiya.xyz",
    ]);
  });

  it("allows plain http only for loopback hosts", () => {
    expect(parsePublicOrigins("http://localhost:3000")).toEqual([
      "http://localhost:3000",
    ]);
    expect(() => parsePublicOrigins("http://lafiya.xyz")).toThrow(/https/);
  });

  it("rejects entries that are not bare origins", () => {
    expect(() => parsePublicOrigins("https://lafiya.xyz/card")).toThrow(/bare origin/);
    expect(() => parsePublicOrigins("https://user:pw@lafiya.xyz")).toThrow(/bare origin/);
    expect(() => parsePublicOrigins("https://lafiya.xyz?x=1")).toThrow(/bare origin/);
  });

  it("rejects non-URL and non-http(s) entries", () => {
    expect(() => parsePublicOrigins("lafiya.xyz")).toThrow(/absolute URL/);
    expect(() => parsePublicOrigins("ftp://lafiya.xyz")).toThrow(/http\(s\)/);
  });

  it("rejects an empty list", () => {
    expect(() => parsePublicOrigins(" , ")).toThrow(/at least one/);
  });
});

describe("resolvePublicOrigins (issue #1027)", () => {
  it("uses PUBLIC_ORIGINS when set", () => {
    expect(
      resolvePublicOrigins({ PUBLIC_ORIGINS: "https://lafiya.xyz" } as NodeJS.ProcessEnv),
    ).toEqual(["https://lafiya.xyz"]);
  });

  it("derives preview origins from VERCEL_BRANCH_URL and VERCEL_URL only", () => {
    expect(
      resolvePublicOrigins({
        VERCEL_ENV: "preview",
        VERCEL_BRANCH_URL: "lafiya-web-git-feat.vercel.app",
        VERCEL_URL: "lafiya-web-abc123.vercel.app",
      } as NodeJS.ProcessEnv),
    ).toEqual([
      "https://lafiya-web-git-feat.vercel.app",
      "https://lafiya-web-abc123.vercel.app",
    ]);
  });

  it("prefers an explicit PUBLIC_ORIGINS over the Vercel-derived preview origins", () => {
    expect(
      resolvePublicOrigins({
        PUBLIC_ORIGINS: "https://lafiya.xyz",
        VERCEL_ENV: "preview",
        VERCEL_URL: "lafiya-web-abc123.vercel.app",
      } as NodeJS.ProcessEnv),
    ).toEqual(["https://lafiya.xyz"]);
  });

  it("falls back to localhost outside production", () => {
    expect(resolvePublicOrigins({} as NodeJS.ProcessEnv)).toEqual([
      DEV_DEFAULT_PUBLIC_ORIGIN,
    ]);
  });
});
