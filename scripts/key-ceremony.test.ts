import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  appendEvents,
  checkAirGap,
  combineShares,
  crc16Xmodem,
  decodeShare,
  encodeShare,
  generateCeremony,
  main,
  signTranscript,
  splitSecret,
  strKeyEncode,
  verifyChain,
  verifyTranscript,
} from "./key-ceremony.mjs";

const OFFLINE = () => ({ lo: [{ address: "127.0.0.1", internal: true }] });
const VERSION_SECRET_SEED = 18 << 3;
const VERSION_PUBLIC_KEY = 6 << 3;

function witnessSeed() {
  const seed = randomBytes(32);
  return { seed, secret: strKeyEncode(VERSION_SECRET_SEED, seed) };
}

function generateWithWitnesses(witnessCount: number) {
  const { transcript, shares } = generateCeremony({
    purpose: "treasury",
    lead: "ceremony-lead",
    threshold: 3,
    shares: 5,
    createdAt: "2026-12-21T00:00:00Z",
    networkInterfaces: OFFLINE,
  });
  let signed = transcript;
  const witnesses: string[] = [];
  for (let i = 0; i < witnessCount; i++) {
    const { secret } = witnessSeed();
    signed = signTranscript(signed, secret);
    witnesses.push(signed.witnessSignatures.at(-1).witness);
  }
  return { transcript: signed, shares, witnesses };
}

describe("Shamir secret sharing", () => {
  it("reconstructs the secret from any threshold-sized subset", () => {
    const secret = randomBytes(32);
    const shares = splitSecret(secret, 3, 5);
    expect(shares).toHaveLength(5);
    expect(combineShares([shares[0], shares[2], shares[4]]).equals(secret)).toBe(true);
    expect(combineShares([shares[4], shares[1], shares[3]]).equals(secret)).toBe(true);
    expect(combineShares(shares).equals(secret)).toBe(true);
  });

  it("does not reconstruct the secret from fewer than threshold shares", () => {
    const secret = randomBytes(32);
    const shares = splitSecret(secret, 3, 5);
    expect(combineShares([shares[0], shares[1]]).equals(secret)).toBe(false);
  });

  it("rejects invalid parameters", () => {
    expect(() => splitSecret(randomBytes(32), 1, 5)).toThrow();
    expect(() => splitSecret(randomBytes(32), 6, 5)).toThrow();
  });
});

