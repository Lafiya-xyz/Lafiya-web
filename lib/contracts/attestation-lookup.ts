/**
 * Issue #941: consumer-driven contract (Pact) surface for the attestation
 * lookup API consumed by `lafiya-verifier` and sandbox partners.
 *
 * This module is the single source of truth for the response shape those
 * consumers depend on. The route handler builds its body through
 * `buildAttestationLookupBody`, and the Pact consumer/provider tests assert
 * against the same builder, so removing or renaming a consumed field breaks
 * CI instead of a partner integration.
 *
 * Never carries patient data — only a record hash, an attester identity and a
 * timestamp (see lib/attestation/types.ts).
 */

import type { Attestation } from "@/lib/attestation/types";

/** Fields the verifier tool and sandbox partners consume. */
export const ATTESTATION_LOOKUP_CONTRACT_FIELDS = [
  "verified",
  "state",
  "attestation",
  "ledger",
  "rpcHost",
] as const;

/**
 * Issue #1162: explicit lookup state. `verified` is true only for `verified`;
 * revoked and expired attestations are never reported as verified.
 */
export type AttestationLookupState =
  | "verified"
  | "revoked"
  | "expired"
  | "not_found"
  | "unavailable";

export type AttestationLookupBody = {
  verified: boolean;
  state: AttestationLookupState;
  attestation: Attestation | null;
  ledger: { sequence: number } | null;
  rpcHost: string | null;
};

export type SandboxAttestationLookupBody = AttestationLookupBody & {
  sandbox: true;
  simulatedWebhook: Record<string, unknown> | null;
};

/**
 * Single pure derivation of the lookup state from an attestation and the
 * current time (Unix seconds). Never reports revoked or expired as verified.
 */
export function deriveAttestationLookupState(
  attestation: Attestation | null,
  nowSeconds: number = Date.now() / 1000,
): AttestationLookupState {
  if (attestation === null) return "not_found";
  if (attestation.revoked) return "revoked";
  if (attestation.expiry !== undefined && attestation.expiry <= nowSeconds) {
    return "expired";
  }
  return "verified";
}

export function buildAttestationLookupBody(input: {
  attestation: Attestation | null;
  ledger?: { sequence: number } | null;
  rpcHost?: string | null;
  nowSeconds?: number;
}): AttestationLookupBody {
  const state = deriveAttestationLookupState(
    input.attestation,
    input.nowSeconds,
  );
  return {
    verified: state === "verified",
    state,
    attestation: input.attestation,
    ledger: input.ledger ?? null,
    rpcHost: input.rpcHost ?? null,
  };
}

export function buildSandboxAttestationLookupBody(input: {
  state: string | null;
  attestation: Attestation | null;
  simulatedWebhook: Record<string, unknown> | null;
  nowSeconds?: number;
}): SandboxAttestationLookupBody {
  return {
    sandbox: true,
    ...buildAttestationLookupBody({
      attestation: input.attestation,
      nowSeconds: input.nowSeconds,
    }),
    simulatedWebhook: input.simulatedWebhook,
  };
}
