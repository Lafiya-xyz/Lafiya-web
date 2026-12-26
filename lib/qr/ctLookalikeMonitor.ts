/**
 * @module lib/qr/ctLookalikeMonitor
 *
 * Pure helpers for the daily certificate-transparency look-alike monitor
 * (`scripts/ct-lookalike-monitor.ts`). No I/O happens here so the logic is
 * unit-testable. Runbook: docs/operations/ct-lookalike-triage.md.
 */

import { BRAND_TOKEN, classifyCardHost } from "./canonicalOrigins";

/** TLDs checked for each generated look-alike label. */
export const MONITORED_TLDS = ["net", "com"] as const;

/** Single-character homoglyphs (Cyrillic, Greek, dotless i, digit 1) for brand letters. */
const HOMOGLYPHS: Record<string, string[]> = {
  a: ["а"], // Cyrillic а
  i: ["і", "ı"], // Cyrillic і, dotless ı
  l: ["1"],
  y: ["у"], // Cyrillic у
};

/** A row from crt.sh `output=json`; only `name_value` is used. */
export interface CtLogEntry {
  name_value?: string;
}

/**
 * Generates look-alike labels for the brand token: homoglyph substitutions,
 * single-character deletions, duplications and adjacent transpositions.
 */
export function generateLookalikeLabels(brand: string = BRAND_TOKEN): string[] {
  const chars = [...brand];
  const out = new Set<string>();

  for (let i = 0; i < chars.length; i++) {
    for (const glyph of HOMOGLYPHS[chars[i]] ?? []) {
      out.add([...chars.slice(0, i), glyph, ...chars.slice(i + 1)].join(""));
    }
    out.add([...chars.slice(0, i), ...chars.slice(i + 1)].join(""));
    out.add([...chars.slice(0, i + 1), chars[i], ...chars.slice(i + 1)].join(""));
  }
  for (let i = 0; i < chars.length - 1; i++) {
    const swapped = [...chars];
    [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
    out.add(swapped.join(""));
  }

  out.delete(brand);
  return [...out].filter((label) => label.length > 0).sort();
}

/**
 * Turns labels into the hostnames to query, converting IDNs to punycode the
 * same way a browser would (CT logs store the punycode form).
 */
export function candidateHostnames(
  labels: string[],
  tlds: readonly string[] = MONITORED_TLDS,
): string[] {
  const hosts = new Set<string>();
  for (const label of labels) {
    for (const tld of tlds) {
      try {
        hosts.add(new URL(`https://${label}.${tld}`).hostname);
      } catch {
        // Label not representable as a hostname; skip.
      }
    }
  }
  return [...hosts].sort();
}

/**
 * The crt.sh queries for one run: exact hostnames for every generated
 * look-alike, plus one substring query for the brand token.
 */
export function buildCtQueries(): string[] {
  const queries = candidateHostnames(generateLookalikeLabels());
  queries.push(`%${BRAND_TOKEN}%`);
  return queries;
}

/** crt.sh JSON endpoint for a query. */
export function crtShUrl(query: string): string {
  return `https://crt.sh/?q=${encodeURIComponent(query)}&output=json`;
}

/**
 * Extracts unique, lowercased names from crt.sh rows. `name_value` may hold
 * several newline-separated names, and wildcard entries are stored as `*.x`.
 */
export function extractCtNames(entries: CtLogEntry[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    for (const raw of (entry.name_value ?? "").split("\n")) {
      const name = raw.trim().toLowerCase().replace(/^\*\./, "");
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

/** Keeps only look-alike names; our own domains classify as `canonical`. */
export function findLookalikeNames(names: string[]): string[] {
  return names.filter((name) => classifyCardHost(name) === "lookalike");
}
