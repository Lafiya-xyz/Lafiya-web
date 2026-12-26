import { describe, expect, it } from "vitest";

import { DEFAULT_RETURN_PATH, sanitizeReturnPath } from "./safe-redirect";

/**
 * Issue #1028 fuzz corpus: known open-redirect and path-confusion payloads.
 * Every entry must fall back to DEFAULT_RETURN_PATH.
 */
const OPEN_REDIRECT_CORPUS: string[] = [
  "",
  "//evil.example",
  "///evil.example",
  "////evil.example",
  "//evil.example/profile",
  "/\\evil.example",
  "\\\\evil.example",
  "\\/evil.example",
  "/\\/evil.example",
  "https://evil.example",
  "http://evil.example",
  "https:evil.example",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "profile/security",
  " /profile",
  "/profile ",
  "/\t/evil.example",
  "/\n/evil.example",
  "/\r\nSet-Cookie:x=1",
  "/%2F%2Fevil.example",
  "/%2f%2fevil.example",
  "/%5C%5Cevil.example",
  "/%252F%252Fevil.example",
  "/%09/evil.example",
  "/%0d%0a",
  "/profile%2F..%2Fcard",
  "/profile/%2e%2e/card/c/abc",
  "/profile/../card/c/abc",
  "/profile/..%2fcard/c/abc",
  "/./card/c/abc",
  "/chw/../../card/c/abc",
  "/card/c/abc",
  "/card/c/abc/",
  "/card",
  "/card/abc",
  "/profiles",
  "/profile@evil.example",
  "/profile\u0000",
  "/profile /evil",
  "／／evil.example",
  "/／evil.example",
  " //evil.example",
  "/　evil",
  "/ﹼ/evil.example",
  "/%E2%80%AE/evil",
  "/<script>",
  "/profile<script>",
  "/" + "a".repeat(600),
  "/profile/" + "x".repeat(600),
];

describe("sanitizeReturnPath (#1028)", () => {
  it.each(OPEN_REDIRECT_CORPUS.map((payload) => [payload]))(
    "falls back to %j",
    (payload) => {
      expect(sanitizeReturnPath(payload)).toBe(DEFAULT_RETURN_PATH);
    },
  );

  it.each([undefined, null, 42, {}, ["/profile"]])(
    "rejects non-string input %j",
    (value) => {
      expect(sanitizeReturnPath(value)).toBe(DEFAULT_RETURN_PATH);
    },
  );

  it("never returns a capability path as a target", () => {
    for (const payload of OPEN_REDIRECT_CORPUS) {
      const result = sanitizeReturnPath(payload);
      expect(result.startsWith("/card")).toBe(false);
    }
    expect(sanitizeReturnPath("/card/c/some-token")).toBe(DEFAULT_RETURN_PATH);
  });

  it.each([
    "/profile",
    "/profile/",
    "/profile/security",
    "/profile/verify-step-up",
    "/chw",
    "/chw/visits/123",
    "/admin",
    "/admin/users",
  ])("accepts allowlisted path %s", (path) => {
    expect(sanitizeReturnPath(path)).toBe(path);
  });

  it("drops the fragment", () => {
    expect(sanitizeReturnPath("/profile/security#section")).toBe(
      "/profile/security",
    );
  });

  it("removes denylisted query keys and keeps the rest", () => {
    expect(
      sanitizeReturnPath("/profile/security?tab=mfa&access_token=abc&code=1"),
    ).toBe("/profile/security?tab=mfa");
  });

  it("keeps a same-origin query value without treating it as a host", () => {
    const result = sanitizeReturnPath("/profile?next=//evil.example#x");
    expect(result.startsWith("/profile")).toBe(true);
    expect(result.startsWith("//")).toBe(false);
  });

  it("drops the query entirely when every key is denylisted", () => {
    expect(sanitizeReturnPath("/profile?token=abc")).toBe("/profile");
  });
});
