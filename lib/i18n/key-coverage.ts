/**
 * Issue #1096: static i18n key coverage.
 *
 * A locale catalogue is a flat map of dotted keys to message strings, e.g.
 * `{ "card.bloodGroup": "Blood group" }`. This module provides the pure,
 * dependency-free checks the CI script and tests share:
 *
 *  - missing keys (present in the reference locale, absent in another)
 *  - unused keys (never referenced by the extracted source keys)
 *  - placeholder parity (`{name}` tokens must match the reference locale)
 *  - untranslated keys (identical to the reference locale, excluding
 *    allow-listed keys such as brand names)
 */

export type Catalogue = Record<string, string>;

export interface PlaceholderMismatch {
  key: string;
  locale: string;
  expected: string[];
  actual: string[];
}

export interface CoverageReport {
  referenceLocale: string;
  locales: string[];
  missing: Record<string, string[]>;
  unused: string[];
  placeholderMismatches: PlaceholderMismatch[];
  untranslated: Record<string, string[]>;
  ok: boolean;
}

const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;

/** Sorted, de-duplicated placeholder names in a message string. */
export function placeholders(message: string): string[] {
  const found = new Set<string>();
  for (const match of message.matchAll(PLACEHOLDER)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Compare every locale catalogue against the reference locale and the set of
 * keys extracted from source.
 *
 * `allowUntranslated` lists keys that are intentionally identical across
 * locales (brand names, units, symbols).
 */
export function buildCoverageReport({
  catalogues,
  referenceLocale,
  usedKeys,
  allowUntranslated = [],
}: {
  catalogues: Record<string, Catalogue>;
  referenceLocale: string;
  usedKeys: Iterable<string>;
  allowUntranslated?: Iterable<string>;
}): CoverageReport {
  const reference = catalogues[referenceLocale];
  if (!reference) {
    throw new Error(`Reference locale "${referenceLocale}" has no catalogue`);
  }

  const locales = Object.keys(catalogues).sort();
  const referenceKeys = Object.keys(reference).sort();
  const used = new Set(usedKeys);
  const allow = new Set(allowUntranslated);

  const missing: Record<string, string[]> = {};
  const untranslated: Record<string, string[]> = {};
  const placeholderMismatches: PlaceholderMismatch[] = [];

  for (const locale of locales) {
    if (locale === referenceLocale) continue;
    const catalogue = catalogues[locale];

    missing[locale] = referenceKeys.filter((key) => !(key in catalogue));

    untranslated[locale] = referenceKeys.filter((key) => {
      if (allow.has(key)) return false;
      const value = catalogue[key];
      return value !== undefined && value === reference[key];
    });

    for (const key of referenceKeys) {
      const value = catalogue[key];
      if (value === undefined) continue;
      const expected = placeholders(reference[key]);
      const actual = placeholders(value);
      if (!sameList(expected, actual)) {
        placeholderMismatches.push({ key, locale, expected, actual });
      }
    }
  }

  const unused = referenceKeys.filter((key) => !used.has(key));

  const ok =
    Object.values(missing).every((keys) => keys.length === 0) &&
    unused.length === 0 &&
    placeholderMismatches.length === 0 &&
    Object.values(untranslated).every((keys) => keys.length === 0);

  return {
    referenceLocale,
    locales,
    missing,
    unused,
    placeholderMismatches,
    untranslated,
    ok,
  };
}

/** Render the report as a Markdown table for the PR summary. */
export function renderCoverageTable(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push("| Locale | Missing | Untranslated | Placeholder mismatches |");
  lines.push("| --- | --- | --- | --- |");
  for (const locale of report.locales) {
    const missing = report.missing[locale]?.length ?? 0;
    const untranslated = report.untranslated[locale]?.length ?? 0;
    const mismatches = report.placeholderMismatches.filter(
      (entry) => entry.locale === locale,
    ).length;
    lines.push(`| ${locale} | ${missing} | ${untranslated} | ${mismatches} |`);
  }
  lines.push("");
  lines.push(`Unused keys: ${report.unused.length}`);
  return lines.join("\n");
}
