#!/usr/bin/env node
// Retention policy as code (Issue #1045).
//
// Usage:
//   node scripts/retention-policy.mjs check [--db]   validate compliance/retention.yaml,
//                                                    check the generated module is fresh,
//                                                    and (with --db) check coverage against
//                                                    the live public schema.
//   node scripts/retention-policy.mjs generate       rewrite lib/compliance/retention-rules.generated.ts
//
// The YAML is a restricted subset (see the header of compliance/retention.yaml)
// so this script needs no YAML dependency.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const policyPath = resolve(repoRoot, "compliance/retention.yaml");
export const generatedPath = resolve(
  repoRoot,
  "lib/compliance/retention-rules.generated.ts",
);

const MECHANISMS = ["purge_job", "partition_drop", "none"];
const NAMED_RETAIN = ["until_account_deleted", "forever"];
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const DURATION = /^P(\d+)D$/;

function parseFlowMap(body, lineNo) {
  const fields = {};
  const pair = /\s*([a-z_]+)\s*:\s*(?:"([^"]*)"|([^,}]*?))\s*(?:,|$)/y;
  let rest = body.trim();
  while (rest.length > 0) {
    pair.lastIndex = 0;
    const match = pair.exec(rest);
    if (!match || match[0].length === 0) {
      throw new Error(`line ${lineNo}: cannot parse fields "${body}"`);
    }
    const [whole, key, quoted, bare] = match;
    if (Object.hasOwn(fields, key)) {
      throw new Error(`line ${lineNo}: duplicate field "${key}"`);
    }
    fields[key] = quoted ?? bare;
    rest = rest.slice(whole.length).trim();
  }
  return fields;
}

/** Parse the restricted YAML subset into { categories, tables }. */
export function parseRetentionPolicy(text) {
  const categories = {};
  const tables = {};
  let section = null;
  const lines = text.split(/\r?\n/);

  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) return;

    const top = /^([a-z]+):\s*$/.exec(raw);
    if (top) {
      if (!["categories", "tables"].includes(top[1])) {
        throw new Error(`line ${lineNo}: unknown section "${top[1]}"`);
      }
      section = top[1];
      return;
    }
    if (section === null || !raw.startsWith("  ")) {
      throw new Error(`line ${lineNo}: expected a section header`);
    }

    if (section === "categories") {
      const entry = /^ {2}([a-z_]+):\s*"([^"]*)"\s*$/.exec(raw);
      if (!entry) throw new Error(`line ${lineNo}: invalid category`);
      if (Object.hasOwn(categories, entry[1])) {
        throw new Error(`line ${lineNo}: duplicate category "${entry[1]}"`);
      }
      categories[entry[1]] = entry[2];
      return;
    }

    const entry = /^ {2}(\S+):\s*\{(.*)\}\s*$/.exec(raw);
    if (!entry) throw new Error(`line ${lineNo}: invalid table entry`);
    if (Object.hasOwn(tables, entry[1])) {
      throw new Error(`line ${lineNo}: duplicate table "${entry[1]}"`);
    }
    tables[entry[1]] = { ...parseFlowMap(entry[2], lineNo), line: lineNo };
  });

  return { categories, tables };
}

