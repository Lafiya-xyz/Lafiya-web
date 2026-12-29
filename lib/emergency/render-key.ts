import "server-only";

import { createHash } from "node:crypto";

import { CARD_ROLES, type CardRole } from "@/lib/clinical/card-role-layout";

/**
 * Issue #1023: content-addressed render keys for public-card variants.
 *
 * A rendered variant is a pure function of exactly these inputs. The key is
 * built from an explicit field list, so anything else — in particular the
 * capability token — can never influence it. Two different patients always
 * have different `recordRevisionId`s, so their variants cannot share a key.
 *
 * Callers must not cache by URL: the same capability can yield different
 * output after a revision, policy, or template change, and the key changes
 * with each of those inputs.
 */

export const CARD_RENDITIONS = ["standard", "text", "print"] as const;
export type CardRendition = (typeof CARD_RENDITIONS)[number];

export interface RenderKeyInputs {
  recordRevisionId: string;
  visibilityPolicyVersion: number;
  locale: string;
  roleLayout: CardRole;
  rendition: CardRendition;
  templateBuildId: string;
}

const KEY_FIELDS = [
  "recordRevisionId",
  "visibilityPolicyVersion",
  "locale",
  "roleLayout",
  "rendition",
  "templateBuildId",
] as const satisfies readonly (keyof RenderKeyInputs)[];

/**
 * Returns the SHA-256 hex digest of the canonical encoding of the inputs.
 * Only the listed fields are read, in a fixed order, as `[name, value]` pairs
 * so that no two distinct input sets can encode to the same string.
 */
export function renderKey(inputs: RenderKeyInputs): string {
  const pick = inputs as unknown as Record<string, unknown>;
  if (
    typeof inputs.recordRevisionId !== "string" ||
    inputs.recordRevisionId.length === 0 ||
    !Number.isSafeInteger(inputs.visibilityPolicyVersion) ||
    inputs.visibilityPolicyVersion < 0 ||
    typeof inputs.locale !== "string" ||
    inputs.locale.length === 0 ||
    !CARD_ROLES.includes(inputs.roleLayout) ||
    !CARD_RENDITIONS.includes(inputs.rendition) ||
    typeof inputs.templateBuildId !== "string" ||
    inputs.templateBuildId.length === 0
  ) {
    throw new Error("INVALID_RENDER_KEY_INPUT");
  }
  const canonical = JSON.stringify(KEY_FIELDS.map((f) => [f, pick[f]]));
  return createHash("sha256").update(canonical).digest("hex");
}

/** Strong ETag for a render key. Strong because the bytes are deterministic. */
export function renderEtag(key: string): string {
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new Error("INVALID_RENDER_KEY");
  }
  return `"${key}"`;
}

/**
 * True when an `If-None-Match` header matches the strong ETag. Weak tags
 * (`W/"…"`) never match, because a render is not a weak representation.
 */
export function ifNoneMatchMatches(
  header: string | null,
  etag: string,
): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === etag);
}
