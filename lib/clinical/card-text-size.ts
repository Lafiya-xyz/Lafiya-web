/**
 * Issue #1104: user-adjustable text size for the public emergency card.
 *
 * The scale is a small, fixed set of steps so the control stays a simple
 * radio group (works without JavaScript via query-param links) and so the
 * card can never be zoomed into a state that breaks the 320 px layout.
 *
 * Persistence is per-device only: the chosen step is stored in localStorage
 * under a key that carries no identifiers, and the same step is mirrored into
 * the `text` query parameter so the server-rendered links work with JS off.
 */

export const CARD_TEXT_SIZES = ["sm", "md", "lg", "xl"] as const;

export type CardTextSize = (typeof CARD_TEXT_SIZES)[number];

export const DEFAULT_CARD_TEXT_SIZE: CardTextSize = "md";

/** localStorage key — no identifiers, device-local only. */
export const CARD_TEXT_SIZE_STORAGE_KEY = "lafiya-card-text-size";

/** Query parameter used by the no-JS server-rendered links. */
export const CARD_TEXT_SIZE_QUERY_PARAM = "text";

export const CARD_TEXT_SIZE_LABELS: Record<CardTextSize, string> = {
  sm: "Small",
  md: "Default",
  lg: "Large",
  xl: "Extra large",
};

/**
 * Root font-size in percent for each step. The card's typography is all
 * relative (rem-based Tailwind utilities), so scaling the root reflows the
 * whole card rather than clipping it.
 */
export const CARD_TEXT_SIZE_ROOT_FONT_PERCENT: Record<CardTextSize, number> = {
  sm: 87.5,
  md: 100,
  lg: 118.75,
  xl: 137.5,
};

export function resolveCardTextSize(value: unknown): CardTextSize {
  if (typeof value !== "string") return DEFAULT_CARD_TEXT_SIZE;
  const normalized = value.trim().toLowerCase();
  return (CARD_TEXT_SIZES as readonly string[]).includes(normalized)
    ? (normalized as CardTextSize)
    : DEFAULT_CARD_TEXT_SIZE;
}

/**
 * Inline script that applies the stored step to <html> before first paint so
 * there is no layout shift on load. Kept dependency-free and wrapped in
 * try/catch because storage can be unavailable (private mode, disabled
 * cookies) — in that case the server-rendered default stands.
 */
export function cardTextSizeBootScript(): string {
  return `(function(){try{var s=localStorage.getItem(${JSON.stringify(
    CARD_TEXT_SIZE_STORAGE_KEY,
  )});var m={sm:87.5,md:100,lg:118.75,xl:137.5};if(s&&m[s]){document.documentElement.style.fontSize=m[s]+"%";document.documentElement.setAttribute("data-card-text-size",s);}}catch(e){}})();`;
}
