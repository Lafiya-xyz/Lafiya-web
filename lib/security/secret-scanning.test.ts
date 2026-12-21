import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  parseLeakReports,
  processLeakReports,
  verifySecretScanningRequest,
  verifySecretScanningSignature,
} from "./secret-scanning";

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const KEY_ID = "fixture-key-1";

function signedRequest(rawBody: string, signer = privateKey) {
  const signature = sign("sha256", Buffer.from(rawBody, "utf8"), signer).toString("base64");
  return { keyId: KEY_ID, signature };
}

const resolveFixtureKey = async (keyId: string) => (keyId === KEY_ID ? publicPem : null);

const fixtureBody = JSON.stringify([
  {
    token: "lfy_live_abcdefghijklmnopqrstuvwxyzABCD_000000",
    type: "lafiya_partner_api_key",
    url: "https://github.com/example/repo/blob/main/.env",
    source: "commit",
  },
]);

describe("secret-scanning signature verification", () => {
  it("accepts a body signed with the scanner's key", async () => {
    const ok = await verifySecretScanningRequest(fixtureBody, signedRequest(fixtureBody), resolveFixtureKey);
    expect(ok).toBe(true);
  });

  it("rejects a tampered body", async () => {
    const signed = signedRequest(fixtureBody);
    const tampered = fixtureBody.replace("commit", "issue");
    expect(await verifySecretScanningRequest(tampered, signed, resolveFixtureKey)).toBe(false);
  });

  it("rejects a body signed by a different key", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    expect(
      await verifySecretScanningRequest(fixtureBody, signedRequest(fixtureBody, other), resolveFixtureKey),
    ).toBe(false);
  });

  it("rejects unknown key ids and missing headers", async () => {
    expect(
      await verifySecretScanningRequest(fixtureBody, { keyId: "other", signature: "AAAA" }, resolveFixtureKey),
    ).toBe(false);
    expect(await verifySecretScanningRequest(fixtureBody, { keyId: null, signature: null }, resolveFixtureKey)).toBe(
      false,
    );
  });

  it("never throws on a malformed signature", () => {
    expect(verifySecretScanningSignature(fixtureBody, "%%%not-base64%%%", publicPem)).toBe(false);
  });
});

describe("parseLeakReports", () => {
  it("accepts an array of token objects", () => {
    const reports = parseLeakReports(JSON.parse(fixtureBody));
    expect(reports).toHaveLength(1);
    expect(reports?.[0].token).toMatch(/^lfy_live_/);
  });

  it("rejects non-arrays and items without a token", () => {
    expect(parseLeakReports({ token: "x" })).toBeNull();
    expect(parseLeakReports([{ type: "x" }])).toBeNull();
    expect(parseLeakReports(["lfy_live_x"])).toBeNull();
  });
});

describe("processLeakReports", () => {
  it("revokes matching keys and labels each token by outcome", async () => {
    const revoke = vi
      .fn()
      .mockResolvedValueOnce("revoked")
      .mockResolvedValueOnce("already_revoked")
      .mockResolvedValueOnce("unknown");
    const reports = parseLeakReports([
      { token: "a", type: "t1", url: "https://x", source: "commit" },
      { token: "b" },
      { token: "c" },
    ]) ?? [];

    const first = await processLeakReports(reports, revoke);
    expect(first).toEqual([
      { token_raw: "a", token_type: "t1", label: "revoked" },
      { token_raw: "b", token_type: "unknown", label: "revoked" },
      { token_raw: "c", token_type: "unknown", label: "false_positive" },
    ]);
    expect(revoke).toHaveBeenNthCalledWith(1, "a", { source: "commit", reportUrl: "https://x" });
  });

  it("propagates revocation failures so the scanner retries", async () => {
    const revoke = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(processLeakReports([{ token: "a" }], revoke)).rejects.toThrow("db down");
  });
});
