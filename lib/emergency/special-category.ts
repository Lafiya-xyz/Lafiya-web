/**
 * Issue #1043: special-category fields are stigmatised or legally sensitive
 * facts. They are never written to an offline cache, a PDF or a wallet pass
 * by default.
 *
 * Kept free of server-only imports so client components (the offline card
 * source) can use it. Re-exported from lib/emergency/capability.ts.
 *
 * PENDING CLINICAL REVIEW: the list is limited to existing fields the product
 * already treats as stigma-sensitive (see PIN_GATEABLE_FIELDS in card-pin.ts).
 * Reclassifying a field needs PHI and clinical reviewer sign-off. The
 * service worker mirrors this list in public/offline-cache-helpers.js.
 */
export const SPECIAL_CATEGORY_FIELDS = Object.freeze([
  "medications",
  "chronic_conditions",
] as const);

export type SpecialCategoryField = (typeof SPECIAL_CATEGORY_FIELDS)[number];

export function isSpecialCategoryField(
  field: string,
): field is SpecialCategoryField {
  return (SPECIAL_CATEGORY_FIELDS as readonly string[]).includes(field);
}

/**
 * Returns a copy of `card` with every special-category field set to null
 * unless it is listed in `enabled`. Null means "withheld", never "none".
 */
export function withSpecialCategoryWithheld<T extends object>(
  card: T,
  enabled: readonly SpecialCategoryField[] = [],
): T {
  const out: Record<string, unknown> = { ...card };
  for (const field of SPECIAL_CATEGORY_FIELDS) {
    if (!enabled.includes(field)) out[field] = null;
  }
  return out as T;
}
