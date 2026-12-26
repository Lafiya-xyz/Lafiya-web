import { describe, expect, it } from "vitest";
import katFile from "./test-vectors/crypto-kat-v1.json" assert { type: "json" };

/**
 * Known-answer vectors shared with contracts/crypto-kat-v1.json. This runs the
 * primitives through Web Crypto, the cross-runtime path used by
 * computeRevisionCommitment when Node's crypto module is unavailable.
 */

const toHex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const byPrimitive = (primitive: string) =>
  katFile.vectors.filter((vector) => vector.primitive === primitive);

describe("crypto known-answer vectors via Web Crypto", () => {
  for (const vector of byPrimitive("sha256")) {
    it(vector.name, async () => {
      const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(vector.input),
      );
      expect(toHex(digest)).toBe(vector.digest);
    });
  }

  for (const vector of byPrimitive("hmac-sha256")) {
    it(vector.name, async () => {
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(vector.keyAscii),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const mac = await globalThis.crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(vector.input),
      );
      expect(toHex(mac)).toBe(vector.mac);
    });
  }
});
