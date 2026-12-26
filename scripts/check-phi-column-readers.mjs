#!/usr/bin/env node
/**
 * PHI column usage check (issue #1044, data minimization).
 *
 * Finds PHI columns on public.profiles that no reader consumes, so they can
 * be deprecated (stop writing -> backfill null -> drop; see
 * docs/phi-column-deprecation-playbook.md).
 *
 *  - TS readers: camelCase property reads on the raw profile row in
 *    lib/phi/index.ts, mapped to columns via `tsProperties` in
 *    scripts/phi-column-catalogue.json.
 *  - SQL readers: function bodies in supabase/migrations/*.sql that select
 *    from profiles. The latest definition of each function wins (the same
 *    body `pg_get_functiondef` would return after all migrations ran). Columns
 *    are matched through the profiles alias (`p.name`, `profiles.name`); an
 *    `alias.*` wildcard counts as reading every column.
 *
 * Columns with no reader are reported as GitHub warnings. Allowlisted columns
 * (with justification and a non-expired `expires` date) are not reported.
 *
 * Usage:
 *   node scripts/check-phi-column-readers.mjs            # warn, exit 0
 *   node scripts/check-phi-column-readers.mjs --strict   # exit 1 on unread columns
 *   node scripts/check-phi-column-readers.mjs --report out.md
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const PHI_SOURCE = "lib/phi/index.ts";
const MIGRATIONS_DIR = "supabase/migrations";
const CATALOGUE = "scripts/phi-column-catalogue.json";

const KEYWORDS_AFTER_TABLE = new Set([
  "where", "set", "on", "join", "left", "right", "inner", "full", "cross",
  "using", "and", "or", "group", "order", "limit", "returning", "values",
  "select", "union", "having", "window", "for", "natural", "lateral",
]);

const FN_PATTERN =
  /create\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\.)?"?(\w+)"?\s*\([\s\S]*?\breturns\b[\s\S]*?\bas\s+(\$\w*\$)([\s\S]*?)\2/gi;
const PROFILES_REF_PATTERN =
  /\b(?:from|join|update|into)\s+(?:"?public"?\.)?"?profiles"?(?:\s+(?:as\s+)?(\w+))?/gi;

/** Property names read off the raw profile row (`row.<prop>`) in lib/phi. */
export function tsReadProperties(source) {
  const props = new Set();
  for (const m of source.matchAll(/\brow\.(\w+)/g)) props.add(m[1]);
  return props;
}

/** Latest body of every public function, keyed by function name. */
export function latestFunctionBodies(migrations) {
  const bodies = new Map();
  for (const sql of migrations) {
    for (const m of sql.matchAll(FN_PATTERN)) {
      bodies.set(m[1], m[3]);
    }
  }
  return bodies;
}

/** Aliases under which a function body references public.profiles. */
function profileAliases(body) {
  const aliases = new Set();
  for (const m of body.matchAll(PROFILES_REF_PATTERN)) {
    aliases.add(m[1] && !KEYWORDS_AFTER_TABLE.has(m[1].toLowerCase()) ? m[1] : "profiles");
  }
  return aliases;
}

/** Map column -> Set of reader descriptions. */
export function findReaders({ phiColumns, tsSource, functionBodies }) {
  const readers = new Map(phiColumns.map((c) => [c.column, new Set()]));
  const tsProps = tsReadProperties(tsSource);

  for (const { column, tsProperties = [] } of phiColumns) {
    for (const prop of tsProperties) {
      if (tsProps.has(prop)) readers.get(column).add(`ts:${PHI_SOURCE}#row.${prop}`);
    }
  }

  for (const [fn, body] of functionBodies) {
    const aliases = profileAliases(body);
    if (aliases.size === 0) continue;
    const wildcard = [...aliases].some((a) => new RegExp(`\\b${a}\\.\\*`).test(body));
    for (const { column } of phiColumns) {
      const qualified = [...aliases].some((a) =>
        new RegExp(`\\b${a}\\."?${column}"?\\b`).test(body),
      );
      if (qualified || wildcard) readers.get(column).add(`sql:${fn}`);
    }
  }
  return readers;
}

/** Allowlist entries that are not yet expired, keyed by column. */
export function activeAllowlist(allowlist, today) {
  const active = new Map();
  for (const entry of allowlist) {
    if (!entry.justification || !entry.expires) {
      throw new Error(`allowlist entry for ${entry.column} needs justification and expires`);
    }
    if (entry.expires >= today) active.set(entry.column, entry);
  }
  return active;
}

/** Columns with no reader that are not covered by an active allowlist entry. */
export function unreadColumns(readers, allowed) {
  return [...readers]
    .filter(([column, set]) => set.size === 0 && !allowed.has(column))
    .map(([column]) => column);
}

export function renderReport({ phiColumns, readers, allowed, today }) {
  const lines = [
    "# PHI column readers",
    "",
    `Generated ${today} by scripts/check-phi-column-readers.mjs (issue #1044).`,
    "",
    "| Column | Readers | Status |",
    "| --- | --- | --- |",
  ];
  for (const { column } of phiColumns) {
    const set = readers.get(column);
    const list = set.size ? [...set].sort().join(", ") : "none";
    let status = "read";
    if (set.size === 0) status = allowed.has(column) ? `allowlisted until ${allowed.get(column).expires}` : "UNREAD";
    lines.push(`| \`${column}\` | ${list} | ${status} |`);
  }
  return `${lines.join("\n")}\n`;
}

function readMigrations() {
  return readdirSync(join(ROOT, MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => readFileSync(join(ROOT, MIGRATIONS_DIR, f), "utf8"));
}

function main() {
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const reportIdx = args.indexOf("--report");
  const reportPath = reportIdx >= 0 ? args[reportIdx + 1] : null;
  const today = new Date().toISOString().slice(0, 10);

  const catalogue = JSON.parse(readFileSync(join(ROOT, CATALOGUE), "utf8"));
  const phiColumns = catalogue.phiColumns;
  const migrations = readMigrations();

  for (const { column } of phiColumns) {
    if (!migrations.some((sql) => new RegExp(`\\b${column}\\b`).test(sql))) {
      throw new Error(`catalogue column ${column} does not appear in ${MIGRATIONS_DIR}`);
    }
  }

  const readers = findReaders({
    phiColumns,
    tsSource: readFileSync(join(ROOT, PHI_SOURCE), "utf8"),
    functionBodies: latestFunctionBodies(migrations),
  });
  const allowed = activeAllowlist(catalogue.allowlist ?? [], today);
  const unread = unreadColumns(readers, allowed);

  const report = renderReport({ phiColumns, readers, allowed, today });
  if (reportPath) writeFileSync(reportPath, report);
  process.stdout.write(report);

  for (const column of unread) {
    console.log(
      `::warning title=Unread PHI column::${catalogue.table}.${column} has no projection or SQL function reader. Remove it (docs/phi-column-deprecation-playbook.md) or allowlist it with a justification and expiry in ${CATALOGUE}.`,
    );
  }
  if (strict && unread.length > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
