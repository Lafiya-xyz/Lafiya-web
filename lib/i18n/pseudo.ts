/**
 * Issue #1107: pseudo-localization build mode.
 *
 * Wraps every translatable string with its message key so that a Playwright
 * crawler can locate the element that renders a given key and screenshot its
 * bounding box. The wrapper is a stable, machine-readable marker:
 *
 *   ⟦key⟧ text ⟦/key⟧
 *
 * The marker is only emitted when pseudo-loc is enabled (`LAFIYA_PSEUDO_LOC=1`
 * or `NEXT_PUBLIC_PSEUDO_LOC=1`), so production output is untouched.
 */

export const PSEUDO_LOC_OPEN = "⟦";
export const PSEUDO_LOC_CLOSE = "⟧";

/** Attribute stamped on rendered elements so the crawler can find them. */
export const PSEUDO_LOC_ATTR = "data-i18n-key";

export function isPseudoLocEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.LAFIYA_PSEUDO_LOC === "1" || env.NEXT_PUBLIC_PSEUDO_LOC === "1";
}

/**
 * Mark a string with its message key. Returns the input unchanged when
 * pseudo-loc is disabled or the key is empty.
 */
export function pseudoLoc(
  key: string,
  text: string,
  enabled: boolean = isPseudoLocEnabled(),
): string {
  if (!enabled || !key) return text;
  return `${PSEUDO_LOC_OPEN}${key}${PSEUDO_LOC_CLOSE} ${text} ${PSEUDO_LOC_OPEN}/${key}${PSEUDO_LOC_CLOSE}`;
}

/**
 * Extract the message key from a pseudo-loc marked string, or `null` when the
 * string carries no marker. Used by the screenshot crawler and its tests.
 */
export function parsePseudoLocKey(value: string): string | null {
  const match = /^⟦([^⟧]+)⟧/.exec(value);
  return match ? match[1] : null;
}

/**
 * Expand a string to ~40% longer with accented characters so layout
 * regressions from longer translations surface in pseudo-loc builds.
 */
export function pseudoLocExpand(text: string): string {
  const ACCENTS: Record<string, string> = {
    a: "á",
    e: "é",
    i: "í",
    o: "ó",
    u: "ú",
    n: "ñ",
    c: "ç",
    s: "š",
    y: "ý",
  };
  const expanded = text.replace(/[aeiouncsy]/gi, (ch) => {
    const lower = ch.toLowerCase();
    const accented = ACCENTS[lower] ?? ch;
    return ch === lower ? accented : accented.toUpperCase();
  });
  return `${expanded} ${expanded}`;
}