/** Return a list of human-readable problems with the parsed policy. */
export function validateRetentionPolicy({ categories, tables }) {
  const problems = [];
  const allowed = new Set([
    "retain",
    "category",
    "basis",
    "key_column",
    "age_column",
    "mechanism",
    "line",
  ]);

  for (const [key, rule] of Object.entries(tables)) {
    const where = `${key} (line ${rule.line})`;
    const unknown = Object.keys(rule).filter((field) => !allowed.has(field));
    for (const field of unknown) {
      problems.push(`${where}: unknown field "${field}"`);
    }

    if (!/^public\.[a-z_][a-z0-9_]*(\*|)$/.test(key)) {
      problems.push(`${where}: key must be public.<table> or public.<prefix>*`);
    }

    const retain = rule.retain;
    const isDuration = DURATION.test(retain ?? "");
    if (!isDuration && !NAMED_RETAIN.includes(retain)) {
      problems.push(
        `${where}: retain must be P<n>D, until_account_deleted or forever (got "${retain}")`,
      );
    }

    if (!rule.category || !Object.hasOwn(categories, rule.category)) {
      problems.push(`${where}: unknown category "${rule.category}"`);
    }

    if (!rule.basis || rule.basis.trim() === "") {
      problems.push(`${where}: basis is required`);
    }

    if (!MECHANISMS.includes(rule.mechanism)) {
      problems.push(
        `${where}: mechanism must be one of ${MECHANISMS.join(", ")} (got "${rule.mechanism}")`,
      );
    }

    if (rule.key_column === undefined) {
      problems.push(`${where}: key_column is required (identifier or none)`);
    } else if (
      rule.key_column !== "none" &&
      !IDENTIFIER.test(rule.key_column)
    ) {
      problems.push(`${where}: invalid key_column "${rule.key_column}"`);
    }

    if (isDuration) {
      if (!rule.age_column || !IDENTIFIER.test(rule.age_column)) {
        problems.push(`${where}: ${retain} needs an age_column`);
      }
    } else if (rule.age_column !== undefined) {
      problems.push(`${where}: age_column is only valid with P<n>D retention`);
    }

    if (rule.mechanism === "purge_job") {
      if (!isDuration) {
        problems.push(`${where}: purge_job needs a P<n>D retention`);
      }
      if (key.endsWith("*")) {
        problems.push(
          `${where}: purge_job must name one table, not a prefix family`,
        );
      }
      if (rule.key_column === "none") {
        problems.push(
          `${where}: purge_job needs a subject key_column so legal holds can apply`,
        );
      }
    }
  }

  return problems;
}

/** Match a live table name to its rule: exact key first, then `prefix*`. */
export function findRuleKey(tableName, tables) {
  if (Object.hasOwn(tables, tableName)) return tableName;
  const prefixes = Object.keys(tables).filter((key) => key.endsWith("*"));
  return (
    prefixes
      .filter((key) => tableName.startsWith(key.slice(0, -1)))
      .sort((a, b) => b.length - a.length)[0] ?? null
  );
}

/**
 * Compare the policy with the live public base tables.
 * `liveTables` is [{ table: "public.x", columns: ["id", ...] }].
 */
export function findRetentionCoveragePolicyProblems(
  { tables },
  liveTables,
) {
  const problems = [];
  const liveNames = new Set(liveTables.map((t) => t.table));

  for (const live of liveTables) {
    const key = findRuleKey(live.table, tables);
    if (!key) {
      problems.push(`${live.table}: missing retention rule`);
      continue;
    }
    const rule = tables[key];
    for (const column of [rule.key_column, rule.age_column]) {
      if (column && column !== "none" && !live.columns.includes(column)) {
        problems.push(
          `${live.table}: rule ${key} names column "${column}" which does not exist`,
        );
      }
    }
  }

  for (const key of Object.keys(tables)) {
    if (key.endsWith("*")) {
      const prefix = key.slice(0, -1);
      if (![...liveNames].some((name) => name.startsWith(prefix))) {
        problems.push(`${key}: orphaned rule matches no table`);
      }
    } else if (!liveNames.has(key)) {
      problems.push(`${key}: orphaned rule, no such table`);
    }
  }

  return problems;
}

const PERIOD_ORDER = ["P1D", "P30D", "P90D", "P365D"];

function describeRetain(retain) {
  const duration = DURATION.exec(retain);
  if (duration) {
    const days = Number(duration[1]);
    return `For ${days} ${days === 1 ? "day" : "days"}`;
  }
  if (retain === "until_account_deleted") {
    return "Until you delete your account";
  }
  return "Kept long-term for financial, audit and safety record-keeping";
}

