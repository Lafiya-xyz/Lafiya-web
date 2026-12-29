#!/usr/bin/env node
/**
 * scripts/check-adr-template.mjs
 *
 * Verifies every ADR in docs/adr/ (files named NNNN-slug.md):
 *   - the front matter is present and valid (status, date, supersedes,
 *     superseded-by, areas);
 *   - no two ADRs share a number;
 *   - supersession links point at real ADRs and are symmetric;
 *   - the body contains the required sections.
 *
 * Required sections (case-insensitive heading match):
 *   - Status       — e.g. "## Status" or bold "**Status:**" / "Status:" line
 *   - Decision     — the core decision and rationale
 *   - Consequences — trade-offs, limitations, and downstream effects
 *
 * Usage:
 *   node scripts/check-adr-template.mjs
 *
 * Exit codes:
 *   0 — all ADRs conform
 *   1 — one or more ADRs are invalid
 */

import { loadAdrs, validateFrontMatter, ADR_DIR } from "./adr-records.mjs";

// Required sections — matched against headings (## Heading) or bold key-value
// pairs (**Key:** …) at the start of a line (case-insensitive).
const REQUIRED_SECTIONS = ["status", "decision", "consequences"];

/** Return the set of section names present in the given markdown body. */
function extractSections(content) {
  const found = new Set();

  // Match ATX headings: ## Section Name
  for (const match of content.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    found.add(match[1].trim().toLowerCase());
  }

  // Match bold key-value pairs at line start: **Status:** … or **Status**
  for (const match of content.matchAll(/^\*\*([^*]+?)(?::)?\*\*/gm)) {
    found.add(match[1].trim().toLowerCase());
  }

  // Also match inline "Status: accepted" lines or list items "- Status: ..."
  for (const match of content.matchAll(/^[-*\s]*\b(status|decision|consequences)\s*:/gim)) {
    found.add(match[1].trim().toLowerCase());
  }

  return found;
}

/** Return true if the required section name is satisfied by the found set. */
function sectionPresent(required, found) {
  // Allow "consequences and limitations" to satisfy "consequences"
  for (const s of found) {
    if (s === required || s.startsWith(required)) return true;
  }
  return false;
}

const { adrs, problems } = loadAdrs();

if (adrs.length === 0 && problems.length === 0) {
  console.log(`⚠ No ADR files found in ${ADR_DIR}.`);
  process.exit(0);
}

const errors = [...problems, ...validateFrontMatter(adrs)];
const sectionFailures = [];

for (const adr of adrs) {
  const found = extractSections(adr.body);
  const missing = REQUIRED_SECTIONS.filter((r) => !sectionPresent(r, found));
  if (missing.length > 0) sectionFailures.push({ name: adr.name, missing });
}

// ─── Report ───────────────────────────────────────────────────────────────────
const label = `── ADR template check (${adrs.length} file${adrs.length === 1 ? "" : "s"})`;
console.log(`\n${label} ${"─".repeat(Math.max(0, 60 - label.length))}`);
console.log(`  Required sections: ${REQUIRED_SECTIONS.join(", ")}`);
console.log(`  Required front matter: title, status, date, supersedes, superseded-by, areas\n`);

for (const adr of adrs) {
  const failed = errors.some((e) => e.includes(`docs/adr/${adr.name}`)) ||
    sectionFailures.some((f) => f.name === adr.name);
  console.log(`  ${failed ? "✗" : "✓"} docs/adr/${adr.name}`);
}
for (const error of errors) console.error(`      ${error}`);
for (const { name, missing } of sectionFailures) {
  for (const section of missing) console.error(`      docs/adr/${name}: missing "${section}"`);
}

console.log("");

if (errors.length > 0 || sectionFailures.length > 0) {
  console.error(
    "✗ One or more ADRs are invalid.\n" +
      "  Fix the front matter or add the missing sections before merging. See docs/adr/README.md.\n",
  );
  process.exit(1);
} else {
  console.log("✓ All ADRs conform to the required template.\n");
  process.exit(0);
}
