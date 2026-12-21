#!/usr/bin/env node
/**
 * PHI column readers report (issue #1044, ADR-0003 data minimization).
 *
 * A PHI column that no projection reads is write-only: it is still collected
 * and stored, but serves no purpose. This script:
 *   1. loads the PHI column catalogue (lib/phi/column-catalogue.json);
 *   2. replays the SQL migrations in order and keeps the LATEST definition of
 *      every function (create / create or replace / drop function), which is
 *      the same body `pg_get_functiondef` would return on a migrated database;
 *   3. marks a PHI column as READ when any latest function body references it
 *      (comments stripped). Matching is token-based, so it over-approximates
 *      readers: a false "read" can hide an unused column, never flag a used one;
 *   4. subtracts allowlisted columns (lib/phi/unread-allowlist.json), which
 *      must carry a justification and an expiry date.
 *
 * Inputs: lib/phi/column-catalogue.json (PHI columns by table) and
 * lib/phi/unread-allowlist.json (entries: table, column, justification, expires).
 *
 * Usage:
 *   node scripts/phi-unread-columns.mjs                 Markdown report to stdout
 *   node scripts/phi-unread-columns.mjs --report=FILE   also write the report to FILE
 *   node scripts/phi-unread-columns.mjs --check         emit ::warning:: lines for unread
 *                                                       or expired-allowlist columns
 *                                                       (exit 0; CI warns, does not block)
 *
 * Limitation: lib/phi/index.ts reads whole rows through the ORM without naming
 * columns, so it cannot attribute reads to a column. Only SQL function bodies
 * are used as readers; app code is not scanned.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const MIGRATIONS_DIR = join(ROOT, "supabase", "migrations");
const CATALOGUE = join(ROOT, "lib", "phi", "column-catalogue.json");
const ALLOWLIST = join(ROOT, "lib", "phi", "unread-allowlist.json");

const args = process.argv.slice(2);
const checkMode = args.includes("--check");
const reportArg = args.find((a) => a.startsWith("--report="));
const today = new Date().toISOString().slice(0, 10);

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function normalizeName(raw) {
  return raw.replace(/"/g, "").replace(/^public\./, "").toLowerCase();
}

/**
 * Returns Map<functionName, body> holding the latest definition of each
 * function after replaying every migration in filename (= timestamp) order.
 */
function latestFunctionBodies() {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const bodies = new Map();
  const statement =
    /\b(create\s+(?:or\s+replace\s+)?function|drop\s+function\s+(?:if\s+exists\s+)?)\s*("?[\w.]+"?)\s*\(/gi;

  for (const file of files) {
    const sql = stripSqlComments(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    let m;
    statement.lastIndex = 0;
    while ((m = statement.exec(sql)) !== null) {
      const name = normalizeName(m[2]);
      if (/^drop/i.test(m[1])) {
        bodies.delete(name);
        continue;
      }
      // Body is the dollar-quoted block after the `as` keyword.
      const open = /\bas\s+\$(\w*)\$/i.exec(sql.slice(statement.lastIndex));
      if (!open) continue;
      const tag = `$${open[1]}$`;
      const start = statement.lastIndex + open.index + open[0].length;
      const end = sql.indexOf(tag, start);
      if (end === -1) continue;
      bodies.set(name, sql.slice(start, end));
      statement.lastIndex = end + tag.length;
    }
  }
  return bodies;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
}

function buildReport() {
  const catalogue = readJson(CATALOGUE, {});
  const allowlist = readJson(ALLOWLIST, []);
  const bodies = latestFunctionBodies();

  const allowKey = (table, column) => `${table}.${column}`;
  const allowed = new Map();
  const problems = [];
  for (const entry of allowlist) {
    if (!entry.justification || !entry.expires) {
      problems.push(
        `allowlist entry ${allowKey(entry.table, entry.column)} needs justification and expires`,
      );
      continue;
    }
    if (entry.expires < today) {
      problems.push(
        `allowlist entry ${allowKey(entry.table, entry.column)} expired on ${entry.expires}`,
      );
    }
    allowed.set(allowKey(entry.table, entry.column), entry);
  }

  const rows = [];
  for (const [table, columns] of Object.entries(catalogue)) {
    for (const column of columns) {
      const pattern = new RegExp(`\\b${escapeRegex(column)}\\b`, "i");
      const readers = [...bodies.entries()]
        .filter(([, body]) => pattern.test(body))
        .map(([name]) => name)
        .sort();
      rows.push({
        table,
        column,
        readers,
        allowlisted: allowed.has(allowKey(table, column)),
      });
    }
  }

  const unread = rows.filter((r) => r.readers.length === 0 && !r.allowlisted);
  const lines = [
    "# PHI column readers report",
    "",
    `Generated ${today} from \`supabase/migrations\` (${bodies.size} live functions scanned).`,
    "",
    `PHI columns catalogued: ${rows.length}. Unread and not allowlisted: ${unread.length}.`,
    "",
    "| Table | Column | Readers (SQL functions) | Status |",
    "| --- | --- | --- | --- |",
    ...rows.map((r) => {
      const status = r.readers.length
        ? "read"
        : r.allowlisted
          ? "unread (allowlisted)"
          : "**UNREAD**";
      const readers = r.readers.length ? r.readers.join(", ") : "—";
      return `| ${r.table} | ${r.column} | ${readers} | ${status} |`;
    }),
  ];
  if (problems.length) {
    lines.push("", "## Allowlist problems", "", ...problems.map((p) => `- ${p}`));
  }
  return { markdown: lines.join("\n") + "\n", unread, problems };
}

const { markdown, unread, problems } = buildReport();
process.stdout.write(markdown);
if (reportArg) {
  writeFileSync(reportArg.slice("--report=".length), markdown);
}

if (checkMode) {
  for (const r of unread) {
    console.log(
      `::warning title=Unread PHI column::${r.table}.${r.column} has no SQL reader. Allowlist it with a justification or deprecate it (docs/phi-column-deprecation.md).`,
    );
  }
  for (const p of problems) {
    console.log(`::warning title=PHI allowlist::${p}`);
  }
}