/** Group categories by retention period for the privacy page. */
export function buildRetentionPeriods({ categories, tables }) {
  const groups = new Map();
  for (const rule of Object.values(tables)) {
    if (!groups.has(rule.retain)) groups.set(rule.retain, new Set());
    groups.get(rule.retain).add(categories[rule.category]);
  }
  const rank = (retain) => {
    const index = PERIOD_ORDER.indexOf(retain);
    if (index !== -1) return index;
    return retain === "until_account_deleted" ? 100 : 200;
  };
  return [...groups.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((retain) => ({
      retain,
      description: describeRetain(retain),
      categories: [...groups.get(retain)].sort(),
    }));
}

/** Tables the generic purge job deletes from, with their retention in days. */
export function buildPurgeRules({ tables }) {
  return Object.entries(tables)
    .filter(([, rule]) => rule.mechanism === "purge_job")
    .map(([table, rule]) => ({
      table,
      keyColumn: rule.key_column,
      ageColumn: rule.age_column,
      retainDays: Number(DURATION.exec(rule.retain)[1]),
    }));
}

/** Render the generated TypeScript module. Deterministic output. */
export function renderRetentionModule(policy) {
  const body = [
    "// Generated from compliance/retention.yaml by scripts/retention-policy.mjs.",
    "// Do not edit by hand; run `npm run retention:generate`.",
    "",
    "export interface RetentionPurgeRule {",
    "  table: string;",
    "  keyColumn: string;",
    "  ageColumn: string;",
    "  retainDays: number;",
    "}",
    "",
    `export const RETENTION_PURGE_RULES: readonly RetentionPurgeRule[] = ${JSON.stringify(buildPurgeRules(policy), null, 2)};`,
    "",
    `export const RETENTION_CATEGORIES: Readonly<Record<string, string>> = ${JSON.stringify(policy.categories, null, 2)};`,
    "",
    `export const RETENTION_PERIODS: readonly { retain: string; description: string; categories: readonly string[] }[] = ${JSON.stringify(buildRetentionPeriods(policy), null, 2)};`,
    "",
  ];
  return body.join("\n");
}

function readLiveTables() {
  const sql = `
    select coalesce(json_agg(json_build_object(
      'table', t.table_schema || '.' || t.table_name,
      'columns', coalesce(c.cols, array[]::text[])
    ) order by t.table_name), '[]'::json)::text
    from information_schema.tables t
    left join lateral (
      select array_agg(col.column_name::text) as cols
      from information_schema.columns col
      where col.table_schema = t.table_schema and col.table_name = t.table_name
    ) c on true
    where t.table_schema = 'public' and t.table_type = 'BASE TABLE';
  `;
  const args = ["-X", "-A", "-t", "-q", "-c", sql];
  if (process.env.DATABASE_URL) args.push(process.env.DATABASE_URL);
  return JSON.parse(
    execFileSync("psql", args, {
      encoding: "utf8",
      env: process.env,
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
}

function main(argv) {
  const command = argv[0] ?? "check";
  const withDb = argv.includes("--db");
  const policy = parseRetentionPolicy(readFileSync(policyPath, "utf8"));

  if (command === "generate") {
    const problems = validateRetentionPolicy(policy);
    if (problems.length) return fail(problems);
    writeFileSync(generatedPath, renderRetentionModule(policy));
    console.log(`Wrote ${generatedPath}`);
    return;
  }

  if (command !== "check") {
    console.error(`Unknown command "${command}". Use check or generate.`);
    process.exitCode = 2;
    return;
  }

  const problems = validateRetentionPolicy(policy);
  const expected = renderRetentionModule(policy);
  let current = null;
  try {
    current = readFileSync(generatedPath, "utf8");
  } catch {
    current = null;
  }
  if (current !== expected) {
    problems.push(
      "lib/compliance/retention-rules.generated.ts is stale; run npm run retention:generate",
    );
  }

  if (withDb) {
    problems.push(
      ...findRetentionCoveragePolicyProblems(policy, readLiveTables()),
    );
  }

  if (problems.length) return fail(problems);
  console.log(
    `Retention policy OK: ${Object.keys(policy.tables).length} rules${withDb ? " checked against the live schema" : ""}.`,
  );
}

function fail(problems) {
  console.error("Retention policy check failed:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2));
}
