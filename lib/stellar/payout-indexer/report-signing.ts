/**
 * Ed25519 signing/verification for funder reports.
 *
 * Reuses the Stellar keypair primitives already a dependency
 * (`@stellar/stellar-sdk`'s `Keypair` wraps libsodium/tweetnacl Ed25519, the
 * same signature scheme SEP-1/stellar.toml expects for a SIGNING_KEY), so no
 * new crypto dependency is introduced. The report-signing key is a distinct
 * keypair from any on-chain payout account -- it never moves funds, it only
 * signs report bytes -- and should be provisioned separately.
 */

import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";

export interface SignedReport {
  /** base64-encoded detached Ed25519 signature over the canonical report bytes. */
  signature: string;
  /** Stellar-format (G...) public key of the signer, publishable in stellar.toml. */
  signerPublicKey: string;
}

/**
 * A report that has been signed and locked as part of closing an accounting
 * period. `canonicalBytes` is the exact byte sequence that was signed; it is
 * persisted alongside the signature so that a re-generated report for a closed
 * period can be compared byte-for-byte against the signed original.
 */
export interface LockedReport extends SignedReport {
  /** base64-encoded canonical report bytes that were signed. */
  canonicalBytes: string;
  /** SHA-256 (hex) of the canonical report bytes, for cheap equality checks. */
  contentHash: string;
}

export function signReportBytes(bytes: Buffer, signingKeypair: Keypair): SignedReport {
  const signature = signingKeypair.sign(bytes);
  return {
    signature: signature.toString("base64"),
    signerPublicKey: signingKeypair.publicKey(),
  };
}

export function verifyReportSignature(
  bytes: Buffer,
  signature: string,
  signerPublicKey: string,
): boolean {
  const keypair = Keypair.fromPublicKey(signerPublicKey);
  return keypair.verify(bytes, Buffer.from(signature, "base64"));
}

/**
 * Signs canonical report bytes and returns a lockable record. The canonical
 * bytes are retained (base64) so the signed original can be reproduced and
 * verified later without re-deriving them from mutable state.
 */
export function signLockedReport(bytes: Buffer, signingKeypair: Keypair): LockedReport {
  const signed = signReportBytes(bytes, signingKeypair);
  return {
    ...signed,
    canonicalBytes: bytes.toString("base64"),
    contentHash: sha256Hex(bytes),
  };
}

/**
 * Verifies a locked report: checks that the signature is valid over the
 * stored canonical bytes and that the stored content hash matches them.
 */
export function verifyLockedReport(report: LockedReport): boolean {
  const bytes = Buffer.from(report.canonicalBytes, "base64");
  if (sha256Hex(bytes) !== report.contentHash) {
    return false;
  }
  return verifyReportSignature(bytes, report.signature, report.signerPublicKey);
}

/**
 * Returns true when `regeneratedBytes` are byte-identical to the canonical
 * bytes of the signed original locked report.
 */
export function isByteIdenticalToLockedReport(
  regeneratedBytes: Buffer,
  report: LockedReport,
): boolean {
  const original = Buffer.from(report.canonicalBytes, "base64");
  return original.equals(regeneratedBytes);
}

/**
 * Asserts that a re-generated report for a closed period is byte-identical to
 * the signed original. Throws with a descriptive error otherwise.
 */
export function assertByteIdenticalToLockedReport(
  regeneratedBytes: Buffer,
  report: LockedReport,
): void {
  if (!isByteIdenticalToLockedReport(regeneratedBytes, report)) {
    throw new Error(
      `Re-generated report is not byte-identical to the signed original (expected hash ${report.contentHash}, got ${sha256Hex(regeneratedBytes)})`,
    );
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Loads the server-side signing key from env (never logged, never sent to a third party). */
export function loadReportSigningKeypair(secretSeed: string): Keypair {
  return Keypair.fromSecret(secretSeed);
}
