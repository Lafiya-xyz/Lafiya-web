#!/usr/bin/env node
/**
 * scripts/generate-adr-index.mjs
 *
 * Generates docs/adr/README.md (the ADR index table) from the front matter of
 * every ADR in docs/adr/.
 *
 * Usage:
 *   node scripts/generate-adr-index.mjs           # write the index
 *   node scripts/generate-adr-index.mjs --check   # fail if the index is stale
 *
 * Exit codes:
 *   0 — index written, or (with --check) index is up to date
 *   1 — --check found a stale index, or the ADRs failed validation
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { INDEX_FILE, loadAdrs, renderIndex, validateFrontMatter } from "./adr-records.mjs";

const checkOnly = process.argv.includes("--check");
const { adrs, problems } = loadAdrs();
const errors = [...problems, ...validateFrontMatter(adrs)];

if (errors.length > 0) {
  console.error("✗ Cannot generate the ADR index until the ADRs are valid:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

const expected = renderIndex(adrs);

if (checkOnly) {
  const current = existsSync(INDEX_FILE) ? readFileSync(INDEX_FILE, "utf8") : "";
  if (current !== expected) {
    console.error("✗ docs/adr/README.md is stale. Run 'npm run adr:index' and commit the result.");
    process.exit(1);
  }
  console.log("✓ docs/adr/README.md is up to date.");
  process.exit(0);
}

writeFileSync(INDEX_FILE, expected);
console.log(`✓ Wrote docs/adr/README.md (${adrs.length} ADRs).`);
