import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  crc32,
  generatePartnerKey,
  isAcceptedPartnerKeyFormat,
  isWellFormedPartnerKey,
  LEGACY_PARTNER_KEY_PATTERN,
} from "./partner-keys";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomString(length: number, alphabet: string): string {
  let out = "";
  for (const byte of randomBytes(length)) out += alphabet[byte % alphabet.length];
  return out;
}

describe("crc32", () => {
  it("matches the standard IEEE check value", () => {
    expect(crc32("123456789")).toBe(0xcbf43926);
  });
});

describe("partner key format", () => {
  it("issues keys in the lfy_live_<base62>_<base62 checksum> shape", () => {
    const { key, prefix, hash } = generatePartnerKey();
    expect(key).toMatch(/^lfy_live_[0-9A-Za-z]{30}_[0-9A-Za-z]{6}$/);
    expect(prefix).toHaveLength(12);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedPartnerKey(key)).toBe(true);
  });

  it("issues distinct keys", () => {
    const keys = new Set(Array.from({ length: 200 }, () => generatePartnerKey().key));
    expect(keys.size).toBe(200);
  });

  it("rejects a valid-looking key whose checksum was altered", () => {
    const { key } = generatePartnerKey();
    const body = key.slice(0, -6);
    const original = key.slice(-6);
    const altered = original === "000000" ? "000001" : "000000";
    expect(isWellFormedPartnerKey(`${body}${altered}`)).toBe(false);
  });

  it("rejects a key whose secret was altered", () => {
    const { key } = generatePartnerKey();
    const flipped = key.slice(0, 9) + (key[9] === "A" ? "B" : "A") + key.slice(10);
    expect(isWellFormedPartnerKey(flipped)).toBe(false);
  });

  it("rejects checksum values outside the 32-bit range", () => {
    const random = "a".repeat(30);
    expect(isWellFormedPartnerKey(`lfy_live_${random}_zzzzzz`)).toBe(false);
  });

  // Property: at least 99.9% of random strings that carry the prefix and have
  // the right shape must fail the checksum. The checksum space is 2^32, so the
  // expected acceptance rate is ~2.3e-10; 20k samples make a single false
  // accept astronomically unlikely.
  it("rejects at least 99.9% of random prefixed strings (property)", () => {
    const samples = 20_000;
    let accepted = 0;
    for (let i = 0; i < samples; i++) {
      const candidate = `lfy_live_${randomString(30, BASE62)}_${randomString(6, BASE62)}`;
      if (isWellFormedPartnerKey(candidate)) accepted++;
    }
    expect((samples - accepted) / samples).toBeGreaterThanOrEqual(0.999);
  });

  it("still accepts legacy keys until they expire", () => {
    const legacy = `lfy_${"0123456789ab"}_${randomBytes(32).toString("base64url")}`;
    expect(legacy.length).toBeGreaterThan(0);
    expect(LEGACY_PARTNER_KEY_PATTERN.test(legacy)).toBe(true);
    expect(isAcceptedPartnerKeyFormat(legacy)).toBe(true);
    expect(isAcceptedPartnerKeyFormat("lfy_live_nope")).toBe(false);
  });
});
