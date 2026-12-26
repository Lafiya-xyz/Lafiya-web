import { readFileSync } from "node:fs";
import {
  argon2,
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  createPrivateKey,
  sign,
  verify,
} from "node:crypto";
import { describe, expect, it } from "vitest";

import { digestCapability, isCapabilityToken } from "@/lib/emergency/capability";
import { buildAad, type ClinicalField } from "@/lib/crypto/fields";

/**
 * Known-answer tests (KAT) for every primitive and Lafiya wire format used by
 * the app. Vectors live in contracts/crypto-kat-v1.json and are shared with
 * packages/protocol. Changing a frozen vector requires a new format version
 * and a review label (see contracts/CHANGELOG.md).
 */

type Vector = {
  name: string;
  primitive: string;
  source: string;
  [key: string]: unknown;
};

const vectors: Vector[] = JSON.parse(
  readFileSync(
    new URL("../../contracts/crypto-kat-v1.json", import.meta.url),
    "utf8",
  ),
).vectors;

const byPrimitive = (primitive: string) =>
  vectors.filter((vector) => vector.primitive === primitive);

const hex = (value: string) => Buffer.from(value, "hex");

function runArgon2(vector: Vector): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    argon2(
      "argon2id",
      {
        message: hex(vector.passwordHex as string),
        nonce: hex(vector.saltHex as string),
        secret: hex(vector.secretHex as string),
        associatedData: hex(vector.associatedDataHex as string),
        memory: vector.memory as number,
        passes: vector.passes as number,
        parallelism: vector.parallelism as number,
        tagLength: vector.tagLength as number,
      },
      (error, derived) => (error ? reject(error) : resolve(derived)),
    ),
  );
}

describe("crypto known-answer vectors (contracts/crypto-kat-v1.json)", () => {
  it("covers every primitive in the inventory", () => {
    const primitives = new Set(vectors.map((vector) => vector.primitive));
    expect([...primitives].sort()).toEqual([
      "aes-256-gcm",
      "argon2id",
      "base64url",
      "ed25519",
      "hmac-sha256",
      "lafiya-aad",
      "lafiya-capability-digest",
      "sha256",
    ]);
  });

  for (const vector of byPrimitive("sha256")) {
    it(vector.name, () => {
      expect(
        createHash("sha256").update(vector.input as string).digest("hex"),
      ).toBe(vector.digest);
    });
  }

  for (const vector of byPrimitive("hmac-sha256")) {
    it(vector.name, () => {
      expect(
        createHmac("sha256", vector.keyAscii as string)
          .update(vector.input as string)
          .digest("hex"),
      ).toBe(vector.mac);
    });
  }

  for (const vector of byPrimitive("aes-256-gcm")) {
    it(vector.name, () => {
      const cipher = createCipheriv(
        "aes-256-gcm",
        hex(vector.keyHex as string),
        hex(vector.nonceHex as string),
      );
      cipher.setAAD(hex(vector.aadHex as string));
      const ciphertext = Buffer.concat([
        cipher.update(hex(vector.plaintextHex as string)),
        cipher.final(),
      ]);
      expect(ciphertext.toString("hex")).toBe(vector.ciphertextHex);
      expect(cipher.getAuthTag().toString("hex")).toBe(vector.tagHex);
    });
  }

  for (const vector of byPrimitive("argon2id")) {
    it(vector.name, async () => {
      const derived = await runArgon2(vector);
      expect(derived.toString("hex")).toBe(vector.tagHex);
    });
  }

  for (const vector of byPrimitive("ed25519")) {
    it(vector.name, () => {
      // PKCS#8 wrapper around the raw 32-byte seed.
      const privateKey = createPrivateKey({
        key: Buffer.concat([
          Buffer.from("302e020100300506032b657004220420", "hex"),
          hex(vector.seedHex as string),
        ]),
        format: "der",
        type: "pkcs8",
      });
      // SPKI wrapper around the raw 32-byte public key.
      const publicKey = createPublicKey({
        key: Buffer.concat([
          Buffer.from("302a300506032b6570032100", "hex"),
          hex(vector.publicKeyHex as string),
        ]),
        format: "der",
        type: "spki",
      });
      const message = hex(vector.messageHex as string);
      const signature = sign(null, message, privateKey);
      expect(signature.toString("hex")).toBe(vector.signatureHex);
      expect(verify(null, message, publicKey, signature)).toBe(true);
    });
  }

  for (const vector of byPrimitive("base64url")) {
    it(vector.name, () => {
      const bytes =
        vector.bytesHex !== undefined
          ? hex(vector.bytesHex as string)
          : Buffer.from(vector.bytesAscii as string, "utf8");
      expect(bytes.toString("base64url")).toBe(vector.encoded);
      expect(Buffer.from(vector.encoded as string, "base64url")).toEqual(bytes);
    });
  }

  for (const vector of byPrimitive("lafiya-capability-digest")) {
    it(vector.name, () => {
      const raw = vector.rawCapability as string;
      expect(isCapabilityToken(raw)).toBe(true);
      expect(digestCapability(raw)).toBe(vector.digestHex);
    });
  }

  for (const vector of byPrimitive("lafiya-aad")) {
    it(vector.name, () => {
      expect(
        buildAad(
          vector.userId as string,
          vector.field as ClinicalField,
        ).toString("utf8"),
      ).toBe(vector.aad);
    });
  }
});