describe("StrKey and share encoding", () => {
  it("matches the CRC-16/XMODEM check value", () => {
    expect(crc16Xmodem(Buffer.from("123456789"))).toBe(0x31c3);
  });

  it("encodes public keys with a G prefix and 56 characters", () => {
    const key = strKeyEncode(VERSION_PUBLIC_KEY, randomBytes(32));
    expect(key).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it("round-trips a share and detects transcription errors", () => {
    const [share] = splitSecret(randomBytes(32), 2, 3);
    const encoded = encodeShare(share);
    const decoded = decodeShare(encoded);
    expect(decoded.x).toBe(share.x);
    expect(decoded.y.equals(share.y)).toBe(true);
    const corrupted = encoded.replace(/:[0-9a-f]{8}$/, ":00000000");
    expect(() => decodeShare(corrupted)).toThrow(/checksum/);
  });
});

describe("hash-chained transcript", () => {
  it("verifies an intact chain and detects tampering", () => {
    const entries = appendEvents([], [
      { type: "a", data: { n: 1 } },
      { type: "b", data: { n: 2 } },
    ]);
    expect(verifyChain(entries)).toEqual([]);
    const tampered = entries.map((entry, i) => (i === 0 ? { ...entry, data: { n: 9 } } : entry));
    expect(verifyChain(tampered).length).toBeGreaterThan(0);
  });
});

describe("generateCeremony", () => {
  it("produces a complete, self-checked transcript with a G... public key", () => {
    const { transcript, publicKey, shares } = generateCeremony({
      purpose: "attester",
      lead: "lead",
      threshold: 3,
      shares: 5,
      networkInterfaces: OFFLINE,
    });
    expect(publicKey).toMatch(/^G[A-Z2-7]{55}$/);
    expect(shares).toHaveLength(5);
    expect(transcript.entries.map((entry) => entry.type)).toEqual([
      "ceremony.started",
      "entropy.recorded",
      "key.generated",
      "shares.issued",
      "shares.self_check",
      "ceremony.completed",
    ]);
    expect(verifyChain(transcript.entries)).toEqual([]);
  });

  it("refuses to run on a network-connected machine unless explicitly allowed", () => {
    const online = () => ({ eth0: [{ address: "10.0.0.2", internal: false }] });
    expect(checkAirGap(online)).toEqual({ passed: false, onlineInterfaces: ["eth0"] });
    expect(() =>
      generateCeremony({ purpose: "treasury", lead: "lead", threshold: 2, shares: 3, networkInterfaces: online }),
    ).toThrow(/refusing to generate/);
    const allowed = generateCeremony({
      purpose: "treasury",
      lead: "lead",
      threshold: 2,
      shares: 3,
      networkInterfaces: online,
      allowOnline: true,
    });
    const entropy = allowed.transcript.entries.find((entry) => entry.type === "entropy.recorded");
    expect(entropy?.data.allowOnline).toBe(true);
  });
});

describe("witness signatures", () => {
  it("accepts a transcript signed by enough expected witnesses", () => {
    const { transcript, witnesses } = generateWithWitnesses(2);
    const result = verifyTranscript(transcript, { expectedWitnesses: witnesses, minWitnesses: 2 });
    expect(result.ok).toBe(true);
    expect(result.validWitnesses).toEqual([...witnesses].sort());
  });

  it("rejects when fewer than the minimum number of witnesses signed", () => {
    const { transcript, witnesses } = generateWithWitnesses(1);
    const result = verifyTranscript(transcript, { expectedWitnesses: witnesses, minWitnesses: 2 });
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/need 2 valid witness signatures/);
  });

  it("ignores witnesses outside the expected set", () => {
    const { transcript } = generateWithWitnesses(2);
    const result = verifyTranscript(transcript, { expectedWitnesses: [], minWitnesses: 1 });
    expect(result.ok).toBe(false);
  });

  it("rejects a transcript whose chain was edited after signing", () => {
    const { transcript, witnesses } = generateWithWitnesses(2);
    const edited = {
      ...transcript,
      entries: transcript.entries.map((entry, i) =>
        i === 2 ? { ...entry, data: { publicKey: "GEVIL" } } : entry,
      ),
    };
    const result = verifyTranscript(edited, { expectedWitnesses: witnesses, minWitnesses: 2 });
    expect(result.ok).toBe(false);
  });

  it("refuses a second signature from the same witness", () => {
    const { transcript } = generateWithWitnesses(0);
    const { secret } = witnessSeed();
    const once = signTranscript(transcript, secret);
    expect(() => signTranscript(once, secret)).toThrow(/already signed/);
  });
});

describe("secret seed is never written to disk", () => {
  it("writes only the public transcript and never the seed or shares", async () => {
    const writes: Array<{ path: string; text: string }> = [];
    const lines: string[] = [];
    const exit = await main(
      ["generate", "--purpose", "treasury", "--lead", "lead", "--threshold", "3", "--shares", "5", "--transcript", "t.json"],
      {
        stdout: (line: string) => lines.push(line),
        writeFile: (path: string, text: string) => writes.push({ path, text }),
        networkInterfaces: OFFLINE,
      },
    );
    expect(exit).toBe(0);

    // Only one file write, and it is the transcript.
    expect(writes.map((write) => write.path)).toEqual(["t.json"]);

    // Reconstruct the seed from the printed shares, as an attacker with 3 shares would.
    const shareLines = lines.filter((line) => line.startsWith("lfy1:"));
    expect(shareLines).toHaveLength(5);
    const shares = shareLines.slice(0, 3).map(decodeShare);
    const seed = combineShares(shares);
    const seedStrKey = strKeyEncode(VERSION_SECRET_SEED, seed);
    const seedHex = seed.toString("hex");

    const allOutput = [...lines, ...writes.map((write) => write.text)].join("\n");
    expect(allOutput).not.toContain(seedStrKey);
    expect(allOutput).not.toContain(seedHex);
    for (const write of writes) {
      expect(write.text).not.toMatch(/S[A-Z2-7]{55}/);
      expect(write.text).not.toContain("lfy1:");
    }
  });
});
