/**
 * Mirrors the planned Soroban Attestation struct (README.md > Soroban Smart
 * Contract Layer). Never carries patient data — only a hash, an attester
 * identity, and a timestamp.
 */
export type Attestation = {
  recordHash: string;
  /** Stellar address of the allowlisted health worker who attested. */
  attester: string;
  /** Unix seconds. */
  timestamp: number;
  /** Optional expiry timestamp (Unix seconds). */
  expiry?: number;
  /** Optional revocation flag. */
  revoked?: boolean;
  /**
   * Canonicalization version the recordHash was computed under (issue #1052).
   * Absent on attestations made before versioning; those are v1.
   */
  canonicalizationVersion?: number;
};
