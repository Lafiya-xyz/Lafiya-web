import { describe, expect, it } from "vitest";

import {
  decodeReturnTarget,
  encodeReturnTarget,
  RETURN_TARGET_TTL_SECONDS,
} from "./return-target";

const KEY = "k".repeat(32);
const OTHER_KEY = "o".repeat(32);
const NOW = 1_800_000_000;

describe("signed return-target cookie (#1028)", () => {
  it("round-trips an allowlisted path within its TTL", () => {
    const value = encodeReturnTarget("/profile/security", NOW, KEY);
    expect(decodeReturnTarget(value, NOW + 10, KEY)).toBe("/profile/security");
  });

  it("falls back to /profile when the cookie is absent", () => {
    expect(decodeReturnTarget(undefined, NOW, KEY)).toBe("/profile");
  });

  it("rejects a cookie signed with a different key", () => {
    const value = encodeReturnTarget("/admin/users", NOW, OTHER_KEY);
    expect(decodeReturnTarget(value, NOW, KEY)).toBe("/profile");
  });

  it("rejects a tampered path even when the attacker keeps the signature", () => {
    const value = encodeReturnTarget("/profile/security", NOW, KEY);
    const [, expiresAt, signature] = value.split(".");
    const forged = Buffer.from("//evil.example", "utf8").toString("base64url");
    expect(decodeReturnTarget(`${forged}.${expiresAt}.${signature}`, NOW, KEY)).toBe(
      "/profile",
    );
  });

  it("rejects an expired cookie", () => {
    const value = encodeReturnTarget("/profile/security", NOW, KEY);
    expect(
      decodeReturnTarget(value, NOW + RETURN_TARGET_TTL_SECONDS, KEY),
    ).toBe("/profile");
  });

  it("rejects an expiry pushed beyond the TTL window", () => {
    const value = encodeReturnTarget("/profile/security", NOW, KEY);
    const [path, , signature] = value.split(".");
    const extended = `${path}.${NOW + 10 * RETURN_TARGET_TTL_SECONDS}`;
    expect(decodeReturnTarget(`${extended}.${signature}`, NOW, KEY)).toBe(
      "/profile",
    );
  });

  it("never encodes a capability path as a valid target", () => {
    const value = encodeReturnTarget("/card/c/secret-token", NOW, KEY);
    expect(decodeReturnTarget(value, NOW, KEY)).toBe("/profile");
  });

  it.each(["", "garbage", "a.b", "a.b.c.d"])("rejects malformed value %j", (value) => {
    expect(decodeReturnTarget(value, NOW, KEY)).toBe("/profile");
  });
});
